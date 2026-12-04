/**
 * computah files: any file, as AI SDK parts a model reads.
 *
 * A file the model takes natively is passed on untouched. Documents become
 * Markdown (markitdown-core); media goes through ffmpeg, re-encoded where
 * the model takes the kind but not the format, else turned into what it
 * does read: frames, spectrograms, captions, a transcript.
 *
 * This entry runs anywhere. Node, Bun and Deno get `./node.ts` instead,
 * which adds an ffmpeg installed on the machine ahead of WebAssembly.
 */

export { type ConvertCache, createCache, digest } from "./cache.ts";
export * from "./convert.ts";
export { autoFfmpeg, setDefaultFfmpeg } from "./ffmpeg/auto.ts";
export { type Command, Commands } from "./ffmpeg/commands.ts";
export {
	createFfmpeg,
	type FfmpegRunner,
	type FfmpegSession,
	type RunResult,
} from "./ffmpeg/ffmpeg.ts";
export {
	type FfmpegTransport,
	remoteFfmpeg,
	serveFfmpeg,
} from "./ffmpeg/remote.ts";
export * from "./ffmpeg/schema.ts";
export {
	fetchCore,
	WASM_CORE,
	type WasmCore,
	type WasmFfmpegOptions,
	type WasmLoader,
	type WorkerFactory,
	type WorkerLike,
	wasmFfmpeg,
	webWorker,
} from "./ffmpeg/wasm.ts";
export {
	type Bytes,
	type ContextFile,
	type FileInput,
	Files,
	type Input,
} from "./file.ts";
export * from "./formats.ts";
export { type FileLabel, Text } from "./text.ts";
export {
	type Measure,
	type TokenFamily,
	type TokenProfile,
	Tokens,
} from "./tokens.ts";
