import { Commands } from "./commands.ts";
import type { MediaStream } from "./schema.ts";

const LOG = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'input.mp4':
  Metadata:
    major_brand     : isom
    title           : Test clip
    lyrics          : first line
                    : second line
  Duration: 00:01:05.50, start: 0.000000, bitrate: 825 kb/s
  Chapters:
    Chapter #0:0: start 0.000000, end 2.000000
      Metadata:
        title           : Intro
    Chapter #0:1: start 2.000000, end 65.500000
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 640x360 [SAR 1:1 DAR 16:9], 744 kb/s, 23.98 fps, 24 tbr, 12288 tbn (default)
    Metadata:
      handler_name    : VideoHandler
  Stream #0:1[0x2](eng): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 69 kb/s (default)
  Stream #0:2[0x3](fre): Subtitle: mov_text (tx3g / 0x67337874), 0 kb/s
    Metadata:
      title           : Français
  Stream #0:3: Video: mjpeg (Baseline), yuvj420p(pc, bt470bg/unknown/unknown), 600x600 [SAR 1:1 DAR 1:1], 90k tbr, 90k tbn (attached pic)
Stream mapping:
Output #0, ffmetadata, to 'x.txt':
  Stream #0:0: Audio: pcm_s16le, 1 Hz, mono
At least one output file must be specified`;

describe("Commands.parseInfo", () => {
	const info = Commands.parseInfo(LOG);

	it("reads the container, duration and bitrate", () => {
		expect(info?.container).toBe("mov,mp4,m4a,3gp,3g2,mj2");
		expect(info?.duration).toBe(65.5);
		expect(info?.bitrate).toBe(825_000);
	});

	it("reads tags, including values that run over lines", () => {
		expect(info?.tags.title).toBe("Test clip");
		expect(info?.tags.lyrics).toBe("first line\nsecond line");
	});

	it("reads chapters with their titles", () => {
		expect(info?.chapters).toEqual([
			{ start: 0, end: 2, title: "Intro" },
			{ start: 2, end: 65.5 },
		]);
	});

	it("reads the input's streams, not the output's", () => {
		expect(info?.streams.map((stream) => stream.type)).toEqual([
			"video",
			"audio",
			"subtitle",
			"video",
		]);
		expect(info?.streams[0]).toMatchObject({
			codec: "h264",
			width: 640,
			height: 360,
			fps: 23.98,
			default: true,
		});
		expect(info?.streams[0]?.language).toBeUndefined();
		expect(info?.streams[1]).toMatchObject({
			sampleRate: 44_100,
			channels: "stereo",
			language: "eng",
		});
		expect(info?.streams[2]).toMatchObject({
			codec: "mov_text",
			language: "fre",
			title: "Français",
		});
		expect(info?.streams[3]?.attachedPic).toBe(true);
	});

	it("is undefined where ffmpeg found no input", () => {
		expect(
			Commands.parseInfo("input.bin: Invalid data found when processing input"),
		).toBeUndefined();
	});
});

describe("Commands", () => {
	const video: MediaStream = {
		index: 0,
		type: "video",
		codec: "h264",
		description: "",
	};
	const audio: MediaStream = {
		index: 1,
		type: "audio",
		codec: "aac",
		description: "",
	};

	it("picks the picture over cover art", () => {
		const info = Commands.parseInfo(LOG);
		expect(info && Commands.picture(info)?.index).toBe(0);
	});

	it("spreads frames over a video, no closer than their spacing", () => {
		expect(Commands.frameTimes(80, 4)).toEqual([10, 30, 50, 70]);
		expect(Commands.frameTimes(3, 8, 1)).toEqual([0.5, 1.5, 2.5]);
		expect(Commands.frameTimes(undefined, 8)).toEqual([0]);
	});

	it("splits sound into stretches of at most a segment", () => {
		expect(Commands.segments(150, { count: 4, segment: 60 })).toEqual([
			{ start: 0, end: 50 },
			{ start: 50, end: 100 },
			{ start: 100, end: 150 },
		]);
		expect(Commands.segments(600, { count: 2, segment: 60 })).toHaveLength(2);
		expect(Commands.segments(undefined, { count: 4, segment: 60 })).toEqual([
			{ start: 0, end: undefined },
		]);
	});

	it("seeks a frame before decoding it, and scales it down", () => {
		const { args, outputs } = Commands.frame("input.mp4", video, 12.5, {
			maxDimension: 768,
			mediaType: "image/jpeg",
			output: "frame-0.jpg",
		});
		expect(args.slice(0, 4)).toEqual(["-ss", "12.500", "-i", "input.mp4"]);
		expect(args.join(" ")).toContain("min(iw,768)");
		expect(outputs).toEqual(["frame-0.jpg"]);
	});

	it("draws spectrogram panels at FFT-friendly heights, lined up", () => {
		const { args } = Commands.spectrogram("input.mp3", audio, {
			start: 60,
			end: 120,
			width: 1000,
			mediaType: "image/png",
			output: "s.png",
		});
		const graph = args[args.indexOf("-filter_complex") + 1] ?? "";
		const heights = [...graph.matchAll(/showspectrumpic=s=\d+x(\d+)/g)].map(
			(match) => Number(match[1]),
		);
		for (const height of heights) expect(height % 32).toBe(0);
		// libavfilter's legend margin: 137 px at 32 kHz, 115 px at 4 kHz.
		expect(graph).toContain("pad=iw+22:ih:22:0");
		expect(graph).toContain("pad=iw+274:ih+16:137:8");
		expect(args.slice(0, 4)).toEqual(["-ss", "60.000", "-t", "60.000"]);
	});

	it("turns only text subtitles into captions", () => {
		const subtitle = (codec: string): MediaStream => ({
			index: 2,
			type: "subtitle",
			codec,
			description: "",
		});
		expect(Commands.isTextSubtitle(subtitle("mov_text"))).toBe(true);
		expect(Commands.isTextSubtitle(subtitle("hdmv_pgs_subtitle"))).toBe(false);
	});

	it("drops the picture when converting video to audio", () => {
		const info = Commands.parseInfo(LOG);
		if (!info) throw new Error("no info");
		const { args, outputs } = Commands.transcode("input.mp4", info, {
			mediaType: "audio/mp3",
		});
		expect(args).toContain("-vn");
		expect(args.slice(args.indexOf("-map"), args.indexOf("-map") + 2)).toEqual([
			"-map",
			"0:1",
		]);
		expect(outputs).toEqual(["transcoded.mp3"]);
		expect(() =>
			Commands.transcode("input.mp4", info, { mediaType: "audio/x-unknown" }),
		).toThrow();
	});
});

describe("Commands.encodes", () => {
	it("reads `ffmpeg -encoders` into the types it can write", () => {
		const log = ` V..... = Video
 A..... = Audio
 ------
 VF.... png                  PNG (Portable Network Graphics) image
 VFS... mjpeg                MJPEG (Motion JPEG)
 V....D libx264              libx264 H.264
 A..... aac                  AAC (Advanced Audio Coding)
 A....D libmp3lame           libmp3lame MP3`;
		const encoders = Commands.parseEncoders(log);
		expect(encoders).toEqual(["png", "mjpeg", "libx264", "aac", "libmp3lame"]);
		const types = Commands.encodes(encoders);
		expect(types).toEqual(
			expect.arrayContaining([
				"image/png",
				"image/jpeg",
				"audio/mpeg",
				"audio/mp4",
				"video/mp4",
			]),
		);
		expect(types).not.toContain("image/webp");
		expect(types).not.toContain("video/webm");
	});
});
