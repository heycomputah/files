import {
	type Ffmpeg,
	type InstallResult,
	zFfmpegStatus,
	zInstallResult,
	zMediaRequest,
	zMediaResult,
} from "./schema.ts";

/**
 * An ffmpeg in another process, reached through whatever carries messages
 * there: Electron's IPC, a worker, an HTTP endpoint. Only requests travel
 * (what to make, never ffmpeg arguments), and both ends check what they
 * receive.
 *
 * In Electron's main process:
 *
 * ```ts
 * const ffmpeg = serveFfmpeg(nativeFfmpeg());
 * ipcMain.handle("ffmpeg:status", () => ffmpeg.status());
 * ipcMain.handle("ffmpeg:process", (_, request) => ffmpeg.process(request));
 * ```
 *
 * And in its renderer, behind a preload that exposes those calls:
 *
 * ```ts
 * const ffmpeg = autoFfmpeg([remoteFfmpeg(window.desktop.ffmpeg), wasmFfmpeg()]);
 * ```
 */
export interface FfmpegTransport {
	status: () => Promise<unknown>;
	process: (request: unknown) => Promise<unknown>;
	install?: () => Promise<unknown>;
}

export const remoteFfmpeg = (transport: FfmpegTransport): Ffmpeg => {
	const install = transport.install;
	return {
		kind: "remote",
		status: async () => {
			try {
				return {
					...zFfmpegStatus.parse(await transport.status()),
					kind: "remote",
				};
			} catch (error) {
				return {
					available: false,
					kind: "remote",
					error: `The remote ffmpeg could not be reached: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
		},
		...(install
			? {
					install: async (): Promise<InstallResult> =>
						zInstallResult.parse(await install()),
				}
			: {}),
		process: async (request, options) => {
			options?.signal?.throwIfAborted();
			return zMediaResult.parse(await transport.process(request));
		},
		close: async () => {},
	};
};

/**
 * The other end of {@link remoteFfmpeg}: an ffmpeg's calls, taking what
 * arrives as untrusted and checking it before anything runs.
 */
export const serveFfmpeg = (ffmpeg: Ffmpeg) => ({
	status: () => ffmpeg.status(),
	process: async (request: unknown) =>
		ffmpeg.process(zMediaRequest.parse(request)),
	install: async (): Promise<InstallResult> =>
		ffmpeg.install
			? ffmpeg.install()
			: { ok: false, installed: [], error: "This ffmpeg cannot be installed." },
});
