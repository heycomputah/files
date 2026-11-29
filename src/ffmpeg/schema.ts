import { z } from "zod";

/**
 * What one call to ffmpeg is asked for and answers with. A request names
 * outcomes (frames, spectrograms, a transcode), never ffmpeg arguments, so a
 * host that serves requests from somewhere less trusted (a renderer over
 * IPC) only ever runs the commands this package builds.
 */

/** Bytes from any realm: what crosses IPC may not share this one's `Uint8Array`. */
const zBytes = z.custom<Uint8Array>(
	(value) => Object.prototype.toString.call(value) === "[object Uint8Array]",
	{ message: "Expected a Uint8Array" },
);

export const zMediaFile = z.object({
	data: zBytes,
	mediaType: z.string(),
});
export type MediaFile = z.infer<typeof zMediaFile>;

const zImageType = z.enum(["image/png", "image/jpeg", "image/webp"]);

export const zMediaRequest = z.object({
	data: zBytes,
	mediaType: z.string().max(255),
	name: z.string().max(1_024).optional(),
	/** Re-encode the file as this type: from video to audio drops the picture. */
	transcode: z
		.object({
			mediaType: z.string().max(255),
			/** The long edge of an image or video, at most. */
			maxDimension: z.number().int().min(16).max(8_192).optional(),
		})
		.optional(),
	/** Stills of a video, spread evenly over it. */
	frames: z
		.object({
			count: z.number().int().min(1).max(64),
			maxDimension: z.number().int().min(16).max(4_096),
			/** Seconds between two frames, at least. */
			spacing: z.number().min(0).max(3_600).optional(),
			mediaType: zImageType,
		})
		.optional(),
	/**
	 * Pictures of the sound, a stretch each: a spectrogram of the full range,
	 * one of the low end (kick, snare, bass) and the waveform, stacked.
	 */
	spectrogram: z
		.object({
			count: z.number().int().min(1).max(32),
			/** Seconds an image covers, at most, until `count` is reached. */
			segment: z.number().min(1).max(36_000),
			width: z.number().int().min(256).max(4_096),
			mediaType: zImageType,
		})
		.optional(),
	/** Text subtitle tracks, as WebVTT. */
	captions: z.boolean().optional(),
	/** The sound alone, small, for a transcriber. */
	audio: z.object({ mediaType: z.string().max(255) }).optional(),
});
export type MediaRequest = z.infer<typeof zMediaRequest>;

export const zMediaStream = z.object({
	index: z.number(),
	type: z.enum(["video", "audio", "subtitle", "data", "attachment"]),
	codec: z.string(),
	/** The line ffmpeg describes the stream with, after its type. */
	description: z.string(),
	language: z.string().optional(),
	title: z.string().optional(),
	width: z.number().optional(),
	height: z.number().optional(),
	fps: z.number().optional(),
	sampleRate: z.number().optional(),
	channels: z.string().optional(),
	default: z.boolean().optional(),
	/** A still carried with audio: cover art. */
	attachedPic: z.boolean().optional(),
});
export type MediaStream = z.infer<typeof zMediaStream>;

export const zChapter = z.object({
	start: z.number(),
	end: z.number(),
	title: z.string().optional(),
});
export type Chapter = z.infer<typeof zChapter>;

export const zMediaInfo = z.object({
	/** Demuxer names: `mov,mp4,m4a,3gp,3g2,mj2`. */
	container: z.string().optional(),
	/** Seconds. */
	duration: z.number().optional(),
	/** Bits per second. */
	bitrate: z.number().optional(),
	tags: z.record(z.string(), z.string()),
	chapters: z.array(zChapter),
	streams: z.array(zMediaStream),
});
export type MediaInfo = z.infer<typeof zMediaInfo>;

export const zFrame = zMediaFile.extend({
	/** Seconds into the video. */
	time: z.number(),
});
export type Frame = z.infer<typeof zFrame>;

export const zSpectrogram = zMediaFile.extend({
	/** Seconds into the file the image starts and ends at. */
	start: z.number(),
	end: z.number(),
});
export type Spectrogram = z.infer<typeof zSpectrogram>;

export const zCaptionTrack = z.object({
	stream: z.number(),
	language: z.string().optional(),
	title: z.string().optional(),
	/** WebVTT. */
	vtt: z.string(),
});
export type CaptionTrack = z.infer<typeof zCaptionTrack>;

export const zMediaResult = z.object({
	info: zMediaInfo,
	transcoded: zMediaFile.optional(),
	frames: z.array(zFrame),
	spectrograms: z.array(zSpectrogram),
	captions: z.array(zCaptionTrack),
	audio: zMediaFile.optional(),
	/** What was asked for and could not be made, and why. */
	warnings: z.array(z.string()),
});
export type MediaResult = z.infer<typeof zMediaResult>;

/** Where an ffmpeg runs. */
export const zFfmpegKind = z.enum(["native", "wasm", "remote"]);
export type FfmpegKind = z.infer<typeof zFfmpegKind>;

export const zFfmpegStatus = z.object({
	available: z.boolean(),
	kind: zFfmpegKind,
	version: z.string().optional(),
	/** The binary, for a native ffmpeg. */
	path: z.string().optional(),
	/** Where it came from: `option`, `env`, `computah`, `system`, `cdn`… */
	source: z.string().optional(),
	/**
	 * The media types it can write (`image/webp`, `audio/mpeg`…), of those
	 * this package converts into. Unset where that is not known, and taken
	 * to be all of them.
	 */
	encodes: z.array(z.string().max(255)).max(64).optional(),
	/** Whether `install()` can put one there. */
	installable: z.boolean().optional(),
	error: z.string().optional(),
});
export type FfmpegStatus = z.infer<typeof zFfmpegStatus>;

export interface InstallProgress {
	/** `download`, `extract`, `install`, `verify`. */
	phase: string;
	message: string;
	received?: number;
	total?: number;
}

export interface InstallOptions {
	signal?: AbortSignal;
	onProgress?: (progress: InstallProgress) => void;
}

export const zInstallResult = z.object({
	ok: z.boolean(),
	/** What was installed, in order. */
	installed: z.array(z.string()),
	error: z.string().optional(),
	/** A command the user has to run themselves, where this could not. */
	command: z.string().optional(),
	output: z.string().optional(),
});
export type InstallResult = z.infer<typeof zInstallResult>;

/**
 * An ffmpeg, wherever it runs. Each answers the same questions the same
 * way: `status()` (whether it can run here), `install()` where it can fetch
 * itself, `process()` (one file, in, everything asked for, out) and
 * `close()`.
 */
export interface Ffmpeg {
	readonly kind: FfmpegKind;
	status: (options?: { refresh?: boolean }) => Promise<FfmpegStatus>;
	install?: (options?: InstallOptions) => Promise<InstallResult>;
	process: (
		request: MediaRequest,
		options?: { signal?: AbortSignal },
	) => Promise<MediaResult>;
	close: () => Promise<void>;
}
