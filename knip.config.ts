import type { KnipConfig } from "knip";

export default {
	tags: ["-lintignore"],
	// Types `ai`'s declarations need, checked here with `skipLibCheck` off.
	ignoreDependencies: ["@types/json-schema"],
	// The integration tests run a native ffmpeg where one is installed.
	ignoreBinaries: ["ffmpeg"],
} satisfies KnipConfig;
