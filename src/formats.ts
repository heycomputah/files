import mime from "mime";

/** The top-level IANA media types. */
export type TopLevel =
	| "application"
	| "audio"
	| "font"
	| "image"
	| "model"
	| "text"
	| "video";

/** Extensions worth autocompleting: the formats models and this package know. */
export type Extension =
	| "aac"
	| "avi"
	| "csv"
	| "docx"
	| "flac"
	| "gif"
	| "heic"
	| "html"
	| "ipynb"
	| "jpeg"
	| "jpg"
	| "json"
	| "m4a"
	| "md"
	| "mkv"
	| "mov"
	| "mp3"
	| "mp4"
	| "ogg"
	| "opus"
	| "pdf"
	| "png"
	| "pptx"
	| "svg"
	| "tiff"
	| "txt"
	| "wav"
	| "webm"
	| "webp"
	| "xlsx"
	| "xml"
	| "zip";

/**
 * A format a model takes natively, in whichever way is easiest to say:
 * an extension (`pdf`, `.pdf`), a media type (`application/pdf`), or a
 * whole top-level type (`image/*`, `image/`, `image`). `*` takes anything.
 */
export type Format =
	| Extension
	| `.${Extension}`
	| TopLevel
	| `${TopLevel}/*`
	| `${TopLevel}/`
	| `${TopLevel}/${string}`
	| "*"
	| (string & {});

const TOP_LEVEL = new Set<string>([
	"application",
	"audio",
	"font",
	"image",
	"model",
	"text",
	"video",
]);

/** Names the same type goes by, mapped to the one `mime` gives. */
const ALIASES: Record<string, string> = {
	"audio/mp3": "audio/mpeg",
	"audio/mpeg3": "audio/mpeg",
	"audio/x-mp3": "audio/mpeg",
	"audio/x-mpeg": "audio/mpeg",
	"audio/x-wav": "audio/wav",
	"audio/wave": "audio/wav",
	"audio/vnd.wave": "audio/wav",
	"audio/x-flac": "audio/flac",
	"audio/m4a": "audio/mp4",
	"audio/x-m4a": "audio/mp4",
	"audio/x-aac": "audio/aac",
	"audio/opus": "audio/ogg",
	"image/jpg": "image/jpeg",
	"image/pjpeg": "image/jpeg",
	"image/x-png": "image/png",
	"text/x-markdown": "text/markdown",
	"video/x-matroska": "video/matroska",
	"application/x-pdf": "application/pdf",
};

/**
 * What ffmpeg can turn media into, by top-level type, in the order they are
 * preferred when a model takes more than one.
 */
const ENCODABLE = {
	image: ["image/png", "image/jpeg", "image/webp"],
	audio: [
		"audio/mpeg",
		"audio/wav",
		"audio/ogg",
		"audio/flac",
		"audio/mp4",
		"audio/aac",
		"audio/webm",
	],
	video: ["video/mp4", "video/webm"],
} as const;

export type MediaKind = keyof typeof ENCODABLE;

/** A media type with its parameters dropped, lowercased and unaliased. */
const canonical = (mediaType: string) => {
	const type = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
	return ALIASES[type] ?? type;
};

/**
 * A format as what it matches: `*`, a top-level type (`image`), or a full
 * media type. Undefined for an extension nothing is known about.
 */
const normalize = (format: string): string | undefined => {
	let value = format.trim().toLowerCase();
	if (value === "*" || value === "*/*") return "*";
	if (value.endsWith("/*")) value = value.slice(0, -2);
	else if (value.endsWith("/")) value = value.slice(0, -1);
	if (value.includes("/")) return canonical(value);
	if (TOP_LEVEL.has(value)) return value;
	const type = mime.getType(value.replace(/^\./, ""));
	return type ? canonical(type) : undefined;
};

export const Formats = {
	encodable: ENCODABLE,

	canonical,

	normalize,

	/** The top-level type of a media type: `image` for `image/png`. */
	kind: (mediaType: string) => canonical(mediaType).split("/")[0] ?? "",

	/** Whether a model that takes `formats` takes `mediaType` as it is. */
	supports: (formats: readonly Format[], mediaType: string) => {
		const type = canonical(mediaType);
		const top = type.split("/")[0];
		return formats.some((format) => {
			const match = normalize(format);
			return match === "*" || match === type || match === top;
		});
	},

	/**
	 * The first of `preferred` a model that takes `formats` takes, or
	 * undefined where it takes none of them.
	 */
	pick: <T extends string>(
		formats: readonly Format[],
		preferred: readonly T[],
	) => preferred.find((type) => Formats.supports(formats, type)),

	/**
	 * The media type of a kind to convert into for a model that takes
	 * `formats`: one ffmpeg can encode, in the order given, else in its own.
	 */
	target: <T extends string = (typeof ENCODABLE)[MediaKind][number]>(
		formats: readonly Format[],
		kind: MediaKind,
		preferred: readonly T[] = ENCODABLE[
			kind
		] as readonly string[] as readonly T[],
	) => Formats.pick(formats, preferred),

	/** The extension files of a media type usually have, without the dot. */
	extension: (mediaType: string) => {
		const type = canonical(mediaType);
		if (type === "audio/mpeg") return "mp3";
		if (type === "audio/mp4") return "m4a";
		if (type === "audio/ogg") return "ogg";
		if (type === "video/matroska") return "mkv";
		return mime.getExtension(type) ?? undefined;
	},

	/** The media type a file name implies, if its extension is known. */
	fromName: (name: string) => {
		const type = mime.getType(name);
		return type ? canonical(type) : undefined;
	},
} as const;
