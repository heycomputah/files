import type { FilePart } from "ai";
import { fileTypeFromBuffer } from "file-type";
import { Formats } from "./formats.ts";

export type Bytes = Uint8Array | ArrayBuffer | ArrayBufferView | Blob;

/** A file as bytes, with whatever is known about it. */
export interface FileInput {
	/** Bytes, or base64. */
	data: Bytes | string;
	name?: string;
	mediaType?: string;
}

/** Anything `convert` takes: bytes with a name, a `Blob` or `File`, or an AI SDK file part. */
export type Input = FileInput | Blob | FilePart;

export interface ContextFile {
	data: Uint8Array;
	name?: string;
	mediaType: string;
}

/** Types that say nothing about what is inside. */
const GENERIC = new Set([
	"",
	"application/octet-stream",
	"binary/octet-stream",
	"application/unknown",
	"application/binary",
]);

/** Containers whose signature is less specific than a name can be: a `.docx` is a zip. */
const CONTAINERS = new Set([
	"application/zip",
	"application/x-cfb",
	"application/xml",
	"text/xml",
	"application/x-tar",
	"application/gzip",
]);

/** Types whose content is text, which a signature cannot tell apart. */
const isTextual = (mediaType: string) => {
	const type = Formats.canonical(mediaType);
	return (
		type.startsWith("text/") ||
		/\+(xml|json)$/.test(type) ||
		/^application\/(json|xml|javascript|ecmascript|x-ipynb\+json|x-sh|x-httpd-php|x-yaml|yaml|toml|sql|graphql|ld\+json|x-tex|rtf)$/.test(
			type,
		)
	);
};

const fromBase64 = (value: string) => {
	value = value.replace(/^data:[^,]*,/, "");
	// Native where the runtime has it: decoding megabytes a character at a time is not free.
	const native = (
		Uint8Array as unknown as { fromBase64?: (value: string) => Uint8Array }
	).fromBase64;
	if (native) return native.call(Uint8Array, value);
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
};

const toBytes = async (data: Bytes | string): Promise<Uint8Array> => {
	if (typeof data === "string") return fromBase64(data);
	if (data instanceof Uint8Array) return data;
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	if (ArrayBuffer.isView(data)) {
		return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	}
	return new Uint8Array(await data.arrayBuffer());
};

export const Files = {
	isTextual,

	/** Whether bytes read as UTF-8 text: no NULs, no invalid sequences. */
	isText: (data: Uint8Array) => {
		const sample = data.subarray(0, 8_192);
		if (sample.includes(0)) return false;
		try {
			new TextDecoder("utf-8", { fatal: true }).decode(sample, {
				stream: true,
			});
			return true;
		} catch {
			return false;
		}
	},

	/**
	 * The media type of a file: its signature where it has one (unless a
	 * name or given type is more specific than a generic container), else
	 * the given type or the name's, and for text, plain text where neither
	 * says it is text (`.ts` is a video by name, but not by content).
	 */
	detect: async ({
		data,
		name,
		mediaType,
	}: Omit<ContextFile, "mediaType"> & {
		mediaType?: string;
	}) => {
		const given =
			mediaType && !GENERIC.has(Formats.canonical(mediaType))
				? Formats.canonical(mediaType)
				: undefined;
		const named = name ? Formats.fromName(name) : undefined;
		const sniffed = await fileTypeFromBuffer(data)
			.then((type) => (type ? Formats.canonical(type.mime) : undefined))
			.catch(() => undefined);
		if (sniffed && !CONTAINERS.has(sniffed)) return sniffed;
		const claimed = given ?? named;
		if (sniffed) {
			return claimed && claimed !== sniffed && !isTextual(claimed)
				? claimed
				: sniffed;
		}
		if (Files.isText(data)) {
			return (
				[given, named].find((type) => type && isTextual(type)) ?? "text/plain"
			);
		}
		return claimed ?? "application/octet-stream";
	},

	/** Bytes, a name and a media type, from whatever was given. */
	read: async (input: Input): Promise<ContextFile | undefined> => {
		if (input instanceof Blob) {
			const data = new Uint8Array(await input.arrayBuffer());
			const name = "name" in input ? String(input.name) : undefined;
			return {
				data,
				...(name ? { name } : {}),
				mediaType: await Files.detect({ data, name, mediaType: input.type }),
			};
		}
		if ("type" in input && input.type === "file") {
			const source = input.data;
			const bytes =
				typeof source === "string" ||
				source instanceof Uint8Array ||
				source instanceof ArrayBuffer
					? source
					: typeof source === "object" &&
							"type" in source &&
							source.type === "data"
						? source.data
						: undefined;
			// A URL, a provider's reference or inline text: nothing to convert here.
			if (bytes === undefined) return undefined;
			const data = await toBytes(bytes as Bytes | string);
			const name = input.filename;
			return {
				data,
				...(name ? { name } : {}),
				mediaType: await Files.detect({
					data,
					name,
					// `image` alone says no more than the bytes will.
					mediaType: input.mediaType.includes("/") ? input.mediaType : "",
				}),
			};
		}
		const { name, mediaType } = input as FileInput;
		const data = await toBytes((input as FileInput).data);
		return {
			data,
			...(name ? { name } : {}),
			mediaType: await Files.detect({ data, name, mediaType }),
		};
	},
} as const;
