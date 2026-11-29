import { imageSize } from "./image.ts";

describe("imageSize", () => {
	it("reads PNG, GIF, WebP and JPEG headers", () => {
		const png = new Uint8Array(24);
		png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
		png.set([0x49, 0x48, 0x44, 0x52], 12);
		new DataView(png.buffer).setUint32(16, 1200);
		new DataView(png.buffer).setUint32(20, 900);
		expect(imageSize(png)).toEqual({ width: 1200, height: 900 });

		const gif = new Uint8Array([
			0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00,
		]);
		expect(imageSize(gif)).toEqual({ width: 320, height: 240 });

		const webp = new Uint8Array(30);
		webp.set(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8X"));
		webp.set([0x1f, 0x03, 0x00, 0x57, 0x02, 0x00], 24);
		expect(imageSize(webp)).toEqual({ width: 800, height: 600 });

		const jpeg = new Uint8Array([
			0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11,
			0x08, 0x02, 0x58, 0x03, 0x20, 0x03,
		]);
		expect(imageSize(jpeg)).toEqual({ width: 800, height: 600 });
	});

	it("knows nothing of other types", () => {
		expect(imageSize(new Uint8Array([0x42, 0x4d, 0, 0]))).toBeUndefined();
		expect(imageSize(new Uint8Array())).toBeUndefined();
	});
});
