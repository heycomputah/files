/**
 * An image's size, read from its header: enough to know whether it needs
 * scaling down without decoding it. PNG, JPEG, GIF and WebP, the types
 * models take; undefined for anything else, or a header it cannot read.
 */
export const imageSize = (
	data: Uint8Array,
): { width: number; height: number } | undefined => {
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const at = (offset: number, length: number) =>
		String.fromCharCode(...data.subarray(offset, offset + length));
	const size = (width: number, height: number) =>
		width > 0 && height > 0 ? { width, height } : undefined;
	try {
		// PNG: IHDR is the first chunk.
		if (data[0] === 0x89 && at(1, 3) === "PNG" && at(12, 4) === "IHDR") {
			return size(view.getUint32(16), view.getUint32(20));
		}
		// GIF: the logical screen.
		if (at(0, 4) === "GIF8") {
			return size(view.getUint16(6, true), view.getUint16(8, true));
		}
		// WebP: lossy (VP8), lossless (VP8L) or extended (VP8X).
		if (at(0, 4) === "RIFF" && at(8, 4) === "WEBP") {
			const chunk = at(12, 4);
			if (chunk === "VP8 ") {
				return size(
					view.getUint16(26, true) & 0x3fff,
					view.getUint16(28, true) & 0x3fff,
				);
			}
			if (chunk === "VP8L") {
				const bits = view.getUint32(21, true);
				return size((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
			}
			if (chunk === "VP8X") {
				const u24 = (offset: number) =>
					(data[offset] ?? 0) |
					((data[offset + 1] ?? 0) << 8) |
					((data[offset + 2] ?? 0) << 16);
				return size(u24(24) + 1, u24(27) + 1);
			}
			return undefined;
		}
		// JPEG: the first start-of-frame marker.
		if (data[0] === 0xff && data[1] === 0xd8) {
			let offset = 2;
			while (offset + 9 < data.length) {
				if (data[offset] !== 0xff) return undefined;
				const marker = data[offset + 1] ?? 0;
				if (marker === 0xff) {
					offset++;
					continue;
				}
				// Standalone markers carry no length.
				if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
					offset += 2;
					continue;
				}
				const isFrame =
					marker >= 0xc0 &&
					marker <= 0xcf &&
					marker !== 0xc4 &&
					marker !== 0xc8 &&
					marker !== 0xcc;
				if (isFrame) {
					return size(view.getUint16(offset + 7), view.getUint16(offset + 5));
				}
				offset += 2 + view.getUint16(offset + 2);
			}
		}
	} catch {}
	return undefined;
};
