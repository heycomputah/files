import { createFfmpeg, type FfmpegRunner, type RunResult } from "./ffmpeg.ts";
import type { Ffmpeg, InstallProgress } from "./schema.ts";

/**
 * ffmpeg built for WebAssembly (ffmpeg.wasm's single-threaded core, ffmpeg
 * 5.1): slower than a native ffmpeg and limited to what fits in its memory,
 * but it runs anywhere JavaScript does. The core is fetched when first
 * needed, pinned and checked against its published hashes, and run in a
 * worker where the runtime has one, so a long conversion never blocks.
 */

export const WASM_CORE = {
	version: "0.12.10",
	ffmpeg: "5.1.4",
	js: {
		url: "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.js",
		sha256: "67a48f11645f85439f3fde4f2119042c16b374b910206b7a7a24f342e28dcae3",
	},
	wasm: {
		url: "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.wasm",
		sha256: "9f57947a5bd530d8f00c5b3f2cb2a3492faa7e5d823315342d6a8656d0a6b7b7",
	},
} as const;

/** The core: its ES module's source and its WebAssembly binary. */
export interface WasmCore {
	js: string;
	wasm: Uint8Array;
}

export type WasmLoader = (options: {
	signal?: AbortSignal;
	onProgress?: (progress: InstallProgress) => void;
}) => Promise<WasmCore>;

const hex = (buffer: ArrayBuffer) =>
	Array.from(new Uint8Array(buffer), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");

/**
 * Checks bytes against a SHA-256, where the runtime can hash (a browser
 * only can in a secure context, which is where it fetches from a CDN).
 */
export const verify = async (
	data: Uint8Array,
	sha256: string,
	what: string,
) => {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle) return;
	const actual = hex(await subtle.digest("SHA-256", data as BufferSource));
	if (actual !== sha256) {
		throw new Error(`${what} does not match its published SHA-256.`);
	}
};

export const fetchBytes = async (
	url: string,
	{
		signal,
		onProgress,
	}: {
		signal?: AbortSignal;
		onProgress?: (progress: InstallProgress) => void;
	} = {},
) => {
	const response = await fetch(url, { signal });
	if (!response.ok || !response.body) {
		throw new Error(`Could not download ${url}: HTTP ${response.status}`);
	}
	const total = Number(response.headers.get("content-length")) || undefined;
	const chunks: Uint8Array[] = [];
	let received = 0;
	const reader = response.body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		received += value.byteLength;
		onProgress?.({
			phase: "download",
			message: `Downloading ${url}`,
			received,
			total,
		});
	}
	const data = new Uint8Array(received);
	let offset = 0;
	for (const chunk of chunks) {
		data.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return data;
};

/** The pinned core from its CDN, checked against its hashes. */
export const fetchCore: WasmLoader = async ({ signal, onProgress }) => {
	const [js, wasm] = await Promise.all([
		fetchBytes(WASM_CORE.js.url, { signal }),
		fetchBytes(WASM_CORE.wasm.url, { signal, onProgress }),
	]);
	await verify(js, WASM_CORE.js.sha256, WASM_CORE.js.url);
	await verify(wasm, WASM_CORE.wasm.sha256, WASM_CORE.wasm.url);
	return { js: new TextDecoder().decode(js), wasm };
};

/**
 * An ES module's source as a URL to import. Base64: Bun takes a
 * percent-encoded module that uses `import.meta` for an asset, not code.
 */
export const moduleUrl = (source: string) => {
	const bytes = new TextEncoder().encode(source);
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return `data:text/javascript;base64,${btoa(binary)}`;
};

type Reply =
	| { id: number; ok: true; value?: unknown }
	| { id: number; ok: false; error: string };

/** Imports a module by URL. */
type Importer = (
	url: string,
) => Promise<{ default: (options: object) => unknown }>;

/**
 * The core's side of the conversation. It runs in a worker, where it is
 * sent as source, so it references nothing outside itself. It is handed
 * its `import()` rather than calling it: a dev server (Vite's) rewrites
 * `import()` in source it serves to call a helper of its own, which a
 * worker made from this function's text would not have.
 */
function host(
	post: (reply: Reply, transfer?: Transferable[]) => void,
	load: Importer,
) {
	interface Core {
		FS: {
			mkdir: (path: string) => void;
			rmdir: (path: string) => void;
			chdir: (path: string) => void;
			readdir: (path: string) => string[];
			writeFile: (path: string, data: Uint8Array) => void;
			readFile: (path: string) => Uint8Array;
			unlink: (path: string) => void;
		};
		ret: number;
		exec: (...args: string[]) => number;
		reset: () => void;
		setTimeout: (timeout: number) => void;
		setLogger: (logger: (event: { message: string }) => void) => void;
	}
	let core: Core | undefined;
	const log: string[] = [];

	return async (message: {
		id: number;
		type: "load" | "open" | "run" | "close";
		url?: string;
		wasm?: ArrayBuffer;
		dir?: string;
		files?: Record<string, Uint8Array>;
		args?: string[];
		outputs?: string[];
		timeout?: number;
	}) => {
		const { id, type, dir = "/" } = message;
		try {
			if (type === "load") {
				// The core finds itself through `self.location`, which only a
				// worker or a page has. Elsewhere it gets one while it starts.
				const scope = globalThis as { self?: { location?: unknown } };
				const had = "self" in scope;
				const previous = scope.self;
				if (!previous?.location) {
					scope.self = { location: { href: "file:///ffmpeg-core.js" } };
				}
				try {
					const module = await load(message.url ?? "");
					core = (await module.default({ wasmBinary: message.wasm })) as Core;
				} finally {
					if (!previous?.location) {
						if (had) scope.self = previous;
						else delete scope.self;
					}
				}
				core.setLogger(({ message }) => log.push(message));
				post({ id, ok: true });
				return;
			}
			if (!core) throw new Error("ffmpeg is not loaded.");
			if (type === "open") {
				core.FS.mkdir(dir);
				for (const [name, data] of Object.entries(message.files ?? {})) {
					core.FS.writeFile(`${dir}/${name}`, data);
				}
				post({ id, ok: true });
				return;
			}
			if (type === "run") {
				log.length = 0;
				core.FS.chdir(dir);
				let code = -1;
				try {
					core.setTimeout(message.timeout ?? -1);
					core.exec(...(message.args ?? []));
					// Read before `reset()`, which clears it.
					code = core.ret;
				} finally {
					core.reset();
					core.FS.chdir("/");
				}
				const files: Record<string, Uint8Array> = {};
				for (const name of message.outputs ?? []) {
					try {
						files[name] = core.FS.readFile(`${dir}/${name}`);
						core.FS.unlink(`${dir}/${name}`);
					} catch {}
				}
				post(
					{
						id,
						ok: true,
						value: { code, log: log.join("\n"), files },
					},
					Object.values(files).map((file) => file.buffer as ArrayBuffer),
				);
				return;
			}
			if (type === "close") {
				for (const name of core.FS.readdir(dir)) {
					if (name !== "." && name !== "..") core.FS.unlink(`${dir}/${name}`);
				}
				core.FS.rmdir(dir);
				post({ id, ok: true });
			}
		} catch (error) {
			post({
				id,
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
}

/** A worker as this needs one: what both the web's and Node's can be made to be. */
export interface WorkerLike {
	postMessage: (message: unknown, transfer?: Transferable[]) => void;
	terminate: () => unknown;
}

/**
 * Starts a worker running `source`, an ES module that talks through
 * `self.postMessage` and `self.onmessage`.
 */
export type WorkerFactory = (
	source: string,
	handlers: {
		onMessage: (data: unknown) => void;
		onError: (error: Error) => void;
	},
) => WorkerLike;

/** The web's workers, made from source so no bundler has to find a file. */
export const webWorker: WorkerFactory | undefined =
	typeof Worker === "function" && typeof URL.createObjectURL === "function"
		? (source, { onMessage, onError }) => {
				const url = URL.createObjectURL(
					new Blob([source], { type: "text/javascript" }),
				);
				const worker = new Worker(url, { type: "module" });
				worker.onmessage = (event) => onMessage(event.data);
				worker.onerror = (event) => {
					event.preventDefault?.();
					onError(new Error(event.message || "The ffmpeg worker failed."));
				};
				return {
					postMessage: (message, transfer = []) =>
						worker.postMessage(message, transfer),
					terminate: () => {
						worker.terminate();
						URL.revokeObjectURL(url);
					},
				};
			}
		: undefined;

/**
 * The worker's source: the host, wired to the worker's messages. Its
 * `import()` is written here, in a string, where no bundler or dev server
 * rewrites it.
 */
const workerSource = () =>
	`const handle = (${host.toString()})((reply, transfer) => self.postMessage(reply, transfer ?? []), (url) => import(url));\nself.onmessage = (event) => handle(event.data);\n`;

/** This thread's `import()`, for a core run without a worker. */
const importHere: Importer = (url) =>
	import(/* @vite-ignore */ /* webpackIgnore: true */ url);

interface Client {
	readonly stopped: boolean;
	call: (
		message: Record<string, unknown> & { type: string },
		transfer?: Transferable[],
		signal?: AbortSignal,
	) => Promise<unknown>;
	terminate: () => void;
}

const connect = (worker: WorkerFactory | undefined): Client => {
	const pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();
	let next = 0;
	const settle = (reply: Reply) => {
		const waiting = pending.get(reply.id);
		if (!waiting) return;
		pending.delete(reply.id);
		if (reply.ok) waiting.resolve(reply.value);
		else waiting.reject(new Error(reply.error));
	};
	/** Set once the worker has stopped: nothing sent after would be answered. */
	let stopped: Error | undefined;
	const fail = (error: Error) => {
		stopped ??= error;
		for (const { reject } of pending.values()) reject(error);
		pending.clear();
	};

	let send: (message: unknown, transfer?: Transferable[]) => void;
	let terminate = () => {};
	if (worker) {
		const instance = worker(workerSource(), {
			onMessage: (data) => settle(data as Reply),
			onError: fail,
		});
		send = (message, transfer) => instance.postMessage(message, transfer);
		terminate = () => {
			instance.terminate();
			fail(new Error("The ffmpeg worker was stopped."));
		};
	} else {
		const handle = host(settle, importHere);
		send = (message) => void handle(message as Parameters<typeof handle>[0]);
		terminate = () => fail(new Error("ffmpeg was stopped."));
	}

	return {
		get stopped() {
			return !!stopped;
		},
		call: (message, transfer, signal) =>
			new Promise((resolve, reject) => {
				if (stopped) {
					reject(stopped);
					return;
				}
				const id = next++;
				pending.set(id, { resolve, reject });
				signal?.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
				send({ ...message, id }, transfer);
			}),
		terminate,
	};
};

/** One session at a time: the core has one working directory and one log. */
const createLock = () => {
	let tail = Promise.resolve();
	return async () => {
		let release = () => {};
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const previous = tail;
		tail = previous.then(() => released);
		await previous;
		return release;
	};
};

export interface WasmFfmpegOptions {
	/** Where the core comes from (default: the pinned CDN copy, checked). */
	load?: WasmLoader;
	/**
	 * How to start a worker (default: the web's, where there is one).
	 * `false` runs the core on this thread, which blocks it while ffmpeg runs.
	 */
	worker?: WorkerFactory | false;
	/** Milliseconds any one command may take. */
	timeout?: number;
}

/** An ffmpeg compiled to WebAssembly: the one that runs everywhere. */
export const wasmFfmpeg = ({
	load = fetchCore,
	worker = webWorker,
	timeout,
}: WasmFfmpegOptions = {}): Ffmpeg => {
	let client: Promise<Client> | undefined;
	let sessions = 0;
	const lock = createLock();

	const start = (signal?: AbortSignal) => {
		client ??= (async () => {
			const core = await load({ signal });
			const connection = connect(worker || undefined);
			const wasm = new Uint8Array(core.wasm).buffer;
			await connection.call(
				{
					type: "load",
					url: moduleUrl(core.js),
					wasm,
				},
				[wasm],
			);
			return connection;
		})();
		client.catch(() => {
			client = undefined;
		});
		return client;
	};

	/** A stopped or crashed core is started again for the next session. */
	const discard = async () => {
		const stale = client;
		client = undefined;
		(await stale?.catch(() => undefined))?.terminate();
	};

	const runner: FfmpegRunner = {
		open: async (files, options) => {
			const release = await lock();
			const dir = `/session-${++sessions}`;
			let connection: Client | undefined;

			/**
			 * The core with this session's files in place. A core that failed
			 * mid-run (out of memory, say) is spent, and a worker cannot be
			 * interrupted, only stopped: either way the next command gets a
			 * new core, with the files put back.
			 */
			const ready = async (signal?: AbortSignal) => {
				if (connection && !connection.stopped) return connection;
				connection = await start(signal);
				// Copied, not transferred: the caller's bytes stay theirs. Into
				// a new array: a Node Buffer's `slice()` is a view of its pool,
				// which cannot be transferred.
				const copies = Object.fromEntries(
					Object.entries(files).map(([name, data]) => [
						name,
						new Uint8Array(data),
					]),
				);
				await connection.call(
					{ type: "open", dir, files: copies },
					Object.values(copies).map((data) => data.buffer),
					signal,
				);
				return connection;
			};

			try {
				await ready(options?.signal);
			} catch (error) {
				release();
				throw error;
			}
			return {
				run: async (command, options) => {
					const { signal, timeout } = options ?? {};
					const current = await ready(signal);
					try {
						return (await current.call(
							{
								type: "run",
								dir,
								args: ["-hide_banner", ...command.args],
								outputs: command.outputs,
								timeout,
							},
							[],
							signal,
						)) as RunResult;
					} catch (error) {
						await discard();
						throw error;
					}
				},
				close: async () => {
					try {
						if (connection && !connection.stopped) {
							await connection.call({ type: "close", dir });
						}
					} finally {
						release();
					}
				},
			};
		},
		close: discard,
	};

	return createFfmpeg({
		kind: "wasm",
		runner,
		...(timeout ? { timeout } : {}),
		status: async () =>
			typeof WebAssembly === "object"
				? {
						available: true,
						kind: "wasm",
						version: `${WASM_CORE.ffmpeg} (ffmpeg.wasm ${WASM_CORE.version})`,
						source: load === fetchCore ? "cdn" : "option",
					}
				: {
						available: false,
						kind: "wasm",
						error: "This runtime has no WebAssembly.",
					},
	});
};
