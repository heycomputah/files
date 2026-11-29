import { autoFfmpeg } from "./auto.ts";
import type { Ffmpeg, FfmpegStatus, MediaRequest } from "./schema.ts";

const make = (name: string, status: Partial<FfmpegStatus>) => {
	const served: string[] = [];
	const ffmpeg: Ffmpeg = {
		kind: "native",
		status: async () => ({ available: true, kind: "native", ...status }),
		process: async () => {
			served.push(name);
			return {
				info: { tags: {}, chapters: [], streams: [] },
				frames: [],
				spectrograms: [],
				captions: [],
				warnings: [],
			};
		},
		close: async () => {},
	};
	return { ffmpeg, served };
};

const request = (mediaType: string): MediaRequest => ({
	data: new Uint8Array([1]),
	mediaType: "image/bmp",
	transcode: { mediaType },
});

describe("autoFfmpeg", () => {
	it("sends what the first cannot write to the next that can", async () => {
		const native = make("native", { encodes: ["image/png"] });
		const wasm = make("wasm", {});
		const ffmpeg = autoFfmpeg([native.ffmpeg, wasm.ffmpeg]);
		await ffmpeg.process(request("image/png"));
		await ffmpeg.process(request("image/webp"));
		expect(native.served).toEqual(["native"]);
		expect(wasm.served).toEqual(["wasm"]);
		// Between them, they write anything.
		expect((await ffmpeg.status()).encodes).toBeUndefined();
	});

	it("writes what none of them can with the first", async () => {
		const first = make("first", { encodes: ["image/png"] });
		const second = make("second", { encodes: ["image/jpeg"] });
		const ffmpeg = autoFfmpeg([first.ffmpeg, second.ffmpeg]);
		expect((await ffmpeg.status()).encodes).toEqual([
			"image/png",
			"image/jpeg",
		]);
		await ffmpeg.process(request("image/webp"));
		expect(first.served).toEqual(["first"]);
	});

	it("skips ffmpegs that are not available", async () => {
		const missing = make("missing", { available: false, error: "nope" });
		const wasm = make("wasm", {});
		const ffmpeg = autoFfmpeg([missing.ffmpeg, wasm.ffmpeg]);
		await ffmpeg.process(request("image/png"));
		expect(wasm.served).toEqual(["wasm"]);
	});
});
