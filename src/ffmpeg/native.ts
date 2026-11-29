import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Commands } from "./commands.ts";
import { createFfmpeg, type FfmpegRunner, type RunResult } from "./ffmpeg.ts";
import type {
	Ffmpeg,
	FfmpegStatus,
	InstallOptions,
	InstallResult,
} from "./schema.ts";
import {
	fetchBytes,
	fetchCore,
	moduleUrl,
	verify,
	WASM_CORE,
	type WasmFfmpegOptions,
	type WasmLoader,
	type WorkerFactory,
	wasmFfmpeg,
} from "./wasm.ts";

/**
 * A static ffmpeg for each platform it is built for, as published by
 * ffmpeg-static (gzipped, one file), with the SHA-256 GitHub records for each.
 */
export const FFMPEG_RELEASE = {
	/** A release of ffmpeg-static, not of ffmpeg: its builds differ by platform. */
	tag: "b6.1.1",
	url: "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1",
	assets: {
		"darwin-arm64":
			"8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa",
		"darwin-x64":
			"929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106",
		"linux-arm":
			"64b115a12f0ab77c277e3c418aae8b40ef881e75e746a0e2d066a206b9bc5172",
		"linux-arm64":
			"754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0",
		"linux-ia32":
			"169b27c078a8ecedb814cac67afccf15a9868d63e9d74ef86088adefaa500d00",
		"linux-x64":
			"bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa",
		"win32-x64":
			"8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77",
	} as Record<string, string>,
} as const;

/** How to install ffmpeg by whichever package manager is present. */
const installers: { manager: string; args: string[]; sudo: boolean }[] = [
	{ manager: "brew", args: ["install", "ffmpeg"], sudo: false },
	{
		manager: "winget",
		args: [
			"install",
			"--id",
			"Gyan.FFmpeg",
			"-e",
			"--accept-source-agreements",
			"--accept-package-agreements",
		],
		sudo: false,
	},
	{ manager: "scoop", args: ["install", "ffmpeg"], sudo: false },
	{ manager: "port", args: ["install", "ffmpeg"], sudo: true },
	{ manager: "apt-get", args: ["install", "-y", "ffmpeg"], sudo: true },
	{ manager: "dnf", args: ["install", "-y", "ffmpeg"], sudo: true },
	{ manager: "pacman", args: ["-S", "--noconfirm", "ffmpeg"], sudo: true },
	{
		manager: "zypper",
		args: ["--non-interactive", "install", "ffmpeg"],
		sudo: true,
	},
	{ manager: "apk", args: ["add", "ffmpeg"], sudo: true },
];

interface Exec {
	code: number;
	stdout: string;
	stderr: string;
}

const exec = (
	program: string,
	args: string[],
	{
		signal,
		onOutput,
	}: { signal?: AbortSignal; onOutput?: (chunk: string) => void } = {},
) =>
	new Promise<Exec>((resolve) => {
		let stdout = "";
		let stderr = "";
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(program, args, {
				signal,
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch (error) {
			resolve({ code: -1, stdout, stderr: String(error) });
			return;
		}
		child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
			onOutput?.(chunk);
		});
		child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
			onOutput?.(chunk);
		});
		child.on("error", (error) =>
			resolve({ code: -1, stdout, stderr: stderr || String(error) }),
		);
		child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
	});

const isExecutable = (file: string) => {
	try {
		if (!statSync(file).isFile()) return false;
		if (process.platform !== "win32") accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
};

const EXE = process.platform === "win32" ? ".exe" : "";

/** Where computah keeps what it downloads. */
const dataHome = (home?: string) =>
	home ?? process.env.COMPUTAH_HOME ?? join(homedir(), ".computah");

/** Where `install()` puts an ffmpeg of computah's own. */
export const ffmpegHome = (home?: string) =>
	join(dataHome(home), "ffmpeg", FFMPEG_RELEASE.tag, `ffmpeg${EXE}`);

/** Places programs are installed that a GUI app's PATH tends to miss. */
const commonDirs = () =>
	process.platform === "win32"
		? [
				join(
					process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
					"Microsoft",
					"WinGet",
					"Links",
				),
				join(homedir(), "scoop", "shims"),
				"C:\\ProgramData\\chocolatey\\bin",
			]
		: [
				"/opt/homebrew/bin",
				"/usr/local/bin",
				"/usr/bin",
				"/bin",
				"/snap/bin",
				"/opt/local/bin",
				join(homedir(), ".local", "bin"),
			];

const which = (name: string, extra: string[] = []) => {
	const names = process.platform === "win32" ? [`${name}.exe`, name] : [name];
	const dirs = [
		...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
		...extra,
	];
	for (const dir of dirs) {
		for (const candidate of names) {
			const file = join(dir, candidate);
			if (isExecutable(file)) return file;
		}
	}
	return undefined;
};

/**
 * A program as the user's own terminal would find it: through a login
 * shell, which knows what their profile adds to PATH.
 */
const whichInShell = async (name: string) => {
	if (process.platform === "win32") return undefined;
	const shell = process.env.SHELL || "/bin/sh";
	const { stdout } = await exec(shell, ["-lc", `command -v ${name}`]);
	const found = stdout
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.startsWith("/"))
		.at(-1);
	return found && isExecutable(found) ? found : undefined;
};

export interface FfmpegInstall {
	path: string;
	/** `option`, `env`, `computah` or `system`. */
	source: string;
}

/**
 * ffmpeg, in the order it should be trusted: one passed in, `FFMPEG_PATH`,
 * one computah installed, then the system's (PATH, the usual places, and
 * the login shell's PATH).
 */
export const findFfmpeg = async ({
	path,
	home,
}: {
	path?: string;
	home?: string;
} = {}): Promise<FfmpegInstall | undefined> => {
	if (path) return { path, source: "option" };
	const env = process.env.FFMPEG_PATH;
	if (env && isExecutable(env)) return { path: env, source: "env" };
	const own = ffmpegHome(home);
	if (isExecutable(own)) return { path: own, source: "computah" };
	const system =
		which("ffmpeg", commonDirs()) ?? (await whichInShell("ffmpeg"));
	return system ? { path: system, source: "system" } : undefined;
};

/** Downloads computah's own static ffmpeg, checked against its hash. */
const download = async (
	home: string | undefined,
	{ signal, onProgress }: InstallOptions,
) => {
	const asset = `${process.platform}-${process.arch}`;
	const sha256 = FFMPEG_RELEASE.assets[asset];
	if (!sha256) return undefined;
	const url = `${FFMPEG_RELEASE.url}/ffmpeg-${asset}.gz`;
	const gzipped = await fetchBytes(url, { signal, onProgress });
	onProgress?.({ phase: "verify", message: `Checking ${url}` });
	const actual = createHash("sha256").update(gzipped).digest("hex");
	if (actual !== sha256) {
		throw new Error(`${url} does not match its published SHA-256.`);
	}
	onProgress?.({ phase: "extract", message: "Extracting ffmpeg" });
	const file = ffmpegHome(home);
	await mkdir(dirname(file), { recursive: true });
	const partial = `${file}.partial`;
	await writeFile(partial, gunzipSync(gzipped));
	await chmod(partial, 0o755);
	await rename(partial, file);
	return file;
};

/** Caps how much of ffmpeg's log is kept: enough to say what went wrong. */
const MAX_LOG = 1_000_000;

const nativeRunner = (path: () => Promise<string>): FfmpegRunner => ({
	open: async (files) => {
		const binary = await path();
		const dir = await mkdtemp(join(tmpdir(), "computah-ffmpeg-"));
		await Promise.all(
			Object.entries(files).map(([name, data]) =>
				writeFile(join(dir, name), data),
			),
		);
		return {
			run: (command, options) =>
				new Promise<RunResult>((resolve) => {
					const { signal, timeout } = options ?? {};
					let log = "";
					const child = spawn(
						binary,
						["-hide_banner", "-nostdin", "-y", ...command.args],
						{
							cwd: dir,
							stdio: ["ignore", "ignore", "pipe"],
							windowsHide: true,
							...(signal ? { signal } : {}),
							...(timeout ? { timeout, killSignal: "SIGKILL" } : {}),
						},
					);
					child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
						log = (log + chunk).slice(-MAX_LOG);
					});
					const finish = async (code: number) => {
						const outputs = await Promise.all(
							command.outputs.map(async (name) => {
								const data = await readFile(join(dir, name)).catch(
									() => undefined,
								);
								return [name, data] as const;
							}),
						);
						resolve({
							code,
							log,
							files: Object.fromEntries(
								outputs.flatMap(([name, data]) =>
									data?.length ? [[name, new Uint8Array(data)]] : [],
								),
							),
						});
					};
					child.on("error", (error) => {
						log ||= String(error);
						void finish(-1);
					});
					child.on("close", (code) => void finish(code ?? -1));
				}),
			close: () => rm(dir, { recursive: true, force: true }),
		};
	},
});

export interface NativeFfmpegOptions {
	/** The ffmpeg binary, where it is known. */
	path?: string;
	/** Where computah keeps what it downloads (default `~/.computah`). */
	home?: string;
	/** Milliseconds any one command may take. */
	timeout?: number;
}

/** The ffmpeg on this machine, found where it was installed, or installed. */
export const nativeFfmpeg = ({
	path: option,
	home,
	timeout,
}: NativeFfmpegOptions = {}): Ffmpeg => {
	let cached: Promise<FfmpegStatus> | undefined;

	const status = ({ refresh = false } = {}) => {
		if (refresh) cached = undefined;
		cached ??= (async (): Promise<FfmpegStatus> => {
			const installable =
				!!FFMPEG_RELEASE.assets[`${process.platform}-${process.arch}`] ||
				installers.some(({ manager }) => which(manager, commonDirs()));
			const found = await findFfmpeg({ path: option, home });
			if (!found) {
				return {
					available: false,
					kind: "native",
					installable,
					error: "ffmpeg was not found. Install it, then recheck.",
				};
			}
			const { code, stdout, stderr } = await exec(found.path, [
				"-hide_banner",
				"-version",
			]);
			const version = /ffmpeg version (\S+)/.exec(stdout)?.[1];
			// Builds differ in what they can write: Homebrew's has no libwebp.
			const encoders =
				code === 0
					? await exec(found.path, ["-hide_banner", "-encoders"])
					: undefined;
			const encodes =
				encoders?.code === 0
					? Commands.encodes(Commands.parseEncoders(encoders.stdout))
					: undefined;
			return {
				available: code === 0,
				kind: "native",
				path: found.path,
				source: found.source,
				installable,
				...(version ? { version } : {}),
				...(encodes ? { encodes } : {}),
				...(code === 0
					? {}
					: {
							error: `ffmpeg could not be run: ${stderr.trim() || `status ${code}`}`,
						}),
			};
		})();
		return cached;
	};

	const install = async ({
		signal,
		onProgress,
	}: InstallOptions = {}): Promise<InstallResult> => {
		if ((await status({ refresh: true })).available) {
			return { ok: true, installed: [] };
		}
		try {
			const file = await download(home, { signal, onProgress });
			if (file && (await status({ refresh: true })).available) {
				return {
					ok: true,
					installed: [`ffmpeg (ffmpeg-static ${FFMPEG_RELEASE.tag})`],
				};
			}
		} catch (error) {
			if (signal?.aborted) throw error;
			onProgress?.({
				phase: "download",
				message: `The static ffmpeg could not be installed: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
		for (const { manager, args, sudo } of installers) {
			const found = which(manager, commonDirs());
			if (!found) continue;
			const root = !sudo || process.getuid?.() === 0;
			// Never prompts for a password: with none cached, the command to
			// run is handed back instead.
			const [program, programArgs] = root
				? [found, args]
				: ["sudo", ["-n", found, ...args]];
			const command = `${sudo ? "sudo " : ""}${manager} ${args.join(" ")}`;
			onProgress?.({ phase: "install", message: `Running ${command}` });
			const result = await exec(program, programArgs, {
				signal,
				onOutput: (chunk) =>
					onProgress?.({ phase: "install", message: chunk.trimEnd() }),
			});
			const output = `${result.stdout}${result.stderr}`.trim().slice(-4_000);
			if (result.code === 0 && (await status({ refresh: true })).available) {
				return { ok: true, installed: ["ffmpeg"], command, output };
			}
			return {
				ok: false,
				installed: [],
				error:
					sudo && !root
						? "Installing ffmpeg needs administrator rights. Run the command yourself, then recheck."
						: `${manager} could not install ffmpeg.`,
				command,
				output,
			};
		}
		return {
			ok: false,
			installed: [],
			error:
				"No ffmpeg build or package manager was found for this system. Install ffmpeg yourself, then recheck.",
		};
	};

	return createFfmpeg({
		kind: "native",
		status,
		install,
		...(timeout ? { timeout } : {}),
		runner: nativeRunner(async () => {
			const current = await status();
			if (!current.available || !current.path) {
				throw new Error(current.error ?? "ffmpeg is not available.");
			}
			return current.path;
		}),
	});
};

/**
 * The WebAssembly core, downloaded once into computah's home and read from
 * there after, checked against its hashes each time it is read.
 */
export const cachedCore =
	(home?: string): WasmLoader =>
	async (options) => {
		const dir = join(dataHome(home), "ffmpeg", "wasm", WASM_CORE.version);
		const jsFile = join(dir, "ffmpeg-core.js");
		const wasmFile = join(dir, "ffmpeg-core.wasm");
		try {
			const [js, wasm] = await Promise.all([
				readFile(jsFile),
				readFile(wasmFile),
			]);
			await verify(js, WASM_CORE.js.sha256, jsFile);
			await verify(wasm, WASM_CORE.wasm.sha256, wasmFile);
			return { js: js.toString("utf8"), wasm: new Uint8Array(wasm) };
		} catch {}
		const core = await fetchCore(options);
		await mkdir(dir, { recursive: true });
		await writeFile(jsFile, core.js);
		await writeFile(wasmFile, core.wasm);
		return core;
	};

/** Node's workers, speaking the web's `self.postMessage` / `self.onmessage`. */
export const nodeWorker: WorkerFactory = (source, { onMessage, onError }) => {
	const prelude = `import { parentPort } from "node:worker_threads";
globalThis.self = { location: { href: "file:///ffmpeg-core.js" }, postMessage: (message, transfer) => parentPort.postMessage(message, transfer) };
Object.defineProperty(globalThis.self, "onmessage", { set: (listener) => parentPort.on("message", (data) => listener({ data })) });
`;
	let worker: import("node:worker_threads").Worker | undefined;
	const queued: [unknown, Transferable[] | undefined][] = [];
	// Every message is answered once. The worker keeps the process alive
	// only while an answer is awaited, so an idle one never holds it open.
	let awaiting = 0;
	const send = (message: unknown, transfer?: Transferable[]) => {
		if (!worker) return;
		if (awaiting++ === 0) worker.ref();
		worker.postMessage(message, transfer as never);
	};
	const ready = import("node:worker_threads").then(({ Worker }) => {
		worker = new Worker(new URL(moduleUrl(prelude + source)));
		worker.on("message", (data) => {
			if (--awaiting === 0) worker?.unref();
			onMessage(data);
		});
		worker.on("error", onError);
		worker.on("exit", (code) =>
			onError(new Error(`The ffmpeg worker exited (code ${code}).`)),
		);
		worker.unref();
		for (const [message, transfer] of queued.splice(0)) send(message, transfer);
	});
	ready.catch(onError);
	return {
		postMessage: (message, transfer) => {
			if (worker) send(message, transfer);
			else queued.push([message, transfer]);
		},
		terminate: () => {
			void ready.then(() => worker?.terminate());
		},
	};
};

/** WebAssembly ffmpeg for Node: its core kept on disk, run in a worker thread. */
export const nodeWasmFfmpeg = ({
	home,
	...options
}: WasmFfmpegOptions & { home?: string } = {}) =>
	wasmFfmpeg({ load: cachedCore(home), worker: nodeWorker, ...options });
