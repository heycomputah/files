import { Formats } from "../formats.ts";
import { type Command, Commands } from "./commands.ts";
import type {
	Ffmpeg,
	FfmpegKind,
	FfmpegStatus,
	InstallOptions,
	InstallResult,
	MediaResult,
} from "./schema.ts";

export interface RunResult {
	/** The exit status; -1 where ffmpeg could not be started. */
	code: number;
	/** What ffmpeg printed: its log, on stderr. */
	log: string;
	/** The outputs the command named, those it wrote. */
	files: Record<string, Uint8Array>;
}

/**
 * Files put somewhere ffmpeg can read them, for the commands run against
 * them. Names are bare (`input.mp4`, `frame-0.jpg`): a session decides where
 * they live, and nothing outside it is read or written.
 */
export interface FfmpegSession {
	run: (
		command: Command,
		options?: { signal?: AbortSignal; timeout?: number },
	) => Promise<RunResult>;
	close: () => Promise<void>;
}

/** Runs ffmpeg itself: a binary, a WebAssembly build, or anything else. */
export interface FfmpegRunner {
	open: (
		files: Record<string, Uint8Array>,
		options?: { signal?: AbortSignal },
	) => Promise<FfmpegSession>;
	close?: () => Promise<void>;
}

const message = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

/**
 * An ffmpeg over a runner. Everything a request asks for is made from one
 * session, so the input is only put in place once; what cannot be made is
 * a warning in the result rather than a failure of the whole.
 */
export const createFfmpeg = ({
	kind,
	runner,
	status,
	install,
	timeout = 300_000,
}: {
	kind: FfmpegKind;
	runner: FfmpegRunner;
	status: (options?: { refresh?: boolean }) => Promise<FfmpegStatus>;
	install?: (options?: InstallOptions) => Promise<InstallResult>;
	/** Milliseconds any one command may take. */
	timeout?: number;
}): Ffmpeg => ({
	kind,
	status,
	...(install ? { install } : {}),
	close: async () => {
		await runner.close?.();
	},

	process: async (request, options) => {
		const signal = options?.signal;
		const ext =
			(request.name && /\.([\w-]{1,10})$/.exec(request.name)?.[1]) ??
			Formats.extension(request.mediaType) ??
			"bin";
		const input = `input.${ext.toLowerCase()}`;
		const session = await runner.open({ [input]: request.data }, { signal });
		try {
			const run = async (command: Command) => {
				signal?.throwIfAborted();
				const result = await session.run(command, { signal, timeout });
				const missing = command.outputs.filter((name) => !result.files[name]);
				if (result.code !== 0 || missing.length) {
					throw new Error(
						Commands.tail(result.log) ||
							`ffmpeg exited with status ${result.code}`,
					);
				}
				return result.files;
			};

			const probe = await session.run(Commands.probe(input), {
				signal,
				timeout,
			});
			const info = Commands.parseInfo(probe.log);
			if (!info?.streams.length) {
				throw new Error(
					`ffmpeg could not read ${request.name ?? "the file"}: ${Commands.tail(probe.log, 2) || "no streams"}`,
				);
			}

			const result: MediaResult = {
				info,
				frames: [],
				spectrograms: [],
				captions: [],
				warnings: [],
			};
			const attempt = async (what: string, make: () => Promise<void>) => {
				try {
					await make();
				} catch (error) {
					if (signal?.aborted) throw error;
					result.warnings.push(`${what}: ${message(error)}`);
				}
			};

			const { transcode, frames, spectrogram, captions, audio } = request;
			const picture = Commands.picture(info);
			const sound = info.streams.find((stream) => stream.type === "audio");

			if (transcode) {
				await attempt(`Converting to ${transcode.mediaType}`, async () => {
					const command = Commands.transcode(input, info, transcode);
					const [output = ""] = command.outputs;
					const data = (await run(command))[output];
					if (data) {
						result.transcoded = {
							data,
							mediaType: Formats.canonical(transcode.mediaType),
						};
					}
				});
			}

			if (frames && picture && !picture.attachedPic) {
				const times = Commands.frameTimes(
					info.duration,
					frames.count,
					frames.spacing,
				);
				for (const [i, time] of times.entries()) {
					await attempt(`Taking a frame at ${time.toFixed(1)}s`, async () => {
						const output = `frame-${i}.${Formats.extension(frames.mediaType)}`;
						const data = (
							await run(
								Commands.frame(input, picture, time, { ...frames, output }),
							)
						)[output];
						if (data) {
							result.frames.push({ data, mediaType: frames.mediaType, time });
						}
					});
				}
			}

			if (spectrogram && sound) {
				const segments = Commands.segments(info.duration, spectrogram);
				for (const [i, { start, end }] of segments.entries()) {
					await attempt("Drawing a spectrogram", async () => {
						const output = `spectrogram-${i}.${Formats.extension(spectrogram.mediaType)}`;
						const files = await run(
							Commands.spectrogram(input, sound, {
								start,
								end,
								width: spectrogram.width,
								mediaType: spectrogram.mediaType,
								output,
							}),
						);
						const data = files[output];
						if (data) {
							result.spectrograms.push({
								data,
								mediaType: spectrogram.mediaType,
								start,
								end: end ?? info.duration ?? start,
							});
						}
					});
				}
			}

			if (captions) {
				for (const stream of info.streams) {
					if (stream.type !== "subtitle") continue;
					if (!Commands.isTextSubtitle(stream)) {
						result.warnings.push(
							`Subtitle stream ${stream.index} (${stream.codec}) is pictures, not text, and was left out.`,
						);
						continue;
					}
					await attempt(`Reading subtitles ${stream.index}`, async () => {
						const command = Commands.captions(input, stream);
						const [output = ""] = command.outputs;
						const data = (await run(command))[output];
						if (data) {
							result.captions.push({
								stream: stream.index,
								...(stream.language ? { language: stream.language } : {}),
								...(stream.title ? { title: stream.title } : {}),
								vtt: new TextDecoder().decode(data),
							});
						}
					});
				}
			}

			if (audio && sound) {
				await attempt("Extracting the sound", async () => {
					const command = Commands.audio(input, sound, audio.mediaType);
					const [output = ""] = command.outputs;
					const data = (await run(command))[output];
					if (data) {
						result.audio = {
							data,
							mediaType: Formats.canonical(audio.mediaType),
						};
					}
				});
			}

			return result;
		} finally {
			await session.close().catch(() => {});
		}
	},
});
