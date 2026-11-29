import { Formats } from "../formats.ts";
import type { Ffmpeg, FfmpegStatus, MediaRequest } from "./schema.ts";
import { wasmFfmpeg } from "./wasm.ts";

/**
 * The ffmpegs tried when none is chosen. WebAssembly is always last; the
 * Node entry (`@computah/files/node`, which is also what Node, Bun and
 * Deno get from `@computah/files`) puts a native one before it.
 */
let defaults: () => Ffmpeg[] = () => [wasmFfmpeg()];

export const setDefaultFfmpeg = (make: () => Ffmpeg[]) => {
	defaults = make;
};

/** The types a request has ffmpeg write. */
const writes = (request: MediaRequest) =>
	[
		request.transcode?.mediaType,
		request.frames?.mediaType,
		request.spectrogram?.mediaType,
		request.audio?.mediaType,
	].flatMap((type) => (type ? [Formats.canonical(type)] : []));

/** Whether an ffmpeg can write every type in `types`. Unknown is yes. */
const covers = (status: FfmpegStatus, types: string[]) =>
	!status.encodes || types.every((type) => status.encodes?.includes(type));

interface Available {
	ffmpeg: Ffmpeg;
	status: FfmpegStatus;
}

/**
 * The first of several ffmpegs that is available, in the order given:
 * a native one, then one over IPC, then WebAssembly, say. A request for
 * something the first cannot write (WebP, from an ffmpeg built without
 * libwebp) goes to the next that can. Asked again on
 * `status({ refresh: true })`, so one installed meanwhile is picked up.
 */
export const autoFfmpeg = (candidates?: Ffmpeg[]): Ffmpeg => {
	let list: Ffmpeg[] | undefined = candidates;
	let chosen:
		| Promise<{ available: Available[]; status: FfmpegStatus }>
		| undefined;

	const all = () => {
		list ??= defaults();
		return list;
	};

	const choose = (refresh = false) => {
		if (refresh) chosen = undefined;
		chosen ??= (async () => {
			const statuses: FfmpegStatus[] = [];
			const available: Available[] = [];
			for (const ffmpeg of all()) {
				const status = await ffmpeg.status({ refresh });
				if (status.available) {
					available.push({ ffmpeg, status });
					// Those after the first are only wanted for what it cannot write.
					if (!status.encodes) break;
				} else if (!available.length) {
					statuses.push(status);
				}
			}
			const [first, ...rest] = available;
			if (first) {
				// What any of them writes is what this writes.
				const encodes = rest.some(({ status }) => !status.encodes)
					? undefined
					: [
							...new Set(
								available.flatMap(({ status }) => status.encodes ?? []),
							),
						];
				const { encodes: _, ...status } = first.status;
				return {
					available,
					status: { ...status, ...(encodes ? { encodes } : {}) },
				};
			}
			const [failed] = statuses;
			return {
				available,
				status: {
					available: false,
					kind: failed?.kind ?? "wasm",
					installable: statuses.some((status) => status.installable),
					error:
						statuses
							.map((status) => status.error)
							.filter(Boolean)
							.join(" ") || "No ffmpeg is available.",
				},
			};
		})();
		return chosen;
	};

	const installer = () => all().find((ffmpeg) => ffmpeg.install);

	return {
		get kind() {
			return all()[0]?.kind ?? "wasm";
		},
		status: async ({ refresh = false } = {}) => (await choose(refresh)).status,
		install: async (options) => {
			const ffmpeg = installer();
			if (!ffmpeg?.install) {
				return {
					ok: false,
					installed: [],
					error: "None of these ffmpegs can be installed.",
				};
			}
			const result = await ffmpeg.install(options);
			chosen = undefined;
			return result;
		},
		process: async (request, options) => {
			const { available, status } = await choose();
			const [first] = available;
			if (!first) throw new Error(status.error);
			const types = writes(request);
			const able =
				available.find((candidate) => covers(candidate.status, types)) ?? first;
			return able.ffmpeg.process(request, options);
		},
		close: async () => {
			await Promise.all((list ?? []).map((ffmpeg) => ffmpeg.close()));
		},
	};
};
