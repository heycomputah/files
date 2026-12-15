import { defineConfig } from "tsdown";

export default defineConfig([
	{
		entry: ["src/index.ts", "src/node.ts"],
		format: "esm",
		dts: true,
		treeshake: true,
		target: "es2024",
		fixedExtension: true,
		platform: "neutral",
		// Only the Node entry imports these; the neutral one never reaches them.
		deps: { neverBundle: [/^node:/] },
	},
	{
		entry: ["src/cli.ts"],
		format: "esm",
		dts: false,
		clean: false,
		target: "es2024",
		fixedExtension: true,
		platform: "node",
	},
]);
