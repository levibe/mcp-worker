import { isRecord } from './narrow'

/**
 * The per-flow record a sign-in carries between `/authorize` and its last step: the nonce that
 * binds the flow to this browser, the authorization request the flow will complete, and
 * whatever the adapter keeps for itself between steps.
 *
 * It lives in a cookie rather than KV, and that is a cost decision as much as a security one.
 * `/authorize` is reachable by anyone who has registered a client, which is anyone at all, so a
 * KV record would be a write per anonymous visit with nothing to sweep it but a TTL. The cookie
 * costs nothing until a flow actually finishes, and dies with the browser that abandoned it.
 */
export interface FlowRecord {
	nonce: string
	/** The authorization request, as `/authorize` accepted it. Narrowed again at `finish`. */
	request: Record<string, unknown>
	/** The adapter's own state between steps. JSON only: it round-trips through a cookie. */
	data: Record<string, unknown>
	/**
	 * When the flow lapses, in epoch seconds, fixed when it begins and carried through every
	 * reseal. Checked on open, because `Max-Age` binds only the browser: without it a copied value
	 * would open forever, and a flow that keeps returning pages would earn a fresh window each step.
	 */
	expiresAt: number
}

/**
 * `__Host-` so a sibling host under the same registrable domain cannot plant one. The value is
 * sealed, so a planted one would not open anyway, but the prefix is what stops a sibling from
 * replacing this browser's real record and so ending a flow it did not start.
 */
export const FLOW_COOKIE = '__Host-mcp-auth-flow'

/**
 * How long the browser has to finish signing in, in seconds.
 *
 * This is the time a user may sit on an upstream's consent screen before their sign-in is
 * refused, so it is a usability number as much as a security one. Thirty minutes survives a
 * genuine interruption. The record is cleared the moment a flow finishes, so what this bounds is
 * only how long an abandoned flow stays resumable by the browser that abandoned it.
 */
const FLOW_MAX_AGE_SECONDS = 1_800

/**
 * Browsers drop a cookie over 4096 bytes, name and attributes included, and they drop it
 * silently: the redirect goes out, the cookie never lands, and the flow fails at its next step as
 * a nonce mismatch that looks like an attack. Refusing to seal past this turns that into an error
 * at the step that made the record too big, which is where the fix is.
 */
const MAX_SEALED_LENGTH = 3_800

/**
 * Domain separation from the approval cookie's HMAC, which signs with the same secret. HKDF with a
 * distinct `info` derives an unrelated key, so neither use can be turned against the other.
 */
const HKDF_INFO = 'mcp-worker sign-in flow record v1'

/** Bound into the ciphertext, so a sealed value cannot be replayed as some other sealed thing. */
const ADDITIONAL_DATA = new TextEncoder().encode(FLOW_COOKIE)

const IV_BYTES = 12

const nowSeconds = () => Math.floor(Date.now() / 1_000)

/** The `expiresAt` of a flow beginning now. */
export const flowExpiry = (): number => nowSeconds() + FLOW_MAX_AGE_SECONDS

/** What is left of a record's window, for the cookie that carries it. */
export const flowSecondsLeft = (record: FlowRecord): number =>
	Math.max(0, record.expiresAt - nowSeconds())

const flowKey = async (secret: string): Promise<CryptoKey> => {
	if (!secret) {
		throw new Error('COOKIE_ENCRYPTION_KEY is not defined; it is required to seal the flow record.')
	}
	const material = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(secret),
		'HKDF',
		false,
		['deriveKey'],
	)
	return crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: new Uint8Array(0),
			info: new TextEncoder().encode(HKDF_INFO),
		},
		material,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt'],
	)
}

const toBase64Url = (bytes: Uint8Array): string => {
	let binary = ''
	for (const byte of bytes) binary += String.fromCharCode(byte)
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const fromBase64Url = (value: string): Uint8Array => {
	const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
	return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

/**
 * Encrypts the record into a cookie value. Throws when the record cannot be serialized or would
 * not fit in a cookie, and the shell answers either with a fixed message.
 */
export const sealFlow = async (record: FlowRecord, secret: string): Promise<string> => {
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
	const ciphertext = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: ADDITIONAL_DATA },
		await flowKey(secret),
		new TextEncoder().encode(JSON.stringify(record)),
	)
	const sealed = new Uint8Array(IV_BYTES + ciphertext.byteLength)
	sealed.set(iv)
	sealed.set(new Uint8Array(ciphertext), IV_BYTES)
	const value = toBase64Url(sealed)
	if (value.length > MAX_SEALED_LENGTH) {
		throw new Error(`The flow record seals to ${value.length} characters, past a cookie's limit`)
	}
	return value
}

/**
 * Decrypts and narrows a cookie value. Throws on anything that is not a live record this
 * deployment sealed: bad base64, a failed authentication tag (tampered, or sealed under another
 * key), a payload missing the fields every record carries, or one past its `expiresAt`.
 */
export const openFlow = async (value: string, secret: string): Promise<FlowRecord> => {
	const sealed = fromBase64Url(value)
	if (sealed.length <= IV_BYTES) {
		throw new Error('The flow cookie is too short to hold a sealed record')
	}
	const plaintext = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv: sealed.slice(0, IV_BYTES), additionalData: ADDITIONAL_DATA },
		await flowKey(secret),
		sealed.slice(IV_BYTES),
	)
	const record: unknown = JSON.parse(new TextDecoder().decode(plaintext))
	if (
		!isRecord(record) ||
		typeof record.nonce !== 'string' ||
		!record.nonce ||
		!isRecord(record.request) ||
		!isRecord(record.data) ||
		typeof record.expiresAt !== 'number'
	) {
		throw new Error('The flow record is missing a field every record carries')
	}
	if (record.expiresAt <= nowSeconds()) {
		throw new Error('The flow record has expired')
	}
	return {
		nonce: record.nonce,
		request: record.request,
		data: record.data,
		expiresAt: record.expiresAt,
	}
}

/**
 * The cookie is what binds a flow to the browser that started it, and a seal alone would not.
 * The seal proves the record is one this deployment minted, but an attacker can obtain a
 * genuinely minted record simply by starting a flow of their own; what they cannot do is set a
 * cookie on somebody else's browser. So every step compares the `state` it was handed with the
 * nonce inside this browser's cookie, and the seal only keeps the record's contents honest.
 *
 * `SameSite=Lax` rather than `Strict`, and that is required rather than a preference: the return
 * from an upstream like Google is a top-level GET navigation from another site, which `Lax`
 * permits and `Strict` would drop, making every sign-in fail rather than only the forged ones. A
 * POST step is only reachable same-site for the same reason: a cross-site form post arrives
 * without the cookie and is refused, which is the intended shape for a page on this origin
 * posting a credential back.
 */
export const flowCookie = (value: string, maxAgeSeconds: number) =>
	`${FLOW_COOKIE}=${value}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=${maxAgeSeconds}`
