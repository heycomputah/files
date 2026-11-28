/**
 * computah files for Node, Bun and Deno: everything the neutral entry
 * has, plus the ffmpeg installed on this machine (found, or installed by
 * `install()`), tried before WebAssembly, whose core is kept on disk and
 * run in a worker thread.
 */
import { setDefaultFfmpeg } from "./ffmpeg/auto.ts";
import { nativeFfmpeg, nodeWasmFfmpeg } from "./ffmpeg/native.ts";

export * from "./ffmpeg/native.ts";
export * from "./index.ts";

setDefaultFfmpeg(() => [nativeFfmpeg(), nodeWasmFfmpeg()]);
