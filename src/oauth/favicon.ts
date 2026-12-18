/**
 * An icon as MCP's `Implementation.icons` carries one, narrowed to what the favicon reads. Kept
 * structural so this subpath needs nothing from the MCP SDK; an SDK `Icon` fits it.
 */
export interface FaviconSource {
	src: string
	sizes?: string[]
	theme?: 'light' | 'dark'
}

/** What a favicon may be. PNG ranks first, as the one every browser and scraper reads; the rest tie. */
const RASTER_TYPES = ['image/png', 'image/webp', 'image/jpeg']

/** `data:<type>[;param]*,<payload>`. RFC 2397 puts `;base64` last, but its position isn't relied on. */
const DATA_URL = /^data:([^;,]+)((?:;[^;,]*)*),/i

/**
 * Base64 that `atob` is certain to accept, padded or not, checked here so a malformed icon is
 * passed over for the next one rather than failing the first request that decodes it.
 */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?)?$/

/** The largest edge any of `sizes` names; `any`, absent or unparseable counts as 0. */
const largestEdge = (sizes: string[] | undefined) =>
	Math.max(
		0,
		...(sizes ?? []).map((size) => {
			const match = /^(\d+)x(\d+)$/i.exec(size.trim())
			return match ? Math.max(Number(match[1]), Number(match[2])) : 0
		}),
	)

/**
 * Answers `/favicon.ico` from a raster `data:` URL among `icons`: PNG first, then one not drawn
 * for a dark background (a browser's tab strip is usually light), then the largest by `sizes`.
 * Returns undefined when there is none: no icons, only SVG, or only remote URLs, which are never
 * fetched. The bytes are decoded on the first request and kept for the isolate, so a consumer's
 * module load pays only for the pick.
 */
export const faviconResponder = (
	icons: readonly FaviconSource[] | undefined,
): (() => Response) | undefined => {
	const candidates = (icons ?? []).flatMap((icon) => {
		const match = DATA_URL.exec(icon.src)
		if (!match) return []
		const mimeType = match[1].toLowerCase()
		const rank = RASTER_TYPES.indexOf(mimeType)
		const payload = icon.src.slice(match[0].length)
		const base64 = match[2].toLowerCase().split(';').includes('base64')
		if (rank === -1 || !base64 || !payload || !BASE64.test(payload)) return []
		const light = icon.theme !== 'dark'
		return [{ mimeType, payload, png: rank === 0, light, edge: largestEdge(icon.sizes) }]
	})
	// Stable, so equal candidates keep the order the server listed them in.
	const [chosen] = candidates.sort(
		(a, b) => Number(b.png) - Number(a.png) || Number(b.light) - Number(a.light) || b.edge - a.edge,
	)
	if (!chosen) return undefined

	let bytes: Uint8Array | undefined
	return () => {
		bytes ??= Uint8Array.from(atob(chosen.payload), (char) => char.charCodeAt(0))
		// A week rather than immutable: the URL is fixed, so a new icon reaches a browser only once
		// its copy expires.
		return new Response(bytes, {
			headers: {
				'Cache-Control': 'public, max-age=604800',
				'Content-Type': chosen.mimeType,
				'X-Content-Type-Options': 'nosniff',
			},
		})
	}
}
