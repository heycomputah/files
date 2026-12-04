import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FilePart } from "ai";
import { createConverter } from "./convert.ts";
import { remoteFfmpeg, serveFfmpeg } from "./ffmpeg/remote.ts";
import type { Ffmpeg, MediaRequest, MediaResult } from "./ffmpeg/schema.ts";
import { Files } from "./file.ts";
import { imageSize } from "./image.ts";
import { autoFfmpeg, nativeFfmpeg, nodeWasmFfmpeg } from "./node.ts";

const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48,
	0x44, 0x52,
]);

/** An ffmpeg that records what it is asked for and makes it up. */
const fake = (
	answer: Partial<MediaResult> = {},
	{ encodes }: { encodes?: string[] } = {},
) => {
	const requests: MediaRequest[] = [];
	const ffmpeg: Ffmpeg = {
		kind: "native",
		status: async () => ({
			available: true,
			kind: "native",
			...(encodes ? { encodes } : {}),
		}),
		process: async (request) => {
			requests.push(request);
			return {
				info: {
					duration: 10,
					tags: {},
					chapters: [],
					streams: [
						{ index: 0, type: "video", codec: "h264", description: "" },
						{ index: 1, type: "audio", codec: "aac", description: "" },
					],
				},
				frames: request.frames
					? [{ data: PNG, mediaType: request.frames.mediaType, time: 5 }]
					: [],
				spectrograms: [],
				captions: [],
				warnings: [],
				...(request.transcode
					? {
							transcoded: {
								data: new Uint8Array([1]),
								mediaType: request.transcode.mediaType,
							},
						}
					: {}),
				...(request.audio
					? { audio: { data: new Uint8Array([2]), mediaType: "audio/mpeg" } }
					: {}),
				...answer,
			};
		},
		close: async () => {},
	};
	return { ffmpeg, requests };
};

/** A PNG's signature and header, for an image of this size. */
const PNG_OF = (width: number, height: number) => {
	const data = new Uint8Array(33);
	data.set(PNG);
	const view = new DataView(data.buffer);
	view.setUint32(16, width);
	view.setUint32(20, height);
	return data;
};

const MP4 = new Uint8Array([
	0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0x02, 0,
	0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
]);

describe("Files.detect", () => {
	it("trusts a signature over a name, and text over a name's guess", async () => {
		expect(await Files.detect({ data: PNG, name: "photo.jpg" })).toBe(
			"image/png",
		);
		const code = new TextEncoder().encode("export const a = 1;");
		expect(await Files.detect({ data: code, name: "a.ts" })).toBe("text/plain");
		expect(
			await Files.detect({
				data: new TextEncoder().encode("a,b\n1,2"),
				name: "x.csv",
			}),
		).toBe("text/csv");
	});

	it("reads AI SDK file parts and base64", async () => {
		const part: FilePart = {
			type: "file",
			mediaType: "image",
			filename: "x.png",
			data: { type: "data", data: btoa(String.fromCharCode(...PNG)) },
		};
		expect(await Files.read(part)).toMatchObject({
			mediaType: "image/png",
			name: "x.png",
		});
		expect(
			await Files.read({
				type: "file",
				mediaType: "image/png",
				data: new URL("https://example.com/x.png"),
			}),
		).toBeUndefined();
	});
});

describe("createConverter", () => {
	it("passes on what the model takes, untouched", async () => {
		const { ffmpeg, requests } = fake();
		const converter = createConverter({ formats: ["image/*"], ffmpeg });
		const [part] = await converter.convert({ data: PNG, name: "a.png" });
		expect(part).toEqual({
			type: "file",
			mediaType: "image/png",
			filename: "a.png",
			data: { type: "data", data: PNG },
		});
		expect(requests).toHaveLength(0);
	});

	it("converts media into a format of a kind the model takes", async () => {
		const { ffmpeg, requests } = fake();
		const converter = createConverter({ formats: ["video/webm"], ffmpeg });
		const parts = await converter.convert({ data: MP4, name: "clip.mp4" });
		expect(requests[0]?.transcode?.mediaType).toBe("video/webm");
		expect(requests[0]?.frames).toBeUndefined();
		expect(parts).toMatchObject([
			{ type: "file", mediaType: "video/webm", filename: "clip.webm" },
		]);
	});

	it("gives a model that hears and sees a video's sound and frames", async () => {
		const { ffmpeg, requests } = fake();
		const converter = createConverter({ formats: ["jpg", "mp3"], ffmpeg });
		const parts = await converter.convert({ data: MP4, name: "clip.mp4" });
		expect(requests[0]).toMatchObject({
			transcode: { mediaType: "audio/mpeg" },
			frames: { mediaType: "image/jpeg" },
			captions: true,
		});
		expect(requests[0]?.spectrogram).toBeUndefined();
		expect(parts.map((part) => part.type)).toEqual([
			"text",
			"file",
			"text",
			"file",
			"text",
		]);
		expect(parts[0]).toMatchObject({
			text: expect.stringContaining('<file name="clip.mp4" type="video/mp4">'),
		});
		expect(parts.at(-1)).toEqual({ type: "text", text: "</file>" });
	});

	it("transcribes for a model that cannot hear", async () => {
		const { ffmpeg, requests } = fake();
		const converter = createConverter({
			formats: [],
			ffmpeg,
			transcribe: async () => ({
				text: "hi there",
				segments: [{ text: "hi there", startSecond: 1, endSecond: 2 }],
			}),
		});
		const [part] = await converter.convert({ data: MP4, name: "clip.mp4" });
		expect(requests[0]?.audio).toEqual({ mediaType: "audio/mpeg" });
		expect(requests[0]?.frames).toBeUndefined();
		expect(part).toMatchObject({
			type: "text",
			text: expect.stringContaining("Transcript:\n[0:01] hi there"),
		});
	});

	it("describes media it could not convert to the model's format", async () => {
		const { ffmpeg, requests } = fake({
			transcoded: undefined,
			warnings: ["Converting to image/png: no"],
		});
		const converter = createConverter({ formats: ["image/png"], ffmpeg });
		const parts = await converter.convert({
			data: new Uint8Array([0x42, 0x4d, 0, 0, 0, 0, 0, 0, 0, 0, 0x36]),
			name: "a.bmp",
		});
		expect(requests).toHaveLength(2);
		expect(requests[1]?.transcode).toBeUndefined();
		expect(parts[0]).toMatchObject({
			text: expect.stringContaining("Converting to image/png: no"),
		});
	});

	it("converts only into types the ffmpeg can write", async () => {
		const { ffmpeg, requests } = fake({}, { encodes: ["image/png"] });
		const converter = createConverter({
			formats: ["image/webp", "image/png"],
			ffmpeg,
		});
		const parts = await converter.convert({ data: MP4, name: "clip.mp4" });
		expect(requests[0]?.frames?.mediaType).toBe("image/png");
		expect(parts.filter((part) => part.type === "file")).toMatchObject([
			{ mediaType: "image/png" },
		]);
	});

	it("tries the model's next type when one cannot be written", async () => {
		const { ffmpeg, requests } = fake();
		const failing: Ffmpeg = {
			...ffmpeg,
			process: async (request) => {
				const result = await ffmpeg.process(request);
				if (request.transcode?.mediaType !== "image/png") return result;
				const { transcoded: _, ...rest } = result;
				return { ...rest, warnings: ["Converting to image/png: no"] };
			},
		};
		const converter = createConverter({
			formats: ["image/png", "image/jpeg"],
			ffmpeg: failing,
		});
		const parts = await converter.convert({
			data: new Uint8Array([0x42, 0x4d, 0, 0, 0, 0, 0, 0, 0, 0, 0x36]),
			name: "a.bmp",
		});
		expect(requests.map((request) => request.transcode?.mediaType)).toEqual([
			"image/png",
			"image/jpeg",
		]);
		expect(parts).toMatchObject([
			{ type: "file", mediaType: "image/jpeg", filename: "a.jpg" },
		]);
	});

	it("scales down images the model takes that are too large", async () => {
		const large = PNG_OF(4000, 3000);
		const { ffmpeg, requests } = fake();
		const converter = createConverter({
			formats: ["image/jpeg", "image/png"],
			ffmpeg,
			media: { transcode: { maxDimension: 1568 } },
		});
		const [part] = await converter.convert({ data: large, name: "big.png" });
		expect(requests).toEqual([
			expect.objectContaining({
				transcode: { mediaType: "image/png", maxDimension: 1568 },
			}),
		]);
		expect(part).toMatchObject({ mediaType: "image/png", filename: "big.png" });

		// One that fits never reaches ffmpeg.
		const small = PNG_OF(800, 600);
		const [same] = await converter.convert({ data: small, name: "small.png" });
		expect(requests).toHaveLength(1);
		expect(same).toMatchObject({ data: { data: small } });
	});

	it("sends a large image as it is where it cannot be scaled", async () => {
		const large = PNG_OF(4000, 3000);
		const { ffmpeg } = fake({ transcoded: undefined, warnings: ["no"] });
		const converter = createConverter({
			formats: ["image/png"],
			ffmpeg,
			media: { transcode: { maxDimension: 1568 } },
		});
		const [part] = await converter.convert({ data: large, name: "big.png" });
		expect(part).toMatchObject({
			mediaType: "image/png",
			data: { data: large },
		});
	});

	it("labels text it decodes with the file's name", async () => {
		const converter = createConverter({ formats: [], ffmpeg: false });
		const parts = await converter.convert({
			data: new TextEncoder().encode("const a = 1;"),
			name: "a.ts",
		});
		expect(parts).toEqual([
			{
				type: "text",
				text: '<file name="a.ts" type="text/plain">\nconst a = 1;\n</file>',
			},
		]);
	});
});

describe("remoteFfmpeg", () => {
	it("checks requests on the serving side and results on the asking side", async () => {
		const { ffmpeg } = fake();
		const served = serveFfmpeg(ffmpeg);
		// What crossing a process boundary does to values.
		const remote = remoteFfmpeg({
			status: async () => structuredClone(await served.status()),
			process: async (request) =>
				structuredClone(await served.process(structuredClone(request))),
		});
		expect(await remote.status()).toMatchObject({
			available: true,
			kind: "remote",
		});
		const result = await remote.process({
			data: MP4,
			mediaType: "video/mp4",
			frames: { count: 1, maxDimension: 64, mediaType: "image/png" },
		});
		expect(result.frames[0]?.data).toBeInstanceOf(Uint8Array);
		await expect(
			served.process({ data: "not bytes", mediaType: "video/mp4" }),
		).rejects.toThrow();
		await expect(
			served.process({
				data: MP4,
				mediaType: "video/mp4",
				frames: { count: 10_000, maxDimension: 64, mediaType: "image/png" },
			}),
		).rejects.toThrow();
	});
});

const hasFfmpeg =
	spawnSync("ffmpeg", ["-hide_banner", "-version"]).status === 0;

describe.skipIf(!hasFfmpeg)("with a native ffmpeg", () => {
	const dir = mkdtempSync(join(tmpdir(), "computah-files-test-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("turns a video into frames, a spectrogram, captions and chapters", async () => {
		writeFileSync(
			join(dir, "subs.srt"),
			"1\n00:00:00,500 --> 00:00:01,500\nHello there.\n",
		);
		writeFileSync(
			join(dir, "meta.txt"),
			";FFMETADATA1\ntitle=Test clip\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=2000\ntitle=Intro\n",
		);
		const made = spawnSync(
			"ffmpeg",
			[
				"-hide_banner",
				"-loglevel",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=s=320x240:d=2:r=10",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=440:duration=2",
				"-i",
				"subs.srt",
				"-i",
				"meta.txt",
				"-map",
				"0",
				"-map",
				"1",
				"-map",
				"2",
				"-map_metadata",
				"3",
				"-map_chapters",
				"3",
				"-c:v",
				"mpeg4",
				"-c:a",
				"aac",
				"-c:s",
				"mov_text",
				"-y",
				"clip.mp4",
			],
			{ cwd: dir },
		);
		expect(made.status).toBe(0);

		const ffmpeg = nativeFfmpeg();
		const converter = createConverter({ formats: ["image/*"], ffmpeg });
		const parts = await converter.convert({
			data: readFileSync(join(dir, "clip.mp4")),
			name: "clip.mp4",
		});
		const text = parts
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		expect(text).toContain("- title: Test clip");
		expect(text).toContain("- 0:00–0:02 Intro");
		expect(text).toContain("[0:00.5] Hello there.");
		expect(text).toContain("Frame at 0:00.5:");
		expect(text).toContain("Spectrogram of 0:00.0–0:02.0");
		const files = parts.filter((part) => part.type === "file");
		expect(files.map((part) => part.mediaType)).toEqual([
			"image/jpeg",
			"image/jpeg",
			"image/png",
		]);
		await ffmpeg.close();
	});

	it("scales a large image down in its own format", async () => {
		const made = spawnSync(
			"ffmpeg",
			[
				"-hide_banner",
				"-loglevel",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=s=3000x2000",
				"-frames:v",
				"1",
				"-y",
				"big.jpg",
			],
			{ cwd: dir },
		);
		expect(made.status).toBe(0);
		const ffmpeg = nativeFfmpeg();
		const converter = createConverter({
			formats: ["image/jpeg", "image/png"],
			ffmpeg,
			media: { transcode: { maxDimension: 1000 } },
		});
		const [part] = await converter.convert({
			data: readFileSync(join(dir, "big.jpg")),
			name: "big.jpg",
		});
		expect(part).toMatchObject({
			mediaType: "image/jpeg",
			filename: "big.jpg",
		});
		const data = (part as FilePart & { data: { data: Uint8Array } }).data.data;
		expect(imageSize(data)).toEqual({ width: 1000, height: 667 });
		await ffmpeg.close();
	});

	it("writes what the native ffmpeg cannot with WebAssembly", async () => {
		const native = nativeFfmpeg();
		const status = await native.status();
		expect(status.encodes).toContain("image/png");
		const made = spawnSync(
			"ffmpeg",
			[
				"-hide_banner",
				"-loglevel",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=s=64x48",
				"-frames:v",
				"1",
				"-y",
				"a.bmp",
			],
			{ cwd: dir },
		);
		expect(made.status).toBe(0);
		const ffmpeg = autoFfmpeg([native, nodeWasmFfmpeg()]);
		const converter = createConverter({ formats: ["image/webp"], ffmpeg });
		const [part] = await converter.convert({
			data: readFileSync(join(dir, "a.bmp")),
			name: "a.bmp",
		});
		expect(part).toMatchObject({ type: "file", mediaType: "image/webp" });
		await ffmpeg.close();
	}, 120_000);
});

describe("Converter.measure", () => {
	it("measures an image the model takes from its header, without ffmpeg", async () => {
		const { ffmpeg, requests } = fake();
		const converter = createConverter({
			formats: ["image/png"],
			ffmpeg,
			media: { transcode: { maxDimension: 1568 } },
		});
		expect(
			await converter.measure({ data: PNG_OF(4000, 3000), name: "big.png" }),
		).toEqual([{ type: "image", width: 1568, height: 1176 }]);
		expect(requests).toHaveLength(0);
	});

	it("measures sound and video the model takes by what ffmpeg reads, once", async () => {
		const { ffmpeg, requests } = fake();
		const converter = createConverter({ formats: ["video/mp4"], ffmpeg });
		const clip = { data: MP4, name: "clip.mp4" };
		const first = await converter.measure(clip);
		expect(first).toEqual([{ type: "video", seconds: 10 }]);
		expect(await converter.measure(clip)).toEqual(first);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.transcode).toBeUndefined();
	});

	it("converts what the model does not take once, for measuring and sending", async () => {
		const { ffmpeg, requests } = fake();
		const converter = createConverter({ formats: ["image/png"], ffmpeg });
		const clip = { data: MP4, name: "clip.mp4" };
		const measures = await converter.measure(clip);
		expect(measures.some((measure) => measure.type === "text")).toBe(true);
		// The description, and the frame.
		expect(measures.length).toBeGreaterThan(1);
		const parts = await converter.convert(clip);
		expect(await converter.convert(clip)).toBe(parts);
		expect(requests).toHaveLength(1);
	});
});
