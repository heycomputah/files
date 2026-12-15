import { execFile } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const CLI = join(import.meta.dirname, "cli.ts");

async function run(...args: string[]) {
	try {
		const { stdout, stderr } = await exec(process.execPath, [CLI, ...args]);
		return { code: 0, stdout, stderr };
	} catch (error) {
		const { code, stdout, stderr } = error as {
			code: number;
			stdout: string;
			stderr: string;
		};
		return { code, stdout, stderr };
	}
}

/** A 2×1 PNG. */
const PNG = Uint8Array.from(
	atob(
		"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP4z8DwHwQZYAwAR8oH+ezKnzAAAAAASUVORK5CYII=",
	),
	(c) => c.charCodeAt(0),
);

describe("cli", () => {
	let directory: string;

	beforeAll(async () => {
		directory = await mkdtemp(join(tmpdir(), "computah-files-cli-"));
	});

	afterAll(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	it("shows help without arguments", async () => {
		const { code, stdout } = await run();
		expect(code).toBe(0);
		expect(stdout).toContain("Usage: computah-files");
		expect(stdout).toContain("--format FORMAT");
	});

	it("prints the version", async () => {
		const { version } = (
			await import("../package.json", { with: { type: "json" } })
		).default;
		expect((await run("--version")).stdout.trim()).toBe(version);
	});

	it("writes a document's Markdown, an index and a manifest", async () => {
		const file = join(directory, "page.html");
		const out = join(directory, "page");
		await writeFile(file, "<html><body><h1>CLI</h1></body></html>");

		const { code, stdout } = await run(file, "-o", out, "--no-ffmpeg");

		expect(code).toBe(0);
		expect(stdout).toContain("page.html (text/html) → 1 part");
		expect((await readdir(out)).sort()).toEqual([
			"1.md",
			"index.md",
			"parts.json",
		]);
		const text = await readFile(join(out, "1.md"), "utf8");
		expect(text).toBe(
			'<file name="page.html" type="text/html">\n# CLI\n</file>',
		);
		expect(await readFile(join(out, "index.md"), "utf8")).toBe(`${text}\n`);
		const manifest = JSON.parse(
			await readFile(join(out, "parts.json"), "utf8"),
		);
		expect(manifest.parts).toEqual([
			{
				file: "1.md",
				type: "text",
				mediaType: "text/markdown",
				bytes: text.length,
				tokens: Math.ceil(text.length / 4),
			},
		]);
		expect(manifest.tokens.total).toBe(Math.ceil(text.length / 4));
	});

	it("passes on a file the model takes, linked from the index", async () => {
		const file = join(directory, "dot.png");
		const out = join(directory, "dot");
		await writeFile(file, PNG);

		const { code, stdout } = await run(
			file,
			"-o",
			out,
			"--format",
			"image/*",
			"--json",
		);

		expect(code).toBe(0);
		const manifest = JSON.parse(stdout);
		expect(manifest.passedThrough).toBe(true);
		expect(manifest.parts).toMatchObject([
			{ file: "1-dot.png", type: "file", mediaType: "image/png" },
		]);
		expect(new Uint8Array(await readFile(join(out, "1-dot.png")))).toEqual(PNG);
		expect(await readFile(join(out, "index.md"), "utf8")).toBe(
			"![dot.png](1-dot.png)\n",
		);
	});

	it("replaces what an earlier run wrote", async () => {
		const file = join(directory, "notes.txt");
		const out = join(directory, "notes");
		await writeFile(file, "first");
		await run(file, "-o", out, "--no-ffmpeg");
		await writeFile(join(out, "stale.md"), "");
		await writeFile(file, "second");

		const { code } = await run(file, "-o", out, "--no-ffmpeg");

		expect(code).toBe(0);
		expect(await readdir(out)).not.toContain("stale.md");
		expect(await readFile(join(out, "1.md"), "utf8")).toContain("second");
	});

	it("leaves a directory it did not write alone", async () => {
		const file = join(directory, "other.txt");
		const out = join(directory, "mine");
		await writeFile(file, "text");
		await mkdir(out);
		await writeFile(join(out, "keep"), "");

		const { code, stderr } = await run(file, "-o", out, "--no-ffmpeg");

		expect(code).toBe(1);
		expect(stderr).toContain("not one this wrote before");
		expect(await readdir(out)).toEqual(["keep"]);
	});
});
