import type { Ffmpeg, FfmpegStatus } from "./schema.ts";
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

/**
 * The first of several ffmpegs that is available, in the order given:
 * a native one, then one over IPC, then WebAssembly, say. Asked again on
 * `status({ refresh: true })`, so one installed meanwhile is picked up.
 */
export const autoFfmpeg = (candidates?: Ffmpeg[]): Ffmpeg => {
	let list: Ffmpeg[] | undefined = candidates;
	let chosen: Promise<{ ffmpeg?: Ffmpeg; status: FfmpegStatus }> | undefined;

	const all = () => {
		list ??= defaults();
		return list;
	};

	const choose = (refresh = false) => {
		if (refresh) chosen = undefined;
		chosen ??= (async () => {
			const statuses: FfmpegStatus[] = [];
			for (const ffmpeg of all()) {
				const status = await ffmpeg.status({ refresh });
				if (status.available) return { ffmpeg, status };
				statuses.push(status);
			}
			const [first] = statuses;
			return {
				status: {
					available: false,
					kind: first?.kind ?? "wasm",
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
			const { ffmpeg, status } = await choose();
			if (!ffmpeg) throw new Error(status.error);
			return ffmpeg.process(request, options);
		},
		close: async () => {
			await Promise.all((list ?? []).map((ffmpeg) => ffmpeg.close()));
		},
	};
};
