/**
 * What a model is sent, measured the way providers bill it: text by its
 * length, images by their pixels, sound and video by their length, and
 * documents a provider reads natively by their pages. Bytes say nothing
 * about any of these — a 2 MB screenshot costs a model about as much as a
 * 200 KB one of the same size.
 *
 * `Converter.measure` gives these for a file without converting it where it
 * can; `Tokens.count` prices them for a model family.
 */

/** One part of what a file is sent as. */
export type Measure =
	| { type: "text"; chars: number }
	/** Pixels as sent: after any scaling down the converter does. */
	| { type: "image"; width: number; height: number }
	| { type: "audio"; seconds: number }
	| { type: "video"; seconds: number; width?: number; height?: number }
	/** A document the model reads as it is (a PDF), by its pages where known. */
	| { type: "document"; mediaType: string; bytes: number; pages?: number }
	/** Anything else passed on as it is. */
	| { type: "file"; mediaType: string; bytes: number };

/**
 * How a model family prices what it is sent. Numbers are each family's own
 * published rules, approximated where a rule depends on more than a
 * converter knows.
 */
export type TokenFamily = "anthropic" | "openai" | "gemini";

export interface TokenProfile {
	/** Default `anthropic`, the most expensive of the three per image. */
	family?: TokenFamily;
	/**
	 * The long edge the model scales an image to, at most, before pricing
	 * it. Default: the family's own.
	 */
	maxDimension?: number;
	/** The pixels the model scales an image to, at most (Anthropic). */
	maxPixels?: number;
	/** Default 4. */
	charsPerToken?: number;
}

type Size = { width: number; height: number };

/** `size` scaled down, keeping its shape, to fit both limits. */
const scaleToFit = (
	{ width, height }: Size,
	maxDimension = Number.POSITIVE_INFINITY,
	maxPixels = Number.POSITIVE_INFINITY,
): Size => {
	const scale = Math.min(
		1,
		maxDimension / Math.max(width, height),
		Math.sqrt(maxPixels / (width * height)),
	);
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
	};
};

const FAMILIES: Record<
	TokenFamily,
	{
		maxDimension: number;
		maxPixels?: number;
		image: (size: Size) => number;
		/** Per page of a document read natively. */
		page: number;
		/** Per second. */
		audio: number;
		video: number;
	}
> = {
	// About one token per 750 pixels, after scaling to fit; high-resolution
	// models take up to 2576px and 3.75 MP (~4.8k tokens), earlier ones
	// 1568px and ~1.15 MP (~1.6k).
	anthropic: {
		maxDimension: 1568,
		maxPixels: 1_150_000,
		// Capped at the largest a high-resolution model counts any image as.
		image: ({ width, height }) =>
			Math.min(4_784, Math.ceil((width * height) / 750)),
		// Each page is read as text and as an image.
		page: 2_000,
		audio: 32,
		video: 263,
	},
	// High detail: fit in 2048 square, the short side to 768, then 170 per
	// 512px tile and 85 besides.
	openai: {
		maxDimension: 2048,
		image: (size) => {
			const fitted = scaleToFit(size, 2048);
			const scale = Math.min(1, 768 / Math.min(fitted.width, fitted.height));
			const width = Math.round(fitted.width * scale);
			const height = Math.round(fitted.height * scale);
			const tiles = Math.ceil(width / 512) * Math.ceil(height / 512);
			return 85 + 170 * tiles;
		},
		page: 1_300,
		audio: 10,
		video: 263,
	},
	// 258 for an image within 384px on both sides, else 258 per 768px tile.
	gemini: {
		maxDimension: 3072,
		image: ({ width, height }) =>
			width <= 384 && height <= 384
				? 258
				: Math.ceil(width / 768) * Math.ceil(height / 768) * 258,
		page: 560,
		audio: 32,
		video: 263,
	},
};

const pricing = (profile: TokenProfile) => {
	const family = FAMILIES[profile.family ?? "anthropic"];
	return {
		...family,
		maxDimension: profile.maxDimension ?? family.maxDimension,
		maxPixels: profile.maxPixels ?? family.maxPixels,
		charsPerToken: profile.charsPerToken ?? 4,
	};
};

export const Tokens = {
	/**
	 * `profile` with its family's defaults filled in: the long edge and
	 * pixels an image is scaled to before it is priced, which is also as
	 * large as it is worth sending one.
	 */
	profile: (profile: TokenProfile = {}) => {
		const { maxDimension, maxPixels, charsPerToken } = pricing(profile);
		return {
			family: profile.family ?? "anthropic",
			maxDimension,
			...(maxPixels ? { maxPixels } : {}),
			charsPerToken,
		};
	},

	/** What `measure` costs a model of `profile`. */
	of: (measure: Measure, profile: TokenProfile = {}): number => {
		const price = pricing(profile);
		switch (measure.type) {
			case "text":
				return Math.ceil(measure.chars / price.charsPerToken);
			case "image":
				return price.image(
					scaleToFit(measure, price.maxDimension, price.maxPixels),
				);
			case "audio":
				return Math.ceil(measure.seconds * price.audio);
			case "video":
				return Math.ceil(measure.seconds * price.video);
			case "document":
				return (
					(measure.pages ?? Math.max(1, Math.ceil(measure.bytes / 100_000))) *
					price.page
				);
			case "file":
				return Math.ceil(measure.bytes / price.charsPerToken);
		}
	},

	/** What all of `measures` cost a model of `profile`. */
	count: (measures: readonly Measure[], profile: TokenProfile = {}): number =>
		measures.reduce((total, measure) => total + Tokens.of(measure, profile), 0),

	scaleToFit,
} as const;
