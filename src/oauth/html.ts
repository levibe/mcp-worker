/**
 * Escaping for the sign-in pages. Moved out of the vendored `workers-oauth-utils.ts` so the
 * consent page can share it; the approval dialog's link fields were what it was written for.
 */

/**
 * Sanitizes HTML content to prevent XSS attacks
 * @param unsafe - The unsafe string that might contain HTML
 * @returns A safe string with HTML special characters escaped
 */
export function sanitizeHtml(unsafe: string): string {
	return unsafe
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#039;')
}

/**
 * Sanitizes a URL destined for an `href` or `src` attribute, returning '' if it is not an
 * absolute http: or https: URL.
 *
 * Escaping alone is not enough here, which is the whole reason this exists. `sanitizeHtml`
 * stops a value breaking out of the attribute it sits in, but a dangerous scheme needs none
 * of the characters it escapes — `javascript:alert(document.cookie)` passes through it
 * completely untouched, and clicking the resulting link runs script on this worker's own
 * origin, which is also where the approval cookie lives.
 *
 * The check belongs at the render boundary rather than only at registration.
 * `@cloudflare/workers-oauth-provider` validates these fields when a client registers, but
 * `/register` is public and ran for a long time under 0.0.5, which checked only that they
 * were strings. Records written then sit in KV with no TTL and are read back by `getClient`
 * unvalidated, so anything already planted keeps working indefinitely. Validating on the way
 * out holds regardless of what any given library version accepted on the way in.
 *
 * The parsed `href` is returned rather than the original input, so what renders is the
 * canonical, percent-encoded form of what a browser would resolve. It still goes through
 * `sanitizeHtml`, because URL parsing leaves characters like `'` alone in a path and those
 * would otherwise break out of the attribute.
 */
export function sanitizeUrl(unsafe: string): string {
	let url: URL
	try {
		url = new URL(unsafe)
	} catch {
		return ''
	}

	if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''

	return sanitizeHtml(url.href)
}
