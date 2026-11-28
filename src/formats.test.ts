import { Formats } from "./formats.ts";

describe("Formats.supports", () => {
	it("takes extensions, media types and wildcards alike", () => {
		for (const format of ["pdf", ".pdf", "PDF", "application/pdf"]) {
			expect(Formats.supports([format], "application/pdf")).toBe(true);
		}
		for (const format of ["image/*", "image/", "image", "*"]) {
			expect(Formats.supports([format], "image/png")).toBe(true);
		}
		expect(Formats.supports(["pdf"], "image/png")).toBe(false);
		expect(Formats.supports(["image/png"], "image/jpeg")).toBe(false);
	});

	it("treats a type's other names as the same type", () => {
		expect(Formats.supports(["audio/mp3"], "audio/mpeg")).toBe(true);
		expect(Formats.supports(["mp3"], "audio/mp3")).toBe(true);
		expect(Formats.supports(["wav"], "audio/x-wav")).toBe(true);
		expect(Formats.supports(["image/jpg"], "image/jpeg; charset=binary")).toBe(
			true,
		);
	});

	it("ignores extensions nothing is known about", () => {
		expect(Formats.supports(["not-a-format"], "application/pdf")).toBe(false);
	});
});

describe("Formats.target", () => {
	it("picks what ffmpeg can encode and the model takes", () => {
		expect(Formats.target(["image/*"], "image")).toBe("image/png");
		expect(Formats.target(["jpg"], "image")).toBe("image/jpeg");
		expect(Formats.target(["audio/wav", "audio/mp3"], "audio")).toBe(
			"audio/mpeg",
		);
		expect(Formats.target(["pdf"], "audio")).toBeUndefined();
	});

	it("follows a preference where one is given", () => {
		expect(
			Formats.target(["image/*"], "image", ["image/jpeg", "image/png"]),
		).toBe("image/jpeg");
	});
});

describe("Formats.extension", () => {
	it("names files the way people do", () => {
		expect(Formats.extension("audio/mpeg")).toBe("mp3");
		expect(Formats.extension("audio/mp4")).toBe("m4a");
		expect(Formats.extension("image/jpeg")).toBe("jpg");
		expect(Formats.extension("video/mp4")).toBe("mp4");
	});
});
