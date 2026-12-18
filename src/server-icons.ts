/**
 * The two places a server's `icons` show besides `serverInfo`: `/favicon.ico` and the consent
 * page's logo. Each takes what it can show, and both then rank the same way.
 */

import type { Icon } from '@modelcontextprotocol/server'
import { decodeBase64Bytes } from './oauth/base64'
import { imageUrl } from './oauth/consent-page'

/** What a favicon may be. PNG ranks first, as the one every browser and scraper reads; the rest tie. */
const RASTER_TYPES = ['image/png', 'image/webp', 'image/jpeg']

/** `data:<type>[;param]*,<payload>`. RFC 2397 puts `;base64` last, but its position isn't relied on. */
const DATA_URL = /^data:([^;,]+)((?:;[^;,]*)*),/i

/**
 * Base64 that `atob` is certain to accept, padded or not, checked when picking so a malformed icon
 * is passed over for the next one rather than failing the first request that decodes it.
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
 * Better first: one not drawn for a dark background (a browser's tab strip and a page's default
 * scheme are usually light), then the largest by `sizes`. Used with a stable sort, so equals keep
 * the order the server listed them in.
 */
const preferred = (a: Icon, b: Icon) =>
	Number(b.theme !== 'dark') - Number(a.theme !== 'dark') ||
	largestEdge(b.sizes) - largestEdge(a.sizes)

/**
 * The consent page's logo when `approvalDialog` sets none: the preferred icon among those the
 * page can show, which are raster and SVG `data:` URLs and http(s) URLs.
 */
export const consentLogo = (icons: readonly Icon[] | undefined): string | undefined =>
	(icons ?? []).filter((icon) => imageUrl(icon.src)).sort(preferred)[0]?.src

/**
 * Answers `/favicon.ico` from a raster `data:` URL among `icons`: PNG first, then as `preferred`.
 * Returns undefined when there is none: no icons, only SVG, or only remote URLs, which are never
 * fetched. The bytes are decoded on the first request and kept for the isolate, so a consumer's
 * module load pays only for the pick.
 */
export const faviconResponder = (
	icons: readonly Icon[] | undefined,
): (() => Response) | undefined => {
	const candidates = (icons ?? []).flatMap((icon) => {
		const match = DATA_URL.exec(icon.src)
		if (!match) return []
		const mimeType = match[1].toLowerCase()
		const rank = RASTER_TYPES.indexOf(mimeType)
		const payload = icon.src.slice(match[0].length)
		const base64 = match[2].toLowerCase().split(';').includes('base64')
		if (rank === -1 || !base64 || !payload) return []
		return [{ icon, mimeType, payload, png: rank === 0 }]
	})
	// Validated in ranked order, so only the payloads up to the first good one are scanned.
	const chosen = candidates
		.sort((a, b) => Number(b.png) - Number(a.png) || preferred(a.icon, b.icon))
		.find((candidate) => BASE64.test(candidate.payload))
	if (!chosen) return undefined

	let bytes: Uint8Array | undefined
	return () => {
		bytes ??= decodeBase64Bytes(chosen.payload)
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
