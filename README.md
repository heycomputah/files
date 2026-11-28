# Computah Files

Seamlessly convert anything to a machine-readable format.

```ts
import { createConverter } from "@computah/files";

const converter = createConverter({ formats: ["pdf", "image/*"] });
const parts = await converter.convert(file); // AI SDK TextPart | FilePart[]
```

`formats` is what the model takes natively, said however is easiest: an
extension (`pdf`, `.pdf`), a media type (`application/pdf`), or a whole kind
(`image/*`, `image/`, `image`). A file in one of them is passed on untouched,
as a file part. Everything else is converted:

| File                         | Becomes                                                                |
| ---------------------------- | ---------------------------------------------------------------------- |
| Documents (DOCX, XLSX, PDF…) | Markdown from `markitdown-core`, as a text part labelled with its name |
| Text                         | Its text, labelled with its name                                       |
| Media of a kind it takes     | The same media in a format it takes (HEIC → PNG, M4A → MP3, MKV → MP4) |
| Video                        | Frames, its sound (or spectrograms), captions, chapters and tags       |
| Audio                        | Spectrograms, a transcript, tags                                       |

`convert` takes bytes with a name (`{ data, name?, mediaType? }`), a `Blob` or
`File`, or an AI SDK file part. The type is told from the file's signature
first, then its given type and name.

## Media

```ts
createConverter({
	formats: ["image/*"],
	media: {
		frames: { count: 8, maxDimension: 768 }, // or false
		spectrogram: { count: 4, segment: 60, width: 1024 }, // or false
		captions: true,
		transcode: true,
	},
	transcribe: ({ data }) => transcribe({ model, audio: data }), // AI SDK's, or any
});
```

Frames and spectrograms are only made for a model that takes images. A
spectrogram is three panels on one time axis: the full range (0–16 kHz, log
frequency), the low end (0–2 kHz: kick, snare, bass) and the waveform.

## ffmpeg

Media goes through an `Ffmpeg`, which answers the same questions wherever it
runs:

```ts
const ffmpeg = nativeFfmpeg();

await ffmpeg.status(); // { available, kind, version, path, source, installable }
await ffmpeg.install(); // a pinned static build into ~/.computah, else the package manager
await ffmpeg.process(request); // one file in, everything asked for out
await ffmpeg.close();
```

| Ffmpeg            | Runs                                      | From                   |
| ----------------- | ----------------------------------------- | ---------------------- |
| `nativeFfmpeg()`  | the machine's ffmpeg, or one it installed | `@computah/files/node` |
| `remoteFfmpeg(…)` | in another process, over IPC              | `@computah/files`      |
| `wasmFfmpeg()`    | ffmpeg.wasm (ffmpeg 5.1), in a worker     | `@computah/files`      |
| `autoFfmpeg([…])` | the first of these that is available      | `@computah/files`      |

Without an `ffmpeg` option, a converter uses `autoFfmpeg()`: native, then
WebAssembly, in Node, Bun and Deno (which get the `node` entry from
`@computah/files`); WebAssembly elsewhere. The WebAssembly core is fetched
when first needed from a pinned CDN copy and checked against its hashes (Node
keeps it in `~/.computah/ffmpeg/wasm`); pass `load` to host it yourself.

A native ffmpeg is found through `FFMPEG_PATH`, one `install()` put in
`~/.computah`, PATH, the usual install locations and the login shell's PATH.

### Electron

The renderer asks the main process to run ffmpeg, and falls back to
WebAssembly where it cannot. Only requests cross (what to make, never ffmpeg
arguments), checked on arrival.

```ts
// main
const ffmpeg = serveFfmpeg(nativeFfmpeg());
ipcMain.handle("ffmpeg:status", () => ffmpeg.status());
ipcMain.handle("ffmpeg:process", (_, request) => ffmpeg.process(request));

// renderer
const converter = createConverter({
	formats,
	ffmpeg: autoFfmpeg([remoteFfmpeg(window.desktop.ffmpeg), wasmFfmpeg()]),
});
```
