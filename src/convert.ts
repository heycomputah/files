import type { FilePart, TextPart } from "ai";
import type { MarkItDown } from "markitdown-core";
import { autoFfmpeg } from "./ffmpeg/auto.ts";
import type { Ffmpeg, MediaRequest, MediaResult } from "./ffmpeg/schema.ts";
import { type ContextFile, Files, type Input } from "./file.ts";
import { type Format, Formats, type MediaKind } from "./formats.ts";
import { Text } from "./text.ts";

/** What a file becomes: AI SDK parts, ready for a user message's content. */
export type ContextPart = TextPart | FilePart;

export interface MediaOptions {
	/**
	 * Re-encode media in a format the model takes, where it takes the kind
	 * (audio, say) but not this file's format. Video goes to audio where the
	 * model hears but cannot watch. Default true.
	 */
	transcode?: boolean | { maxDimension?: number };
	/** Stills of a video, for a model that takes images. */
	frames?: false | { count?: number; maxDimension?: number; spacing?: number };
	/** Pictures of the sound, for a model that takes images. */
	spectrogram?: false | { count?: number; segment?: number; width?: number };
	/** Text subtitle tracks, as a transcript. Default true. */
	captions?: boolean;
}

/** What a transcriber answers: AI SDK's `transcribe()` result will do. */
export type Transcription =
	| string
	| {
			text: string;
			segments?: { text: string; startSecond: number; endSecond: number }[];
	  };

/**
 * Turns speech into text, for a model that cannot hear. AI SDK's own fits:
 * `({ data }) => transcribe({ model, audio: data })`.
 */
export type Transcriber = (
	audio: { data: Uint8Array; mediaType: string; name?: string },
	options: { signal?: AbortSignal },
) => Promise<Transcription>;

export interface ConverterOptions {
	/** What the model takes natively: `["pdf", "image/*"]`. Everything else is converted. */
	formats: readonly Format[];
	/** Where media is converted (default: the first available of native, then WebAssembly). `false` leaves media unconverted. */
	ffmpeg?: Ffmpeg | false;
	media?: MediaOptions;
	transcribe?: Transcriber;
	/** A markitdown to convert documents with, where one is configured. */
	markitdown?: Pick<MarkItDown, "convert">;
}

export interface Converter {
	readonly formats: readonly Format[];
	/** A file as parts the model takes: itself where it can, converted where not. */
	convert: (
		input: Input,
		options?: { signal?: AbortSignal },
	) => Promise<ContextPart[]>;
	/** Stops the ffmpeg this made, if it made one. */
	close: () => Promise<void>;
}

const FRAMES = { count: 8, maxDimension: 768, spacing: 1 };
const SPECTROGRAM = { count: 4, segment: 60, width: 1024 };
/** Formats ffmpeg reads that are not pictures it can decode. */
const NOT_RASTER = new Set(["image/svg+xml"]);

const message = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

const filePart = ({ data, mediaType, name }: ContextFile): FilePart => ({
	type: "file",
	mediaType,
	...(name ? { filename: name } : {}),
	data: { type: "data", data },
});

/** `clip.mp4` → `clip.mp3`, for a file converted to another type. */
const rename = (name: string | undefined, mediaType: string, suffix = "") => {
	if (!name) return undefined;
	const base = name.replace(/\.[^./\\]+$/, "");
	return `${base}${suffix}.${Formats.extension(mediaType) ?? "bin"}`;
};

/** Parts, with consecutive text joined into one. */
const createParts = () => {
	const parts: ContextPart[] = [];
	return {
		parts,
		text: (text: string) => {
			const last = parts.at(-1);
			if (last?.type === "text") last.text += `\n${text}`;
			else parts.push({ type: "text", text });
		},
		file: (file: ContextFile) => parts.push(filePart(file)),
	};
};

export const createConverter = ({
	formats,
	ffmpeg: ffmpegOption,
	media = {},
	transcribe,
	markitdown: markitdownOption,
}: ConverterOptions): Converter => {
	let owned: Ffmpeg | undefined;
	const ffmpeg = () => {
		if (ffmpegOption !== undefined) return ffmpegOption || undefined;
		owned ??= autoFfmpeg();
		return owned;
	};

	let engine: Promise<Pick<MarkItDown, "convert">> | undefined;
	const markitdown = () => {
		engine ??= markitdownOption
			? Promise.resolve(markitdownOption)
			: import("markitdown-core").then(({ MarkItDown }) => new MarkItDown());
		return engine;
	};

	const frames =
		media.frames === false ? undefined : { ...FRAMES, ...media.frames };
	const spectrogram =
		media.spectrogram === false
			? undefined
			: { ...SPECTROGRAM, ...media.spectrogram };
	const captions = media.captions ?? true;
	const transcode = media.transcode ?? true;
	const maxDimension =
		typeof transcode === "object" ? transcode.maxDimension : undefined;

	/** What to ask ffmpeg for, given what the model takes. */
	const plan = (file: ContextFile, kind: MediaKind): MediaRequest => {
		const request: MediaRequest = {
			data: file.data,
			mediaType: file.mediaType,
			...(file.name ? { name: file.name } : {}),
		};
		if (transcode) {
			const target =
				Formats.target(formats, kind) ??
				(kind === "video" ? Formats.target(formats, "audio") : undefined);
			if (target) {
				request.transcode = {
					mediaType: target,
					...(maxDimension ? { maxDimension } : {}),
				};
			}
		}
		// A file converted to its own kind needs nothing else.
		if (
			request.transcode &&
			Formats.kind(request.transcode.mediaType) === kind
		) {
			return request;
		}
		const hears = request.transcode !== undefined;
		const still = Formats.target(formats, "image", [
			"image/jpeg",
			"image/png",
			"image/webp",
		]);
		const sharp = Formats.target(formats, "image", [
			"image/png",
			"image/jpeg",
			"image/webp",
		]);
		if (kind === "video" && frames && still) {
			request.frames = {
				count: frames.count,
				maxDimension: frames.maxDimension,
				spacing: frames.spacing,
				mediaType: still,
			};
		}
		if (kind !== "image" && !hears) {
			if (spectrogram && sharp) {
				request.spectrogram = { ...spectrogram, mediaType: sharp };
			}
			if (transcribe) request.audio = { mediaType: "audio/mpeg" };
		}
		if (kind !== "image" && captions) request.captions = true;
		return request;
	};

	const transcript = async (
		file: ContextFile,
		audio: NonNullable<MediaResult["audio"]>,
		signal?: AbortSignal,
	) => {
		if (!transcribe) return undefined;
		const result = await transcribe(
			{ ...audio, ...(file.name ? { name: file.name } : {}) },
			{ signal },
		);
		if (typeof result === "string") return result.trim();
		if (!result.segments?.length) return result.text.trim();
		return result.segments
			.map(
				(segment) =>
					`[${Text.time(segment.startSecond)}] ${segment.text.trim()}`,
			)
			.join("\n");
	};

	const fromMedia = async (
		file: ContextFile,
		kind: MediaKind,
		signal?: AbortSignal,
	): Promise<ContextPart[] | undefined> => {
		const host = ffmpeg();
		if (!host) return undefined;
		let request = plan(file, kind);
		let result: MediaResult;
		try {
			result = await host.process(request, { signal });
			const same =
				request.transcode && Formats.kind(request.transcode.mediaType) === kind;
			if (same && result.transcoded) {
				return [
					filePart({
						...result.transcoded,
						...(file.name
							? { name: rename(file.name, result.transcoded.mediaType) }
							: {}),
					}),
				];
			}
			if (same) {
				// It could not be converted: describe it instead.
				const { transcode: _, ...rest } = request;
				request = rest;
				const warnings = result.warnings;
				result = await host.process(request, { signal });
				result.warnings.unshift(...warnings);
			}
		} catch (error) {
			if (signal?.aborted) throw error;
			return [
				{
					type: "text",
					text: Text.wrap(
						file,
						`This ${kind} file could not be converted: ${message(error)}`,
					),
				},
			];
		}

		const { parts, text, file: attach } = createParts();
		const precise = (result.info.duration ?? 0) < 60;
		const head = [
			Text.open(file),
			Text.describe(result.info, kind === "image"),
		];

		for (const track of result.captions) {
			const lines = Text.captions(track.vtt, precise);
			if (!lines) continue;
			const label = [track.language, track.title].filter(Boolean).join(", ");
			head.push(`Captions${label ? ` (${label})` : ""}:\n${lines}`);
		}

		if (result.audio) {
			try {
				const spoken = await transcript(file, result.audio, signal);
				if (spoken) head.push(`Transcript:\n${spoken}`);
			} catch (error) {
				if (signal?.aborted) throw error;
				result.warnings.push(`Transcribing: ${message(error)}`);
			}
		}

		if (result.warnings.length) {
			head.push(
				`Not included:\n${result.warnings.map((w) => `- ${w}`).join("\n")}`,
			);
		}
		text(head.filter(Boolean).join("\n"));

		if (result.transcoded) {
			text(`The sound of ${file.name ?? "this file"}:`);
			attach({
				...result.transcoded,
				...(file.name
					? { name: rename(file.name, result.transcoded.mediaType) }
					: {}),
			});
		}

		for (const [i, frame] of result.frames.entries()) {
			text(`Frame at ${Text.time(frame.time, precise)}:`);
			attach({
				data: frame.data,
				mediaType: frame.mediaType,
				...(file.name
					? { name: rename(file.name, frame.mediaType, `.frame-${i + 1}`) }
					: {}),
			});
		}

		for (const [i, image] of result.spectrograms.entries()) {
			text(
				`Spectrogram of ${Text.time(image.start, precise)}–${Text.time(image.end, precise)} (its time axis counts from the start of this stretch). Top: 0–16 kHz, log frequency. Middle: 0–2 kHz (kick, snare, bass). Bottom: waveform.`,
			);
			attach({
				data: image.data,
				mediaType: image.mediaType,
				...(file.name
					? {
							name: rename(file.name, image.mediaType, `.spectrogram-${i + 1}`),
						}
					: {}),
			});
		}

		text(Text.close());
		return parts;
	};

	const fromDocument = async (file: ContextFile) => {
		const extension =
			(file.name && /\.([\w-]{1,10})$/.exec(file.name)?.[1]?.toLowerCase()) ||
			Formats.extension(file.mediaType);
		try {
			const result = await (await markitdown()).convert(file.data, {
				...(extension ? { extension } : {}),
			});
			const markdown = result?.markdown.trim();
			if (markdown) return markdown;
		} catch {}
		return undefined;
	};

	return {
		formats,
		close: async () => {
			await owned?.close();
		},
		convert: async (input, options) => {
			const signal = options?.signal;
			const file = await Files.read(input);
			// Nothing here to convert: pass it on as it came.
			if (!file) return [input as FilePart];
			if (Formats.supports(formats, file.mediaType)) return [filePart(file)];

			const kind = Formats.kind(file.mediaType);
			if (
				(kind === "image" || kind === "audio" || kind === "video") &&
				!NOT_RASTER.has(file.mediaType)
			) {
				const parts = await fromMedia(file, kind, signal);
				if (parts) return parts;
			}

			const markdown = await fromDocument(file);
			if (markdown) return [{ type: "text", text: Text.wrap(file, markdown) }];

			if (Files.isText(file.data)) {
				return [
					{
						type: "text",
						text: Text.wrap(file, new TextDecoder().decode(file.data)),
					},
				];
			}
			return [
				{
					type: "text",
					text: Text.wrap(
						file,
						`This file (${file.data.byteLength.toLocaleString("en")} bytes) could not be converted to anything this model reads.`,
					),
				},
			];
		},
	};
};
