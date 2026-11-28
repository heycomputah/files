import { Text } from "./text.ts";

describe("Text", () => {
	it("formats times", () => {
		expect(Text.time(3)).toBe("0:03");
		expect(Text.time(3.25, true)).toBe("0:03.3");
		expect(Text.time(125)).toBe("2:05");
		expect(Text.time(3723)).toBe("1:02:03");
	});

	it("labels a file's text with its name", () => {
		expect(
			Text.wrap({ name: 'a "b".docx', mediaType: "text/plain" }, " hi \n"),
		).toBe('<file name="a &quot;b&quot;.docx" type="text/plain">\nhi\n</file>');
	});

	it("turns WebVTT into a transcript", () => {
		const vtt = `WEBVTT

1
00:00:00.500 --> 00:00:02.000
<i>Hello</i> there.

00:00:02.000 --> 00:00:03.000
Hello there.

01:02:03.000 --> 01:02:04.000 align:start
General &amp; Kenobi!
`;
		expect(Text.captions(vtt)).toBe(
			"[0:00] Hello there.\n[1:02:03] General & Kenobi!",
		);
	});
});
