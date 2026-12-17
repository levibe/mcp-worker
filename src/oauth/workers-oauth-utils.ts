// workers-oauth-utils.ts

import type { ClientInfo } from '@cloudflare/workers-oauth-provider' // Adjust path if necessary

// Local edits to this vendored file, to keep if it is ever refreshed from upstream: every
// base64 round-trip goes through the UTF-8 helpers, because bare btoa throws on any code point
// above U+00FF and these payloads carry callers' own text; and the module is typed by narrowing
// from `unknown` rather than upstream's `any`s, so it holds the same `no-explicit-any: error`
// as the rest of the package. And the dialog's markup lives in `consent-page.ts`, and the
// escaping helpers it shares with the rest of sign-in in `html.ts`.
import { decodeBase64Json, decodeBase64Utf8, encodeBase64Json, encodeBase64Utf8 } from './base64'
import { consentPage, type ConsentServer } from './consent-page'
import { NO_FRAMING_HEADERS } from './framing'
import { isRecord } from './narrow'

// `__Host-` makes the browser refuse this cookie unless it is Secure, Path=/ and carries no
// Domain, so a sibling host under the same registrable domain cannot plant one of its own.
const COOKIE_NAME = '__Host-mcp-approved-clients'
const ONE_YEAR_IN_SECONDS = 31536000

// --- Helper Functions ---

/**
 * Encodes arbitrary data to a URL-safe base64 string.
 * @param data - The data to encode (will be stringified).
 * @returns A URL-safe base64 encoded string.
 */
function _encodeState(data: unknown): string {
	try {
		return encodeBase64Json(data)
	} catch (e) {
		console.error('Error encoding state:', e)
		throw new Error('Could not encode state', { cause: e })
	}
}

/**
 * Decodes a URL-safe base64 string back to its original data.
 * @param encoded - The URL-safe base64 encoded string.
 * @returns The original data, `unknown` because the JSON said whatever it said — the caller
 * narrows.
 */
function decodeState(encoded: string): unknown {
	try {
		return decodeBase64Json(encoded)
	} catch (e) {
		console.error('Error decoding state:', e)
		throw new Error('Could not decode state', { cause: e })
	}
}

/**
 * Imports a secret key string for HMAC-SHA256 signing.
 * @param secret - The raw secret key string.
 * @returns A promise resolving to the CryptoKey object.
 */
async function importKey(secret: string): Promise<CryptoKey> {
	if (!secret) {
		throw new Error('COOKIE_SECRET is not defined. A secret key is required for signing cookies.')
	}
	const enc = new TextEncoder()
	return crypto.subtle.importKey(
		'raw',
		enc.encode(secret),
		{ hash: 'SHA-256', name: 'HMAC' },
		false, // not extractable
		['sign', 'verify'], // key usages
	)
}

/**
 * Signs data using HMAC-SHA256.
 * @param key - The CryptoKey for signing.
 * @param data - The string data to sign.
 * @returns A promise resolving to the signature as a hex string.
 */
async function signData(key: CryptoKey, data: string): Promise<string> {
	const enc = new TextEncoder()
	const signatureBuffer = await crypto.subtle.sign('HMAC', key, enc.encode(data))
	// Convert ArrayBuffer to hex string
	return Array.from(new Uint8Array(signatureBuffer))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('')
}

/**
 * Verifies an HMAC-SHA256 signature.
 * @param key - The CryptoKey for verification.
 * @param signatureHex - The signature to verify (hex string).
 * @param data - The original data that was signed.
 * @returns A promise resolving to true if the signature is valid, false otherwise.
 */
async function verifySignature(
	key: CryptoKey,
	signatureHex: string,
	data: string,
): Promise<boolean> {
	const enc = new TextEncoder()
	try {
		// Convert hex signature back to ArrayBuffer
		const signatureBytes = new Uint8Array(
			signatureHex.match(/.{1,2}/g)!.map((byte) => Number.parseInt(byte, 16)),
		)
		return await crypto.subtle.verify('HMAC', key, signatureBytes.buffer, enc.encode(data))
	} catch (e) {
		// Handle errors during hex parsing or verification
		console.error('Error verifying signature:', e)
		return false
	}
}

/**
 * Parses the signed cookie and verifies its integrity.
 * @param cookieHeader - The value of the Cookie header from the request.
 * @param secret - The secret key used for signing.
 * @returns A promise resolving to the list of approved client IDs if the cookie is valid, otherwise null.
 */
async function getApprovedClientsFromCookie(
	cookieHeader: string | null,
	secret: string,
): Promise<string[] | null> {
	if (!cookieHeader) return null

	const cookies = cookieHeader.split(';').map((c) => c.trim())
	const targetCookie = cookies.find((c) => c.startsWith(`${COOKIE_NAME}=`))

	if (!targetCookie) return null

	const cookieValue = targetCookie.substring(COOKIE_NAME.length + 1)
	const parts = cookieValue.split('.')

	if (parts.length !== 2) {
		console.warn('Invalid cookie format received.')
		return null // Invalid format
	}

	const [signatureHex, base64Payload] = parts

	// The `atob` inside the decode throws on any character outside the base64 alphabet, and the
	// cookie only has to look structurally right — two dot-separated parts — to reach here. Left
	// unhandled that throw escapes to Hono as a 500, and since the cookie is written with a
	// one-year Max-Age the user then gets that 500 on every subsequent /authorize until they
	// clear cookies by hand. Returning null instead falls through to the approval dialog, which
	// is what every other malformed-cookie case below already does.
	//
	// The signature below is computed over this decoded string, and the decode gives back the
	// exact string the writer signed for both formats — the UTF-8 one this file writes now, and
	// the bare-btoa one still sitting in browsers under that Max-Age — so verification is
	// unaffected by which encoder wrote the cookie.
	//
	// This is deliberately its own try rather than an extension of the one further down. That
	// one starts after `importKey`, which throws when COOKIE_ENCRYPTION_KEY is missing — a
	// deployment being misconfigured, not a cookie being bad. Widening a single try over both
	// would silently answer a missing secret with the approval dialog forever.
	let payload: string
	try {
		payload = decodeBase64Utf8(base64Payload)
	} catch {
		console.warn('Cookie payload is not valid base64.')
		return null
	}

	const key = await importKey(secret)
	const isValid = await verifySignature(key, signatureHex, payload)

	if (!isValid) {
		console.warn('Cookie signature verification failed.')
		return null // Signature invalid
	}

	try {
		const approvedClients: unknown = JSON.parse(payload)
		if (!Array.isArray(approvedClients)) {
			console.warn('Cookie payload is not an array.')
			return null // Payload isn't an array
		}
		// Ensure all elements are strings
		if (!approvedClients.every((item): item is string => typeof item === 'string')) {
			console.warn('Cookie payload contains non-string elements.')
			return null
		}
		return approvedClients
	} catch (e) {
		console.error('Error parsing cookie payload:', e)
		return null // JSON parsing failed
	}
}

// --- Exported Functions ---

/**
 * Checks if a given client ID has already been approved by the user,
 * based on a signed cookie.
 *
 * @param request - The incoming Request object to read cookies from.
 * @param clientId - The OAuth client ID to check approval for.
 * @param cookieSecret - The secret key used to sign/verify the approval cookie.
 * @returns A promise resolving to true if the client ID is in the list of approved clients in a valid cookie, false otherwise.
 */
export async function clientIdAlreadyApproved(
	request: Request,
	clientId: string,
	cookieSecret: string,
): Promise<boolean> {
	if (!clientId) return false
	const cookieHeader = request.headers.get('Cookie')
	const approvedClients = await getApprovedClientsFromCookie(cookieHeader, cookieSecret)

	return approvedClients?.includes(clientId) ?? false
}

/**
 * Configuration for the approval dialog
 */
export interface ApprovalDialogOptions {
	/**
	 * The client asking for access. Only its name is shown, and only as the name it gave itself:
	 * the links and contacts a client registers are its own claims, so the page does not repeat
	 * them.
	 */
	client: ClientInfo | null
	/** The server's identity and, optionally, how its consent page looks and what it lists. */
	server: ConsentServer
	/**
	 * The redirect URI the provider validated for this request, from `parseAuthRequest`. It is
	 * where the page says the user goes back to, and the host known-client icons match on. Pass
	 * nothing else here: the page states it as fact.
	 */
	redirectUri?: string
	/**
	 * Arbitrary state data to pass through the approval flow
	 * Will be encoded in the form and returned when approval is complete
	 *
	 * `object` rather than `Record<string, unknown>` because the value only ever reaches
	 * `encodeBase64Json`, so "some object" is the entire real constraint — and interfaces
	 * carry no implicit index signature, so the `Record` type would refuse interface-typed
	 * values the `any`-typed field always accepted.
	 */
	state: object
}

/**
 * What the sign-in shell adds when it shows consent again after a sign-in failed. Internal: the
 * package barrels don't export it or `renderConsentAgain`, so neither is API a release commits to.
 */
export interface ConsentAgain {
	/** Why the user is seeing the page again, shown at the top of the card. Escaped. */
	error: string
	/**
	 * A same-origin path and query the page replaces its own history entry with, so a reload
	 * renders the page again rather than repeating the request that served it.
	 */
	historyUrl?: string
}

/**
 * Renders the consent page for an OAuth authorization: who is asking, what they will be able to
 * do, and a form that approves or declines. `consent-page.ts` has the markup; this owns where the
 * form posts.
 *
 * @param request - The HTTP request
 * @param options - Configuration for the approval dialog
 * @returns A Response containing the HTML approval dialog
 */
export function renderApprovalDialog(request: Request, options: ApprovalDialogOptions): Response {
	return consentResponse(request, options)
}

/**
 * The consent page again, with the reason above the buttons. The form posts to `request`'s path,
 * so pass a request for the approval path rather than the step's.
 */
export function renderConsentAgain(
	request: Request,
	options: ApprovalDialogOptions,
	again: ConsentAgain,
): Response {
	return consentResponse(request, options, again)
}

function consentResponse(
	request: Request,
	options: ApprovalDialogOptions,
	again?: ConsentAgain,
): Response {
	const { client, server, redirectUri, state } = options

	// Cancel posts to `<path>/deny` rather than relying on `decision=deny` alone. A handler that
	// predates the field reads only `state`, so a decline sent to the approval path would be read
	// as an approval wherever such code still runs, such as an isolate left behind by a rollback.
	// Code that never routed the deny path answers it 404, and a 404 approves nothing.
	const formPath = new URL(request.url).pathname
	// Trailing slashes go before the suffix: at `/` a bare append would give `//deny`, which a
	// browser reads as the protocol-relative URL `https://deny/` and would post the form's state
	// off-origin; at `/authorize/` it would give a path nothing routes.
	const denyPath = `${formPath.replace(/\/+$/, '')}/deny`

	const html = consentPage({
		server,
		clientName: client?.clientName || undefined,
		redirectUri,
		formPath,
		denyPath,
		encodedState: encodeBase64Json(state),
		error: again?.error,
		historyUrl: again?.historyUrl,
	})

	return new Response(html, {
		headers: { ...NO_FRAMING_HEADERS, 'Content-Type': 'text/html; charset=utf-8' },
	})
}

/**
 * Result of parsing the approval form submission.
 */
export interface ParsedApprovalResult {
	/**
	 * The original state object passed through the form — the whole record, so whatever a
	 * caller put beside `oauthReqInfo` on the way in is readable on the way back. It arrived
	 * through a form body, and the parse checked `oauthReqInfo.clientId` and nothing else —
	 * hence every value `unknown`: the rest is still the submitter's claim, and the caller
	 * narrows or casts with that said, the way `/callback` does for its own state.
	 */
	state: Record<string, unknown> & { oauthReqInfo?: unknown }
	/** Headers to set on the redirect response, including the Set-Cookie header. */
	headers: Record<string, string>
}

/**
 * What the approval dialog's form decided. A deny carries the state and nothing else: no
 * approval cookie is minted for a client the user turned down.
 */
export type ApprovalDecision =
	| ({
			decision: 'approve'
			/**
			 * The choice button that submitted the form, when the page offered choices. Unchecked:
			 * this parse doesn't know the configured choices, so the caller compares it with them.
			 */
			choice?: string
	  } & ParsedApprovalResult)
	| { decision: 'deny'; state: ParsedApprovalResult['state'] }

/**
 * Parses the form submission from the approval dialog, extracts the state, and generates
 * Set-Cookie headers to mark the client as approved.
 *
 * Refuses a submission from the dialog's Cancel button. The dialog submits Cancel as
 * `decision=deny`, and a caller that predates the button reads every submission as an approval,
 * so returning one here would turn Cancel into Approve. `parseApprovalDecision` is the parse that
 * answers both.
 *
 * @param request - The incoming POST Request object containing the form data.
 * @param cookieSecret - The secret key used to sign the approval cookie.
 * @returns A promise resolving to an object containing the parsed state and necessary headers.
 * @throws If the request method is not POST, form data is invalid, state is missing, or the
 * submission declines.
 */
export async function parseRedirectApproval(
	request: Request,
	cookieSecret: string,
): Promise<ParsedApprovalResult> {
	const result = await parseApprovalDecision(request, cookieSecret)
	if (result.decision === 'deny') {
		throw new Error('The approval form was submitted as a refusal.')
	}
	return { headers: result.headers, state: result.state }
}

/**
 * Parses the approval dialog's form the way `parseRedirectApproval` does, and says which button
 * submitted it. An approval comes back with the Set-Cookie header that marks the client approved;
 * a deny comes back with the state alone.
 *
 * A form with no `decision` field reads as an approval, because that is what a dialog rendered
 * before Cancel became a submit button sends from a tab left open across the deploy, and what a
 * choice button sends: it posts `choice`, returned on the approval for the caller to check.
 *
 * @param request - The incoming POST Request object containing the form data.
 * @param cookieSecret - The secret key used to sign the approval cookie.
 * @throws If the request method is not POST, it came from another origin, the form data is
 * invalid, state is missing, or `decision` holds anything but `approve` or `deny`.
 */
export async function parseApprovalDecision(
	request: Request,
	cookieSecret: string,
): Promise<ApprovalDecision> {
	if (request.method !== 'POST') {
		throw new Error('Invalid request method. Expected POST.')
	}

	// The approval must come from our own dialog, and the Origin header is what says so. Nothing in
	// the form proves it: the state is unsigned base64 that any page can write, so without this a
	// cross-site page can auto-submit an approval for a client it registered itself, collect the
	// approval cookie on the victim's browser, and ride a silent upstream consent through to a code
	// sent to its own redirect URI. Browsers send Origin on every POST, so a missing one is refused
	// too rather than read as "probably fine". Don't give the dialog a `no-referrer` policy: under
	// it the browser sends `Origin: null` even on a same-origin POST, and every approval fails.
	if (request.headers.get('Origin') !== new URL(request.url).origin) {
		throw new Error('Approval was not submitted from this origin.')
	}

	let state: Record<string, unknown> & { oauthReqInfo?: unknown }
	let clientId: string
	let decision: ApprovalDecision['decision']
	let choice: string | undefined

	try {
		const formData = await request.formData()
		const encodedState = formData.get('state')

		if (typeof encodedState !== 'string' || !encodedState) {
			throw new Error("Missing or invalid 'state' in form data.")
		}

		const decoded = decodeState(encodedState)

		// Narrowed the way /callback narrows its own state, and to a string deliberately: this
		// clientId joins the approval list, and getApprovedClientsFromCookie refuses any list
		// holding a non-string — so a state whose clientId were some other truthy JSON value
		// would mint a cookie its own reader discards, taking every prior approval with it.
		if (
			!isRecord(decoded) ||
			!isRecord(decoded.oauthReqInfo) ||
			typeof decoded.oauthReqInfo.clientId !== 'string' ||
			!decoded.oauthReqInfo.clientId
		) {
			throw new Error('Could not extract clientId from state object.')
		}

		const submitted = formData.get('decision') ?? 'approve'
		if (submitted !== 'approve' && submitted !== 'deny') {
			throw new Error("Invalid 'decision' in form data.")
		}

		state = decoded
		clientId = decoded.oauthReqInfo.clientId
		decision = submitted
		// A choice button posts `choice` and no `decision`, so it reads as an approval above. A form
		// carrying both is a decline: declining is the outcome that cannot go wrong.
		const chosen = formData.get('choice')
		choice = typeof chosen === 'string' && chosen ? chosen : undefined
	} catch (e) {
		console.error('Error processing form submission:', e)
		// Rethrow or handle as appropriate, maybe return a specific error response
		throw new Error(
			`Failed to parse approval form: ${e instanceof Error ? e.message : String(e)}`,
			{
				cause: e,
			},
		)
	}

	if (decision === 'deny') {
		return { decision, state }
	}

	// Get existing approved clients
	const cookieHeader = request.headers.get('Cookie')
	const existingApprovedClients =
		(await getApprovedClientsFromCookie(cookieHeader, cookieSecret)) || []

	// Add the newly approved client ID (avoid duplicates)
	const updatedApprovedClients = Array.from(new Set([...existingApprovedClients, clientId]))

	// Sign the updated list
	const payload = JSON.stringify(updatedApprovedClients)
	const key = await importKey(cookieSecret)
	const signature = await signData(key, payload)
	const newCookieValue = `${signature}.${encodeBase64Utf8(payload)}` // signature.base64(payload)

	// Generate Set-Cookie header
	const headers: Record<string, string> = {
		'Set-Cookie': `${COOKIE_NAME}=${newCookieValue}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=${ONE_YEAR_IN_SECONDS}`,
	}

	return { decision, headers, state, ...(choice === undefined ? {} : { choice }) }
}
