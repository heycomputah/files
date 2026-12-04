import type { MediaInfo } from "./ffmpeg/schema.ts";
import type { Measure } from "./tokens.ts";

/** Pages of a PDF, counted from its page objects; undefined where none are seen. */
export const pdfPages = (data: Uint8Array): number | undefined => {
	const text = new TextDecoder("latin1").decode(data);
	// Page objects, where they are not packed into compressed object streams.
	const pages = text.match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
	if (pages) return pages;
	// The page tree's own count, the largest of them being the root's.
	let count = 0;
	for (const match of text.matchAll(
		/\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)/g,
	)) {
		count = Math.max(count, Number(match[1]));
	}
	return count || undefined;
};

/** Typical bytes per second, for a file whose length could not be read. */
const BYTES_PER_SECOND = { audio: 16_000, video: 250_000 } as const;

/** Sound or video, measured from what ffmpeg read of it, or guessed from its size. */
export const mediaMeasure = (
	kind: "audio" | "video",
	bytes: number,
	info?: MediaInfo,
): Measure => {
	const seconds =
		info?.duration ?? Math.max(1, Math.round(bytes / BYTES_PER_SECOND[kind]));
	if (kind === "audio") return { type: "audio", seconds };
	const picture = info?.streams.find(
		(stream) => stream.type === "video" && !stream.attachedPic,
	);
	return {
		type: "video",
		seconds,
		...(picture?.width && picture.height
			? { width: picture.width, height: picture.height }
			: {}),
	};
};
