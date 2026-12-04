import type { FilePart, TextPart } from "ai";
import type { MarkItDown } from "markitdown-core";
import { type ConvertCache, createCache, digest } from "./cache.ts";
import { autoFfmpeg } from "./ffmpeg/auto.ts";
import type {
	Ffmpeg,
	MediaInfo,
	MediaRequest,
	MediaResult,
} from "./ffmpeg/schema.ts";
import { type ContextFile, Files, type Input } from "./file.ts";
import { type Format, Formats, type MediaKind } from "./formats.ts";
import { imageSize } from "./image.ts";
import { mediaMeasure, pdfPages } from "./measure.ts";
import { Text } from "./text.ts";
import { type Measure, Tokens } from "./tokens.ts";

/** What a file becomes: AI SDK parts, ready for a user message's content. */
export type ContextPart = TextPart | FilePart;

export interface MediaOptions {
	/**
	 * Re-encode media in a format the model takes, where it takes the kind
	 * (audio, say) but not this file's format. Video goes to audio where the
	 * model hears but cannot watch. Default true.
	 *
	 * `maxDimension` caps the long edge of every image, those the model
	 * takes as they are included: one larger is scaled down (in its own
	 * format, where ffmpeg can write it). Video converted for the model is
	 * capped too.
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
	/**
	 * Where conversions are kept, by a digest of each file's bytes: one may
	 * be shared between converters. Default: one of this converter's own,
	 * of 64 MiB. `false` keeps nothing.
	 */
	cache?: ConvertCache | false;
}

export interface Converter {
	readonly formats: readonly Format[];
	/** A file as parts the model takes: itself where it can, converted where not. */
	convert: (
		input: Input,
		options?: { signal?: AbortSignal },
	) => Promise<ContextPart[]>;
	/**
	 * What `convert` gives for a file, measured as providers price it (see
	 * `Tokens`). A file the model takes as it is, is measured from its
	 * header (an image's size, a PDF's pages) or ffmpeg's reading of it (a
	 * clip's length), never converted; anything else is converted, and the
	 * conversion kept for `convert`. Empty for a reference (a URL) rather
	 * than bytes.
	 */
	measure: (
		input: Input,
		options?: { signal?: AbortSignal },
	) => Promise<Measure[]>;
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

/** Bytes a conversion holds: what it is kept in a cache under. */
const partsSize = (parts: readonly ContextPart[]) =>
	parts.reduce((total, part) => {
		if (part.type === "text") return total + part.text.length * 2;
		const data = part.data;
		const bytes =
			typeof data === "object" && data && "type" in data && data.type === "data"
				? data.data
				: data;
		if (typeof bytes === "string") return total + bytes.length * 2;
		if (bytes instanceof Uint8Array || bytes instanceof ArrayBuffer)
			return total + bytes.byteLength;
		return total + 1_024;
	}, 0);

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
	cache: cacheOption,
}: ConverterOptions): Converter => {
	const cache =
		cacheOption === false ? undefined : (cacheOption ?? createCache());
	/** What sets this converter's results apart from another's in a shared cache. */
	const fingerprint = JSON.stringify({
		formats,
		media,
		transcribe: !!transcribe,
		ffmpeg: ffmpegOption === false ? false : undefined,
	});
	const cached = async <T>(
		kind: string,
		file: ContextFile,
		make: () => Promise<T>,
		size: (value: T) => number,
	): Promise<T> => {
		if (!cache) return await make();
		const key = [
			kind,
			fingerprint,
			await digest(file.data),
			file.mediaType,
			file.name ?? "",
		].join("\n");
		return await cache.use(key, make, size);
	};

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

	/**
	 * Of `types`, those this ffmpeg can write (all, where it does not say),
	 * else all of them: a request it cannot fully make still gets the rest.
	 */
	const writable = <T extends string>(
		types: readonly T[],
		encodes: readonly string[] | undefined,
		tried: ReadonlySet<string> = new Set(),
	) => {
		const untried = types.filter((type) => !tried.has(type));
		if (!encodes) return untried;
		const able = untried.filter((type) => encodes.includes(type));
		return able.length || tried.size ? able : untried;
	};

	/** The type to re-encode a file of `kind` into: its own first, where it can. */
	const target = (
		file: ContextFile,
		kind: MediaKind,
		encodes: readonly string[] | undefined,
		tried?: ReadonlySet<string>,
	) => {
		const own = Formats.canonical(file.mediaType);
		const types: readonly string[] = Formats.encodable[kind];
		const preferred = types.includes(own)
			? [own, ...types.filter((type) => type !== own)]
			: types;
		return Formats.target(formats, kind, writable(preferred, encodes, tried));
	};

	/** What to ask ffmpeg for, given what the model takes and ffmpeg writes. */
	const plan = (
		file: ContextFile,
		kind: MediaKind,
		encodes: readonly string[] | undefined,
		tried?: ReadonlySet<string>,
	): MediaRequest => {
		const request: MediaRequest = {
			data: file.data,
			mediaType: file.mediaType,
			...(file.name ? { name: file.name } : {}),
		};
		if (transcode) {
			const to =
				target(file, kind, encodes, tried) ??
				(kind === "video" ? target(file, "audio", encodes, tried) : undefined);
			if (to) {
				request.transcode = {
					mediaType: to,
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
		const still = Formats.target(
			formats,
			"image",
			writable(["image/jpeg", "image/png", "image/webp"], encodes),
		);
		const sharp = Formats.target(
			formats,
			"image",
			writable(["image/png", "image/jpeg", "image/webp"], encodes),
		);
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
		let request: MediaRequest;
		let result: MediaResult;
		try {
			const { encodes } = await host.status();
			request = plan(file, kind, encodes);
			result = await host.process(request, { signal });
			const same = (request: MediaRequest) =>
				request.transcode && Formats.kind(request.transcode.mediaType) === kind;
			// One type it could not write: try the next the model takes.
			const tried = new Set<string>();
			while (same(request) && !result.transcoded && request.transcode) {
				tried.add(Formats.canonical(request.transcode.mediaType));
				const next = plan(file, kind, encodes, tried);
				if (!same(next)) break;
				const earlier = result.warnings;
				request = next;
				result = await host.process(request, { signal });
				result.warnings.unshift(...earlier);
			}
			if (same(request) && result.transcoded) {
				const transcoded = result.transcoded;
				return [
					filePart({
						...transcoded,
						...(file.name
							? { name: rename(file.name, transcoded.mediaType) }
							: {}),
					}),
				];
			}
			if (same(request)) {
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

	/**
	 * An image the model takes, scaled down to `maxDimension` where it is
	 * larger. Undefined where it fits, or could not be scaled: then it goes
	 * as it is, which the model takes anyway.
	 */
	const fitted = async (
		file: ContextFile,
		signal?: AbortSignal,
	): Promise<FilePart | undefined> => {
		if (!transcode || !maxDimension) return undefined;
		if (Formats.kind(file.mediaType) !== "image") return undefined;
		const size = imageSize(file.data);
		if (!size || Math.max(size.width, size.height) <= maxDimension) {
			return undefined;
		}
		const host = ffmpeg();
		if (!host) return undefined;
		try {
			const { encodes } = await host.status();
			const tried = new Set<string>();
			for (;;) {
				const to = target(file, "image", encodes, tried);
				if (!to) return undefined;
				const result = await host.process(
					{
						data: file.data,
						mediaType: file.mediaType,
						...(file.name ? { name: file.name } : {}),
						transcode: { mediaType: to, maxDimension },
					},
					{ signal },
				);
				if (result.transcoded) {
					const { mediaType } = result.transcoded;
					const same = mediaType === Formats.canonical(file.mediaType);
					return filePart({
						...result.transcoded,
						...(file.name
							? { name: same ? file.name : rename(file.name, mediaType) }
							: {}),
					});
				}
				tried.add(to);
			}
		} catch (error) {
			if (signal?.aborted) throw error;
			return undefined;
		}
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

	const convertFile = (
		file: ContextFile,
		signal?: AbortSignal,
	): Promise<ContextPart[]> =>
		cached(
			"convert",
			file,
			async (): Promise<ContextPart[]> => {
				if (Formats.supports(formats, file.mediaType)) {
					return [(await fitted(file, signal)) ?? filePart(file)];
				}

				const kind = Formats.kind(file.mediaType);
				if (
					(kind === "image" || kind === "audio" || kind === "video") &&
					!NOT_RASTER.has(file.mediaType)
				) {
					const parts = await fromMedia(file, kind, signal);
					if (parts) return parts;
				}

				const markdown = await fromDocument(file);
				if (markdown)
					return [{ type: "text", text: Text.wrap(file, markdown) }];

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
			partsSize,
		);

	/** What ffmpeg reads of a file, without converting it; undefined without one. */
	const probe = (file: ContextFile, signal?: AbortSignal) =>
		cached(
			"probe",
			file,
			async (): Promise<MediaInfo | undefined> => {
				const host = ffmpeg();
				if (!host) return undefined;
				try {
					return (
						await host.process(
							{
								data: file.data,
								mediaType: file.mediaType,
								...(file.name ? { name: file.name } : {}),
							},
							{ signal },
						)
					).info;
				} catch (error) {
					if (signal?.aborted) throw error;
					return undefined;
				}
			},
			() => 1_024,
		);

	/** A file sent as it is, measured from what it says of itself. */
	const measureFile = async (
		file: ContextFile,
		signal?: AbortSignal,
	): Promise<Measure> => {
		const kind = Formats.kind(file.mediaType);
		const bytes = file.data.byteLength;
		if (kind === "image") {
			const size = imageSize(file.data);
			if (size) {
				return {
					type: "image",
					...(transcode && maxDimension
						? Tokens.scaleToFit(size, maxDimension)
						: size),
				};
			}
		}
		if (kind === "audio" || kind === "video") {
			return mediaMeasure(kind, bytes, await probe(file, signal));
		}
		if (Formats.canonical(file.mediaType) === "application/pdf") {
			const pages = pdfPages(file.data);
			return {
				type: "document",
				mediaType: file.mediaType,
				bytes,
				...(pages ? { pages } : {}),
			};
		}
		if (Files.isText(file.data)) return { type: "text", chars: bytes };
		return { type: "file", mediaType: file.mediaType, bytes };
	};

	const measurePart = async (
		part: ContextPart,
		signal?: AbortSignal,
	): Promise<Measure | undefined> => {
		if (part.type === "text") return { type: "text", chars: part.text.length };
		const file = await Files.read(part);
		return file ? await measureFile(file, signal) : undefined;
	};

	return {
		formats,
		close: async () => {
			await owned?.close();
		},
		convert: async (input, options) => {
			const file = await Files.read(input);
			// Nothing here to convert: pass it on as it came.
			if (!file) return [input as FilePart];
			return await convertFile(file, options?.signal);
		},
		measure: async (input, options) => {
			const signal = options?.signal;
			const file = await Files.read(input);
			if (!file) return [];
			return await cached(
				"measure",
				file,
				async () => {
					if (Formats.supports(formats, file.mediaType)) {
						return [await measureFile(file, signal)];
					}
					const parts = await convertFile(file, signal);
					const measures = await Promise.all(
						parts.map((part) => measurePart(part, signal)),
					);
					return measures.filter((measure) => measure !== undefined);
				},
				(measures) => 64 * measures.length,
			);
		},
	};
};
