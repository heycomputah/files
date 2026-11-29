import { Formats } from "../formats.ts";
import type { Chapter, MediaInfo, MediaStream } from "./schema.ts";

/**
 * The ffmpeg commands behind each request, and the parsing of what ffmpeg
 * prints. Pure: every runtime builds the same arguments and reads the same
 * output, whichever ffmpeg runs them.
 */

export interface Command {
	args: string[];
	/** Files the command writes, by name, which the runner hands back. */
	outputs: string[];
}

/** Encoder arguments for each type a file can be converted into. */
const ENCODERS: Record<string, string[]> = {
	"image/png": ["-frames:v", "1", "-update", "1"],
	"image/jpeg": ["-frames:v", "1", "-update", "1", "-q:v", "3"],
	"image/webp": [
		"-frames:v",
		"1",
		"-update",
		"1",
		"-c:v",
		"libwebp",
		"-quality",
		"80",
	],
	"audio/mpeg": ["-vn", "-c:a", "libmp3lame", "-q:a", "4"],
	"audio/wav": ["-vn", "-c:a", "pcm_s16le"],
	"audio/flac": ["-vn", "-c:a", "flac"],
	"audio/ogg": ["-vn", "-c:a", "libopus", "-b:a", "96k"],
	"audio/webm": ["-vn", "-c:a", "libopus", "-b:a", "96k"],
	"audio/mp4": ["-vn", "-c:a", "aac", "-b:a", "128k"],
	"audio/aac": ["-vn", "-c:a", "aac", "-b:a", "128k", "-f", "adts"],
	"video/mp4": [
		"-c:v",
		"libx264",
		"-preset",
		"veryfast",
		"-crf",
		"26",
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"aac",
		"-b:a",
		"128k",
		"-movflags",
		"+faststart",
	],
	"video/webm": [
		"-c:v",
		"libvpx-vp9",
		"-deadline",
		"realtime",
		"-cpu-used",
		"8",
		"-b:v",
		"0",
		"-crf",
		"36",
		"-c:a",
		"libopus",
		"-b:a",
		"96k",
	],
};

/**
 * The ffmpeg encoders each type in {@link ENCODERS} is written with: what
 * a build has to have to make it. Builds differ (Homebrew's has no
 * libwebp), so an ffmpeg says which it has, by these names.
 */
const REQUIRES: Record<string, string[]> = {
	"image/png": ["png"],
	"image/jpeg": ["mjpeg"],
	"image/webp": ["libwebp"],
	"audio/mpeg": ["libmp3lame"],
	"audio/wav": ["pcm_s16le"],
	"audio/flac": ["flac"],
	"audio/ogg": ["libopus"],
	"audio/webm": ["libopus"],
	"audio/mp4": ["aac"],
	"audio/aac": ["aac"],
	"video/mp4": ["libx264", "aac"],
	"video/webm": ["libvpx-vp9", "libopus"],
};

/** Subtitle codecs that are text, and so become WebVTT; the rest are pictures. */
const TEXT_SUBTITLES = new Set([
	"ass",
	"jacosub",
	"microdvd",
	"mov_text",
	"mpl2",
	"pjs",
	"realtext",
	"sami",
	"srt",
	"ssa",
	"stl",
	"subrip",
	"subviewer",
	"subviewer1",
	"text",
	"ttml",
	"vplayer",
	"webvtt",
]);

/**
 * Where showspectrumpic's legend puts the plot: this many pixels in from
 * the left for audio at `sampleRate` (libavfilter's own formula), 64 down.
 */
const legendLeft = (sampleRate: number) =>
	Math.floor((Math.log10(sampleRate) + 1) * 25);

/** The full range is drawn at 32 kHz (0-16 kHz), the low end at 4 kHz (0-2 kHz). */
const FULL_RATE = 32_000;
const LOW_RATE = 4_000;

/** Scales down, never up, to fit a square of `max`, keeping the aspect. */
const scaleDown = (max: number, even = false) =>
	`scale=w='min(iw,${max})':h='min(ih,${max})':force_original_aspect_ratio=decrease${even ? ":force_divisible_by=2" : ""}`;

const seconds = (value: number) => value.toFixed(3);

export const Commands = {
	encodable: (mediaType: string) => !!ENCODERS[Formats.canonical(mediaType)],

	/**
	 * The types an ffmpeg with these encoders (`ffmpeg -encoders`) can
	 * write, of those this package converts into.
	 */
	encodes: (encoders: Iterable<string>) => {
		const have = new Set(encoders);
		return Object.entries(REQUIRES)
			.filter(([, needs]) => needs.every((name) => have.has(name)))
			.map(([type]) => type);
	},

	/** The encoder names in what `ffmpeg -encoders` prints. */
	parseEncoders: (log: string) =>
		[...log.matchAll(/^\s*[VASD][.\w]{5}\s+(\S+)/gm)].flatMap(([, name]) =>
			name && name !== "=" ? [name] : [],
		),

	/**
	 * Describes the input. ffmpeg exits with an error, having no output to
	 * write, but prints everything about the input first.
	 */
	probe: (input: string): Command => ({ args: ["-i", input], outputs: [] }),

	transcode: (
		input: string,
		info: MediaInfo,
		{ mediaType, maxDimension }: { mediaType: string; maxDimension?: number },
	): Command => {
		const type = Formats.canonical(mediaType);
		const encoder = ENCODERS[type];
		if (!encoder) throw new Error(`ffmpeg cannot encode ${mediaType}.`);
		const kind = Formats.kind(type);
		const video = Commands.picture(info);
		const audio = info.streams.find((stream) => stream.type === "audio");
		const output = `transcoded.${Formats.extension(type) ?? "bin"}`;
		const map =
			kind === "image"
				? video
					? ["-map", `0:${video.index}`]
					: []
				: kind === "audio"
					? audio
						? ["-map", `0:${audio.index}`]
						: []
					: [
							...(video ? ["-map", `0:${video.index}`] : []),
							...(audio ? ["-map", `0:${audio.index}`] : []),
						];
		const scale =
			maxDimension && kind !== "audio"
				? ["-vf", scaleDown(maxDimension, kind === "video")]
				: [];
		return {
			args: ["-i", input, ...map, ...scale, ...encoder, output],
			outputs: [output],
		};
	},

	/** The video stream worth looking at: the first that is not cover art. */
	picture: (info: MediaInfo) =>
		info.streams.find(
			(stream) => stream.type === "video" && !stream.attachedPic,
		) ?? info.streams.find((stream) => stream.type === "video"),

	/**
	 * When to take `count` frames of a video `duration` seconds long: the
	 * middle of each of `count` equal stretches, no closer than `spacing`.
	 */
	frameTimes: (duration: number | undefined, count: number, spacing = 1) => {
		if (!duration || duration <= 0) return [0];
		const n = Math.max(
			1,
			Math.min(count, Math.floor(duration / Math.max(spacing, 0.001))),
		);
		return Array.from({ length: n }, (_, i) => ((i + 0.5) * duration) / n);
	},

	/**
	 * Every frame in one run: the input opened once per frame, each seeked to
	 * its time before decoding (fast), each written to its own file.
	 */
	/**
	 * One frame, the input seeked to its time before decoding (fast). One
	 * command per frame: ffmpeg.wasm runs out of memory decoding several
	 * seeked copies of an input at once.
	 */
	frame: (
		input: string,
		stream: MediaStream,
		time: number,
		{
			maxDimension,
			mediaType,
			output,
		}: { maxDimension: number; mediaType: string; output: string },
	): Command => ({
		args: [
			"-ss",
			seconds(time),
			"-i",
			input,
			"-map",
			`0:${stream.index}`,
			"-vf",
			scaleDown(maxDimension),
			...(ENCODERS[mediaType] ?? []),
			output,
		],
		outputs: [output],
	}),

	/** The stretches spectrograms cover: equal, up to `segment` long, `count` at most. */
	segments: (
		duration: number | undefined,
		{ count, segment }: { count: number; segment: number },
	) => {
		if (!duration || duration <= 0) return [{ start: 0, end: undefined }];
		const n = Math.max(1, Math.min(count, Math.ceil(duration / segment)));
		const length = duration / n;
		return Array.from({ length: n }, (_, i) => ({
			start: i * length,
			end: i === n - 1 ? duration : (i + 1) * length,
		}));
	},

	/**
	 * One image of a stretch of sound, three panels sharing a time axis: the
	 * full range (log frequency), the low end (0-2 kHz), and the waveform.
	 * The lower panels are padded so each lines up under the first's plot.
	 */
	spectrogram: (
		input: string,
		stream: MediaStream,
		{
			start,
			end,
			width,
			mediaType,
			output,
		}: {
			start: number;
			end?: number;
			width: number;
			mediaType: string;
			output: string;
		},
	): Command => {
		const full = legendLeft(FULL_RATE);
		const low = legendLeft(LOW_RATE);
		// The FFT is twice a panel's height long: a multiple of 64 keeps its
		// factors small, where a prime one (307) is a hundred times slower.
		const height = Math.max(128, Math.round((width * 0.3) / 64) * 64);
		const graph = [
			`[0:${stream.index}]aformat=channel_layouts=mono,asplit=3[a][b][c]`,
			`[a]aresample=${FULL_RATE},showspectrumpic=s=${width}x${height}:legend=1:fscale=log:color=magma[full]`,
			`[b]aresample=${LOW_RATE},showspectrumpic=s=${width}x${height / 2}:legend=1:color=fire,pad=iw+${full - low}:ih:${full - low}:0[low]`,
			`[c]showwavespic=s=${width}x${Math.round(height / 3)}:colors=0x38bdf8,pad=iw+${full * 2}:ih+16:${full}:8[wave]`,
			"[full][low][wave]xstack=inputs=3:layout=0_0|0_h0|0_h0+h1:fill=black,format=rgb24[out]",
		].join(";");
		return {
			args: [
				...(start > 0 ? ["-ss", seconds(start)] : []),
				...(end !== undefined ? ["-t", seconds(end - start)] : []),
				"-i",
				input,
				"-filter_complex",
				graph,
				"-map",
				"[out]",
				...(ENCODERS[mediaType] ?? []),
				output,
			],
			outputs: [output],
		};
	},

	/** Whether a subtitle stream is text, which can become WebVTT. */
	isTextSubtitle: (stream: MediaStream) =>
		stream.type === "subtitle" && TEXT_SUBTITLES.has(stream.codec),

	captions: (input: string, stream: MediaStream): Command => {
		const output = `captions-${stream.index}.vtt`;
		return {
			args: [
				"-i",
				input,
				"-map",
				`0:${stream.index}`,
				"-c:s",
				"webvtt",
				"-f",
				"webvtt",
				output,
			],
			outputs: [output],
		};
	},

	/** The sound alone, mono at 16 kHz: what speech recognition wants. */
	audio: (input: string, stream: MediaStream, mediaType: string): Command => {
		const type = Formats.canonical(mediaType);
		const encoder = ENCODERS[type];
		if (!encoder || Formats.kind(type) !== "audio") {
			throw new Error(`ffmpeg cannot encode ${mediaType} audio.`);
		}
		const output = `audio.${Formats.extension(type) ?? "bin"}`;
		return {
			args: [
				"-i",
				input,
				"-map",
				`0:${stream.index}`,
				"-ac",
				"1",
				"-ar",
				"16000",
				...(type === "audio/mpeg"
					? ["-vn", "-c:a", "libmp3lame", "-b:a", "48k"]
					: encoder),
				output,
			],
			outputs: [output],
		};
	},

	/** Everything ffmpeg says about its first input, or undefined if it found none. */
	parseInfo: (log: string): MediaInfo | undefined => {
		const lines = log.split(/\r?\n/);
		const start = lines.findIndex((line) => /^Input #0, /.test(line));
		if (start < 0) return undefined;
		const info: MediaInfo = {
			container: /^Input #0, (.+?), from /.exec(lines[start] ?? "")?.[1],
			tags: {},
			chapters: [],
			streams: [],
		};

		/** Metadata is indented under what it describes; values may run on. */
		const owned = new Map<Chapter | MediaStream, Record<string, string>>();
		let tags: Record<string, string> | undefined;
		let indent = 0;
		let key: string | undefined;
		let chapter: Chapter | undefined;
		let stream: MediaStream | undefined;

		for (const line of lines.slice(start + 1)) {
			if (/^(Input #[1-9]|Output #|Stream mapping:)/.test(line)) break;
			if (!/^\s/.test(line)) continue;
			const depth = line.length - line.trimStart().length;
			const text = line.trim();

			if (tags && depth > indent) {
				if (text.startsWith(":") && key !== undefined) {
					tags[key] += `\n${text.slice(1).trim()}`;
					continue;
				}
				const field = /^([^:]+?)\s*: ?(.*)$/.exec(text);
				if (field?.[1]) {
					key = field[1];
					tags[key] = field[2] ?? "";
				}
				continue;
			}
			tags = undefined;
			key = undefined;

			if (text === "Metadata:") {
				indent = depth;
				const owner = stream ?? chapter;
				tags = owner ? {} : info.tags;
				if (owner) owned.set(owner, tags);
				continue;
			}

			const duration =
				/^Duration: (\d+):(\d+):([\d.]+)(?:, start: [-\d.]+)?, bitrate: (\d+|N\/A)/.exec(
					text,
				);
			if (duration) {
				info.duration =
					Number(duration[1]) * 3600 +
					Number(duration[2]) * 60 +
					Number(duration[3]);
				if (duration[4] && duration[4] !== "N/A") {
					info.bitrate = Number(duration[4]) * 1000;
				}
				continue;
			}
			if (/^Duration: N\/A/.test(text)) continue;

			const chapterMatch =
				/^Chapter #\d+:\d+: start ([-\d.]+), end ([-\d.]+)/.exec(text);
			if (chapterMatch) {
				chapter = {
					start: Number(chapterMatch[1]),
					end: Number(chapterMatch[2]),
				};
				info.chapters.push(chapter);
				stream = undefined;
				continue;
			}

			const streamMatch =
				/^Stream #0:(\d+)(?:\[[^\]]*\])?(?:\(([^)]+)\))?: (Video|Audio|Subtitle|Data|Attachment): (.*)$/.exec(
					text,
				);
			if (streamMatch) {
				chapter = undefined;
				const description = streamMatch[4] ?? "";
				const codec = /^([\w-]+)/.exec(description)?.[1] ?? "unknown";
				const type = (streamMatch[3] ?? "data").toLowerCase();
				const size = /(?:^|[\s,])(\d{2,5})x(\d{2,5})(?=[\s,[]|$)/.exec(
					description,
				);
				const fps = /([\d.]+) fps/.exec(description);
				const audio = /(\d+) Hz, ([^,]+)/.exec(description);
				const language = streamMatch[2];
				stream = {
					index: Number(streamMatch[1]),
					type: type as MediaStream["type"],
					codec,
					description,
					...(language && language !== "und" ? { language } : {}),
					...(size ? { width: Number(size[1]), height: Number(size[2]) } : {}),
					...(fps ? { fps: Number(fps[1]) } : {}),
					...(audio
						? { sampleRate: Number(audio[1]), channels: audio[2] }
						: {}),
					...(/\(default\)/.test(description) ? { default: true } : {}),
					...(/\(attached pic\)/.test(description)
						? { attachedPic: true }
						: {}),
				};
				info.streams.push(stream);
			}
		}

		for (const [owner, { title }] of owned) {
			if (title) owner.title = title;
		}
		return info;
	},

	/** The last lines ffmpeg printed: where it says what went wrong. */
	tail: (log: string, lines = 6) =>
		log
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(
				(line) => line && !/^(frame|size)=/.test(line) && line !== "Aborted()",
			)
			.slice(-lines)
			.join("\n"),
} as const;
