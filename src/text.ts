import type { MediaInfo } from "./ffmpeg/schema.ts";

/** What a model reads about a file before its contents. */
export interface FileLabel {
	name?: string;
	mediaType: string;
}

const attribute = (value: string) =>
	value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

const attributes = ({ name, mediaType }: FileLabel) =>
	`${name ? ` name="${attribute(name)}"` : ""} type="${attribute(mediaType)}"`;

export const Text = {
	/** `1:02:03`, `2:03`, or `0:03.5` where `precise`. */
	time: (seconds: number, precise = false) => {
		const total = Math.max(0, seconds);
		const hours = Math.floor(total / 3600);
		const minutes = Math.floor((total % 3600) / 60);
		const rest = total % 60;
		const secs = precise
			? rest.toFixed(1).padStart(4, "0")
			: String(Math.floor(rest)).padStart(2, "0");
		return hours
			? `${hours}:${String(minutes).padStart(2, "0")}:${secs}`
			: `${minutes}:${secs}`;
	},

	open: (file: FileLabel) => `<file${attributes(file)}>`,

	close: () => "</file>",

	/** A file's text, labelled with its name and type. */
	wrap: (file: FileLabel, body: string) =>
		`${Text.open(file)}\n${body.trim()}\n${Text.close()}`,

	/**
	 * WebVTT as a transcript: one line per cue, stamped with when it starts,
	 * markup dropped, and a cue that repeats the one before it (as rolling
	 * captions do) left out.
	 */
	captions: (vtt: string, precise = false) => {
		const lines: string[] = [];
		let previous = "";
		for (const block of vtt.replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
			const rows = block.split("\n");
			const timing = rows.findIndex((row) => row.includes("-->"));
			if (timing < 0) continue;
			const start = /^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)/.exec(
				rows[timing]?.trim() ?? "",
			);
			if (!start) continue;
			const seconds =
				Number(start[1] ?? 0) * 3600 + Number(start[2]) * 60 + Number(start[3]);
			const text = rows
				.slice(timing + 1)
				.join(" ")
				.replace(/<[^>]*>/g, "")
				.replace(/&nbsp;/g, " ")
				.replace(/&amp;/g, "&")
				.replace(/&lt;/g, "<")
				.replace(/&gt;/g, ">")
				.replace(/\s+/g, " ")
				.trim();
			if (!text || text === previous) continue;
			previous = text;
			lines.push(`[${Text.time(seconds, precise)}] ${text}`);
		}
		return lines.join("\n");
	},

	/**
	 * What ffmpeg found in a file, as a few lines a model can read. A still
	 * image is one picture, whatever frame rate ffmpeg reads it at.
	 */
	describe: (info: MediaInfo, still = false) => {
		const lines: string[] = [];
		const facts = [
			info.duration !== undefined && !still
				? `Duration ${Text.time(info.duration, info.duration < 60)}`
				: undefined,
			info.container && !still ? `container ${info.container}` : undefined,
			info.bitrate && !still
				? `${Math.round(info.bitrate / 1000)} kb/s`
				: undefined,
		].filter(Boolean);
		if (facts.length) lines.push(facts.join(", "));

		for (const stream of info.streams) {
			const parts = [
				stream.attachedPic
					? "cover art"
					: still && stream.type === "video"
						? "image"
						: stream.type,
				stream.codec,
				stream.width && stream.height
					? `${stream.width}×${stream.height}`
					: undefined,
				stream.fps && !still ? `${stream.fps} fps` : undefined,
				stream.sampleRate
					? `${stream.sampleRate / 1000} kHz ${stream.channels ?? ""}`.trim()
					: undefined,
				stream.language ? `language ${stream.language}` : undefined,
				stream.title ? `"${stream.title}"` : undefined,
			].filter(Boolean);
			lines.push(`- Stream ${stream.index}: ${parts.join(", ")}`);
		}

		const tags = Object.entries(info.tags).filter(
			([key]) =>
				!/^(major_brand|minor_version|compatible_brands|encoder|handler_name|creation_time)$/i.test(
					key,
				),
		);
		if (tags.length) {
			lines.push("Tags:");
			for (const [key, value] of tags) {
				lines.push(
					value.includes("\n")
						? `- ${key}:\n${value.replace(/^/gm, "  ")}`
						: `- ${key}: ${value}`,
				);
			}
		}

		if (info.chapters.length) {
			lines.push("Chapters:");
			for (const chapter of info.chapters) {
				lines.push(
					`- ${Text.time(chapter.start)}–${Text.time(chapter.end)}${chapter.title ? ` ${chapter.title}` : ""}`,
				);
			}
		}
		return lines.join("\n");
	},
} as const;
