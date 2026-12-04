import { createCache } from "./cache.ts";
import { pdfPages } from "./measure.ts";
import { Tokens } from "./tokens.ts";

describe("Tokens", () => {
	it("prices an image by its pixels, scaled to the family's limits", () => {
		// A Retina screenshot: scaled to 1568 on the long edge, then to ~1.15 MP.
		const screenshot = { type: "image", width: 3024, height: 1964 } as const;
		const legacy = Tokens.of(screenshot);
		expect(legacy).toBeGreaterThan(1_400);
		expect(legacy).toBeLessThanOrEqual(1_600);
		// High resolution: 2576 on the long edge, within 3.75 MP.
		const high = Tokens.of(screenshot, {
			maxDimension: 2576,
			maxPixels: 3_750_000,
		});
		expect(high).toBeGreaterThan(4_000);
		expect(high).toBeLessThanOrEqual(5_000);
		// Small images are not scaled up.
		expect(Tokens.of({ type: "image", width: 200, height: 200 })).toBe(54);
	});

	it("follows OpenAI's and Gemini's tiles", () => {
		const image = { type: "image", width: 2048, height: 4096 } as const;
		// 2048×4096 → 1024×2048 → 768×1536: 2×3 tiles.
		expect(Tokens.of(image, { family: "openai" })).toBe(85 + 170 * 6);
		expect(
			Tokens.of(
				{ type: "image", width: 300, height: 300 },
				{ family: "gemini" },
			),
		).toBe(258);
		expect(
			Tokens.of(
				{ type: "image", width: 1536, height: 800 },
				{ family: "gemini" },
			),
		).toBe(258 * 2 * 2);
	});

	it("prices sound and video by length, documents by page, text by length", () => {
		expect(
			Tokens.of({ type: "audio", seconds: 10 }, { family: "gemini" }),
		).toBe(320);
		expect(
			Tokens.of(
				{ type: "document", mediaType: "application/pdf", bytes: 1, pages: 3 },
				{ family: "anthropic" },
			),
		).toBe(6_000);
		expect(
			Tokens.count([{ type: "text", chars: 35 }], { charsPerToken: 3.5 }),
		).toBe(10);
	});
});

describe("pdfPages", () => {
	it("counts page objects, else the page tree's count", () => {
		const pdf = (text: string) => new TextEncoder().encode(text);
		expect(
			pdfPages(
				pdf("<< /Type /Pages /Count 2 >> << /Type /Page >> << /Type/Page >>"),
			),
		).toBe(2);
		expect(pdfPages(pdf("<< /Type /Pages /Kids [1 0 R] /Count 12 >>"))).toBe(
			12,
		);
		expect(pdfPages(pdf("nothing here"))).toBeUndefined();
	});
});

describe("createCache", () => {
	it("shares one make per key, and forgets the least recent past its bytes", async () => {
		const cache = createCache({ maxBytes: 10 });
		let made = 0;
		const make = (value: string) => async () => {
			made++;
			return value;
		};
		const size = (value: string) => value.length;
		const [a, again] = await Promise.all([
			cache.use("a", make("aaaa"), size),
			cache.use("a", make("aaaa"), size),
		]);
		expect(a).toBe(again);
		expect(made).toBe(1);
		await cache.use("b", make("bbbb"), size);
		await cache.use("a", make("aaaa"), size); // used: now the most recent
		await cache.use("c", make("cccc"), size); // past 10 bytes: `b` goes
		expect(cache.bytes).toBe(8);
		made = 0;
		await cache.use("a", make("aaaa"), size);
		expect(made).toBe(0);
		await cache.use("b", make("bbbb"), size);
		expect(made).toBe(1);
	});

	it("keeps nothing of a make that fails", async () => {
		const cache = createCache();
		await expect(
			cache.use(
				"x",
				async () => Promise.reject(new Error("no")),
				() => 1,
			),
		).rejects.toThrow("no");
		expect(
			await cache.use(
				"x",
				async () => "yes",
				() => 1,
			),
		).toBe("yes");
	});
});

describe("Tokens.profile", () => {
	it("fills in a family's limits", () => {
		expect(Tokens.profile()).toMatchObject({
			maxDimension: 1568,
			maxPixels: 1_150_000,
		});
		expect(Tokens.profile({ family: "openai" }).maxDimension).toBe(2048);
		expect(
			Tokens.profile({ family: "gemini", maxDimension: 1536 }).maxDimension,
		).toBe(1536);
	});
});
