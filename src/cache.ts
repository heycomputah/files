/**
 * What conversions are kept, so a file converted (or measured) once is not
 * converted again: keyed by a digest of the file's bytes, never by anything
 * a caller made up, and bounded by the bytes held rather than by a count —
 * thirty-two video conversions and thirty-two short texts are not the same.
 *
 * One cache may be shared by any number of converters: their keys say
 * which converter, with what options, made each value.
 */
export interface ConvertCache {
	/**
	 * The value under `key`, made by `make` where there is none. Calls for a
	 * key while it is being made share the one `make`; a `make` that fails
	 * keeps nothing, so the next call tries again.
	 */
	use: <T>(
		key: string,
		make: () => Promise<T>,
		size: (value: T) => number,
	) => Promise<T>;
	/** Forgets everything kept. */
	clear: () => void;
	/** Bytes held, as `size` counted them. */
	readonly bytes: number;
}

/** 64 MiB: a chat's worth of screenshots, clips and documents. */
const MAX_BYTES = 64 * 1024 * 1024;

export const createCache = ({
	maxBytes = MAX_BYTES,
}: {
	maxBytes?: number;
} = {}): ConvertCache => {
	// Insertion order is recency: an entry used is moved to the end.
	const entries = new Map<string, { value: Promise<unknown>; size: number }>();
	let bytes = 0;

	const evict = () => {
		for (const [key, entry] of entries) {
			if (bytes <= maxBytes) break;
			// One still being made counts nothing yet, and is kept.
			if (!entry.size) continue;
			entries.delete(key);
			bytes -= entry.size;
		}
	};

	return {
		get bytes() {
			return bytes;
		},
		clear: () => {
			entries.clear();
			bytes = 0;
		},
		use: <T>(
			key: string,
			make: () => Promise<T>,
			size: (value: T) => number,
		) => {
			const existing = entries.get(key);
			if (existing) {
				entries.delete(key);
				entries.set(key, existing);
				return existing.value as Promise<T>;
			}
			const entry = { value: make() as Promise<unknown>, size: 0 };
			entries.set(key, entry);
			entry.value.then(
				(value) => {
					// Cleared, or replaced, while it was being made.
					if (entries.get(key) !== entry) return;
					// Never zero, so it can be told apart from one still being made.
					entry.size = Math.max(1, size(value as T));
					bytes += entry.size;
					evict();
				},
				() => {
					if (entries.get(key) === entry) entries.delete(key);
				},
			);
			return entry.value as Promise<T>;
		},
	};
};

/** A digest of `data`, hex SHA-256: what a file's conversions are kept under. */
export const digest = async (data: Uint8Array): Promise<string> => {
	const hash = await crypto.subtle.digest(
		"SHA-256",
		// `subtle` takes a view whose buffer is not shared.
		(data.buffer instanceof ArrayBuffer
			? data
			: new Uint8Array(data)) as Uint8Array<ArrayBuffer>,
	);
	return Array.from(new Uint8Array(hash), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
};
