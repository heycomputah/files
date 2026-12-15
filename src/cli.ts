#!/usr/bin/env node
/**
 * Runs a file through the converter and writes what a model would be sent
 * to a directory, to look at: each part as its own file, `index.md` with
 * them in order (text inline, files linked), and `parts.json` with what
 * each part is and what it costs.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
	argument,
	choice,
	commandLine,
	flag,
	type InferValue,
	integer,
	message,
	multiple,
	object,
	option,
	optional,
	string,
	withDefault,
} from "@optique/core";
import { url } from "@optique/core/message";
import { defineProgram } from "@optique/core/program";
import { path, runSync } from "@optique/run";
import packageJson from "../package.json" with { type: "json" };
import {
	type ContextPart,
	createConverter,
	type MediaOptions,
} from "./convert.ts";
import { Files } from "./file.ts";
import { Formats } from "./formats.ts";
import { Tokens } from "./tokens.ts";
// Makes the ffmpeg on this machine the default, ahead of WebAssembly.
import "./node.ts";

const DEFAULT_FORMATS = ["pdf", "image/*"];
const FAMILIES = ["anthropic", "openai", "gemini"] as const;
/** What a run leaves in its directory, by which it knows one it may replace. */
const MANIFEST = "parts.json";

const parser = object({
	file: argument(path({ mustExist: true, type: "file", metavar: "FILE" }), {
		description: message`File to convert.`,
	}),
	formats: multiple(
		option("-f", "--format", string({ metavar: "FORMAT" }), {
			description: message`A format the model takes as it is: an extension (${"pdf"}), a media type (${"audio/mpeg"}) or a kind (${"image/*"}); repeat for more. ${"*"} takes anything, ${"none"} nothing. Default: ${DEFAULT_FORMATS.join(", ")}.`,
		}),
	),
	out: optional(
		option(
			"-o",
			"--out",
			path({ type: "directory", allowCreate: true, metavar: "DIR" }),
			{
				description: message`Directory to write the parts to. Default: FILE's name with ${".parts"}, here. One a previous run wrote is replaced.`,
			},
		),
	),
	noFfmpeg: withDefault(
		flag("--no-ffmpeg", {
			description: message`Leave media unconverted.`,
		}),
		false,
	),
	noTranscode: withDefault(
		flag("--no-transcode", {
			description: message`Describe media the model takes the kind of, rather than re-encode it.`,
		}),
		false,
	),
	maxDimension: optional(
		option("--max-dimension", integer({ min: 1, metavar: "PX" }), {
			description: message`Scale images, and video converted for the model, down to this long edge.`,
		}),
	),
	frames: optional(
		option("--frames", integer({ min: 0, metavar: "N" }), {
			description: message`Stills to take of a video; 0 for none. Default 8.`,
		}),
	),
	frameSize: optional(
		option("--frame-size", integer({ min: 1, metavar: "PX" }), {
			description: message`Long edge of each still. Default 768.`,
		}),
	),
	spectrograms: optional(
		option("--spectrograms", integer({ min: 0, metavar: "N" }), {
			description: message`Spectrograms to draw of the sound; 0 for none. Default 4.`,
		}),
	),
	noCaptions: withDefault(
		flag("--no-captions", {
			description: message`Leave out subtitle tracks.`,
		}),
		false,
	),
	family: withDefault(
		option("-t", "--tokens", choice(FAMILIES, { metavar: "FAMILY" }), {
			description: message`Model family to estimate tokens for.`,
		}),
		"anthropic",
	),
	json: withDefault(
		flag("--json", {
			description: message`Print the manifest as JSON instead of a summary.`,
		}),
		false,
	),
});

export const program = defineProgram({
	parser,
	metadata: {
		name: "computah-files",
		version: packageJson.version,
		brief: message`Convert a file to what a model reads`,
		description: message`Runs a file through the same conversion an app does for a model that takes the given formats, and writes the parts it becomes to a directory: documents as Markdown, media as frames, spectrograms, captions or a re-encoded copy. ${"index.md"} shows them in order; ${MANIFEST} lists each with what it costs in tokens.`,
		examples: message`Convert a document for a model that reads PDFs and images:

  ${commandLine("computah-files report.docx")}

See what a model that only reads text and images gets of a video:

  ${commandLine("computah-files --format image/* --frames 4 clip.mov")}

Write to a chosen directory, with OpenAI's token estimates:

  ${commandLine("computah-files -o out --tokens openai talk.mp3")}`,
		author: message`${packageJson.author}`,
		bugs: message`Report bugs at ${url(packageJson.repository.url.replace(/^git\+/, "").replace(/\.git$/, "/issues"))}.`,
	},
});

type Options = InferValue<typeof parser>;

/** A name safe to write anywhere: no separators, nothing hidden. */
const safe = (name: string) =>
	name.replace(/[/\\:*?"<>|\0]/g, "_").replace(/^\.+/, "_");

/** Replaces `dir` with an empty one, unless it holds something else. */
const prepare = async (dir: string) => {
	const entries = await readdir(dir).catch(() => undefined);
	if (entries?.length) {
		if (!entries.includes(MANIFEST)) {
			throw new Error(
				`${dir} is not empty, and not one this wrote before; choose another with --out.`,
			);
		}
		await rm(dir, { recursive: true, force: true });
	}
	await mkdir(dir, { recursive: true });
};

interface Written {
	file: string;
	type: ContextPart["type"];
	mediaType: string;
	bytes: number;
	tokens?: number;
}

const media = (options: Options): MediaOptions => ({
	transcode: options.noTranscode
		? false
		: options.maxDimension
			? { maxDimension: options.maxDimension }
			: true,
	...(options.frames === 0
		? { frames: false }
		: options.frames || options.frameSize
			? {
					frames: {
						...(options.frames ? { count: options.frames } : {}),
						...(options.frameSize ? { maxDimension: options.frameSize } : {}),
					},
				}
			: {}),
	...(options.spectrograms === 0
		? { spectrogram: false }
		: options.spectrograms
			? { spectrogram: { count: options.spectrograms } }
			: {}),
	captions: !options.noCaptions,
});

const run = async (options: Options) => {
	const formats = options.formats.length ? options.formats : DEFAULT_FORMATS;
	const name = basename(options.file);
	const out = resolve(options.out ?? `${name}.parts`);
	const converter = createConverter({
		formats,
		media: media(options),
		...(options.noFfmpeg ? { ffmpeg: false as const } : {}),
	});

	try {
		const input = { data: await readFile(options.file), name };
		const detected = await Files.read(input);
		const parts = await converter.convert(input);
		// Kept from `convert`: this measures what it made, not converting again.
		const measures = await converter.measure(input);
		const profile = { family: options.family };

		await prepare(out);
		const width = String(parts.length).length;
		const written: Written[] = [];
		const index: string[] = [];
		for (const [i, part] of parts.entries()) {
			const number = String(i + 1).padStart(width, "0");
			if (part.type === "text") {
				const file = `${number}.md`;
				await writeFile(join(out, file), part.text);
				index.push(part.text);
				written.push({
					file,
					type: "text",
					mediaType: "text/markdown",
					bytes: Buffer.byteLength(part.text),
				});
				continue;
			}
			const data = await Files.read(part);
			if (!data) {
				// A URL or a provider's reference: nothing here to write.
				index.push(`<!-- part ${i + 1}: a file by reference -->`);
				continue;
			}
			const file = `${number}-${safe(
				data.name ?? `part.${Formats.extension(data.mediaType) ?? "bin"}`,
			)}`;
			await writeFile(join(out, file), data.data);
			const link = encodeURI(file);
			index.push(
				Formats.kind(data.mediaType) === "image"
					? `![${data.name ?? file}](${link})`
					: `[${data.name ?? file}](${link}) (${data.mediaType})`,
			);
			written.push({
				file,
				type: "file",
				mediaType: data.mediaType,
				bytes: data.data.byteLength,
			});
		}
		// One measure per part with bytes, in order.
		if (measures.length === written.length) {
			for (const [i, measure] of measures.entries()) {
				const entry = written[i];
				if (entry) entry.tokens = Tokens.of(measure, profile);
			}
		}

		await writeFile(join(out, "index.md"), `${index.join("\n\n")}\n`);
		const manifest = {
			input: {
				file: resolve(options.file),
				mediaType: detected?.mediaType,
				bytes: detected?.data.byteLength,
			},
			formats,
			passedThrough:
				detected !== undefined && Formats.supports(formats, detected.mediaType),
			tokens: {
				...Tokens.profile(profile),
				total: Tokens.count(measures, profile),
			},
			parts: written,
			measures,
		};
		await writeFile(
			join(out, MANIFEST),
			`${JSON.stringify(manifest, null, 2)}\n`,
		);

		if (options.json) {
			console.log(JSON.stringify({ out, ...manifest }, null, 2));
			return;
		}
		console.log(
			`${name} (${manifest.input.mediaType}) → ${written.length} part${written.length === 1 ? "" : "s"}${manifest.passedThrough ? ", as it is" : ""}`,
		);
		const column = Math.max(...written.map((part) => part.file.length), 0);
		for (const part of written) {
			const tokens =
				part.tokens === undefined
					? ""
					: `  ~${part.tokens.toLocaleString("en")} tokens`;
			console.log(
				`  ${part.file.padEnd(column)}  ${part.mediaType.padEnd(16)}  ${part.bytes.toLocaleString("en")} bytes${tokens}`,
			);
		}
		console.log(
			`~${manifest.tokens.total.toLocaleString("en")} tokens (${options.family})`,
		);
		console.log(`Wrote ${join(out, "index.md")}`);
	} finally {
		await converter.close();
	}
};

if (import.meta.main) {
	const argv = process.argv.slice(2);
	const parsed = runSync(program, {
		args: argv.length ? argv : ["--help"],
		aboveError: "none",
		help: "both",
		version: { value: packageJson.version, option: true },
		completion: "both",
	});

	try {
		await run(parsed);
	} catch (error) {
		console.error(`Error: ${(error as Error).message}`);
		process.exitCode = 1;
	}
}
