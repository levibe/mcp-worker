import type { AuthRequest, OAuthHelpers } from '@cloudflare/workers-oauth-provider'
import { type Context, Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import {
	FLOW_COOKIE,
	flowCookie,
	flowExpiry,
	flowSecondsLeft,
	openFlow,
	sealFlow,
} from './flow-cookie'
import type { ConsentServer } from './consent-page'
import { type FaviconSource, faviconResponder } from './favicon'
import type { FlowRecord } from './flow-cookie'
import { NO_FRAMING_HEADERS } from './framing'
import { isRecord } from './narrow'
import {
	clientIdAlreadyApproved,
	parseApprovalDecision,
	renderApprovalDialog,
	renderConsentAgain,
} from './workers-oauth-utils'

/**
 * What to write to the log about a thrown value, whatever it turned out to be. One helper for
 * every catch here, so the "what did this throw" expression has one pair of arms to cover rather
 * than one per catch site, most of them unreachable.
 */
export const reasonFor = (error: unknown): string =>
	error instanceof Error ? error.message : String(error)

type Awaitable<T> = T | Promise<T>

/**
 * What the shell needs from the consumer's `Env`: the secret that signs the approval cookie and,
 * through a derived key, seals the flow record. Secrets only, no bindings — the wrangler-generated
 * `Env` never declares `OAUTH_PROVIDER`, because the provider injects it per request.
 */
export interface SignInSecrets {
	COOKIE_ENCRYPTION_KEY: string
}

/** The Hono app's actual bindings: the consumer's env plus the provider's injected helpers. */
export type SignInBindings<TEnv> = TEnv & { OAUTH_PROVIDER: OAuthHelpers }

/**
 * What an adapter is handed on every call: the env and the request, and nothing of the framework.
 *
 * Deliberately not Hono's `Context`. That type is invariant in its bindings, so an adapter typed
 * for the secrets it reads would refuse a consumer's `Env` that carries more than those; with
 * `env` as a plain readonly field the check runs in the right direction — a consumer's `Env` must
 * supply at least what the adapter reads — and adapters stay free of a peer dependency.
 *
 * On a POST step the body has already been read into `params`, and a request body can be read
 * only once, so read `params` rather than the request's body.
 */
export interface SignInContext<TEnv> {
	readonly env: SignInBindings<TEnv>
	readonly request: Request
}

type HonoContext<TEnv> = Context<{ Bindings: SignInBindings<TEnv> }>

const adapterContext = <TEnv>(c: HonoContext<TEnv>): SignInContext<TEnv> => ({
	env: c.env,
	request: c.req.raw,
})

/**
 * An answer that ends the request without going further. The message is the adapter's to word,
 * and the same rule holds for it as for every fixed string the shell writes itself: the caller is
 * unauthenticated, so it says what failed in general and never relays an upstream's own text.
 */
export interface SignInRefusal {
	refuse: { status: number; message: string }
}

/**
 * Send the browser somewhere, or show it a page. `data` replaces the adapter's data in the flow
 * record when present and leaves it alone when absent.
 */
export type SignInPage =
	| { redirect: string; data?: Record<string, unknown> }
	| { html: string; data?: Record<string, unknown> }

/**
 * Who signed in. `userId` is the grant's owner as the provider records it and must not contain
 * `:`, which the provider's token format uses as a separator. `label` names the grant in a
 * listing and rides into props as the user's display name. `props` is the adapter's own.
 */
export interface SignInIdentity<P> {
	userId: string
	label: string
	props: P
}

/**
 * Show the consent page again, for this flow's own authorization request, with `message` above
 * the buttons, and end the flow: for a sign-in that failed in a way the user can try again, such
 * as cancelling at the upstream. The message is the adapter's fixed wording, held to the same rule
 * as a refusal's: it never relays an upstream's own text. The shell builds the page, so it looks
 * like the consent the user just saw and posts where consent posts.
 */
export interface SignInRetry {
	retry: { message: string }
}

export type SignInBeginResult = SignInPage | SignInRefusal | SignInRetry

export type SignInStepResult<P> =
	| SignInPage
	| SignInRefusal
	| SignInRetry
	| { finish: SignInIdentity<P> }

/** What `begin` is handed. */
export interface SignInBeginInput {
	/** This flow's nonce. Send it upstream as the OAuth `state`, or put it in a page's form. */
	state: string
	/**
	 * The consent page's choice the user pressed, one of `approvalDialog.choices`' values, already
	 * checked against them. Undefined when the page offers no choices.
	 */
	choice?: string
}

export interface SignInStepInput {
	/** This flow's nonce. Send it upstream as the OAuth `state`, or put it in a page's form. */
	state: string
	/** The adapter's data from the flow record. */
	data: Record<string, unknown>
	/** Query parameters on a GET step, form fields on a POST step. Strings only. */
	params: Record<string, string>
}

/**
 * One request in a sign-in after `/authorize`. The shell reaches `run` only once the `state`
 * this request carries (query on GET, form field on POST) matches the nonce in this browser's
 * flow cookie, so a step never has to check that itself and has no way to skip it.
 */
export interface SignInStep<TEnv, P> {
	readonly method: 'GET' | 'POST'
	readonly path: string
	readonly run: (c: SignInContext<TEnv>, input: SignInStepInput) => Awaitable<SignInStepResult<P>>
}

/**
 * How users sign in to the upstream a deployment fronts. The shell owns everything around it —
 * consent, the flow cookie, the nonce check, the responses, `completeAuthorization` — and the
 * adapter owns only what is the upstream's: where to send an approved user, and how to turn what
 * comes back into an identity.
 *
 * Members are properties rather than methods on purpose. Method shorthand is checked
 * bivariantly, which would let an adapter that reads `env.GOOGLE_CLIENT_ID` type-check against an
 * `Env` that lacks it; a property's function type is checked strictly.
 *
 * `P` is what the grant holds and `A` what an access token carries, which `createClient` and tools
 * read. They differ only for an adapter whose `refresh` splits an access token off with
 * `accessTokenUpstream`, e.g. to keep the upstream refresh token out of tools' reach. `P` must
 * satisfy `A` (typically `A` is a subset of its fields), because an access token issued without
 * a split carries the grant's props.
 */
export interface SignInAdapter<TEnv, P extends A, A = P> {
	/** Runs once the user has approved the client. Usually a redirect upstream. */
	readonly begin: (c: SignInContext<TEnv>, input: SignInBeginInput) => Awaitable<SignInBeginResult>
	readonly steps: readonly SignInStep<TEnv, P>[]
	/**
	 * Asked at every door — both `/authorize` routes and every step — before anything else, so a
	 * deployment that is misconfigured refuses before anyone sees a dialog and a flow already in
	 * flight cannot land past it.
	 */
	readonly gate?: (c: SignInContext<TEnv>) => Awaitable<SignInRefusal | undefined>
	/**
	 * Runs when a client exchanges a code or a refresh token at `/token`, with the grant's upstream
	 * props, so a deployment holding an upstream session per grant can refresh it in step with the
	 * MCP token. Absent, tokens are issued with the props sign-in wrote, unchanged.
	 *
	 * Throw `SignInExpired` when the upstream session is gone: the grant is revoked and the client is
	 * told `invalid_grant`, which sends it back through sign-in. Any other throw answers
	 * `temporarily_unavailable` and leaves the grant alone, so a passing upstream outage doesn't cost
	 * the user their connection. Either way no token is issued.
	 *
	 * May run twice at once for one grant with the same upstream props, and the provider keeps the
	 * last write. An upstream that refuses a reused refresh token should surface that as a plain
	 * throw, never `SignInExpired`, or a duplicate request revokes a grant the other one renewed.
	 * Bound that, though: a duplicate presents a token the other request already rotated away, which
	 * the grant never presents again, while a lost rotation presents the same rejected token on every
	 * refresh. Reuse rejections of one token that keep coming past a window (ten minutes, say) mean
	 * the grant is ended: throw `SignInExpired` then, or it answers `temporarily_unavailable` until
	 * its refresh token lapses (90 days by default). The README's "Refresh" section has the recipe.
	 */
	readonly refresh?: (
		input: SignInRefreshInput<TEnv, P>,
	) => Awaitable<SignInRefreshResult<P, A> | void>
}

/** The grant a token request is for. */
export interface SignInGrant {
	/**
	 * `authorization_code` is the first token after sign-in, when the upstream session is minutes
	 * old: an adapter will usually not refresh it then, only split it with `accessTokenUpstream`.
	 * `refresh_token` is every token after that.
	 */
	type: 'authorization_code' | 'refresh_token'
	grantId: string
	userId: string
	clientId: string
	scope: string[]
}

/**
 * `env` is the consumer's env without the provider's helpers: the token endpoint is answered by
 * the provider itself, which injects `OAUTH_PROVIDER` only into the handlers it calls.
 */
export interface SignInRefreshInput<TEnv, P> {
	readonly env: TEnv
	readonly upstream: P
	readonly grant: SignInGrant
}

/**
 * `upstream` replaces the grant's upstream props from now on, e.g. a rotated refresh token.
 * `accessTokenUpstream` is what this one access token carries instead, so a tool can hold an
 * upstream access token without the grant's refresh token ever reaching it. Absent, the access
 * token carries the grant's (new or unchanged) upstream props.
 */
export interface SignInRefreshResult<P, A = P> {
	upstream?: P
	accessTokenUpstream?: A
	/**
	 * How long this exchange's MCP access token lives, in whole seconds, at least 60. Absent, the
	 * worker's `accessTokenTTL` applies. Keep it no longer than what is left of the upstream access
	 * token the MCP one carries, less a margin: the upstream token was issued first, so its full
	 * lifetime would let the MCP token outlive it. A value that is not whole is floored, and one
	 * under 60 (or not finite) is raised to 60, with an error logged either way.
	 */
	accessTokenTTL?: number
}

/** Thrown from an adapter's `refresh` when the upstream session is gone for good. */
export class SignInExpired extends Error {
	constructor(message = 'The upstream session has ended') {
		super(message)
		this.name = 'SignInExpired'
	}
}

/**
 * What the shell writes onto every grant, and so what `createClient` and a tool's
 * `getMcpAuthContext()` read. The envelope is the shell's, so the signed-in user is found in the
 * same place whatever the upstream; `upstream` is the adapter's own props.
 */
export interface GrantProps<P> {
	user: { id: string; label: string }
	upstream: P
}

/**
 * The envelope's shape, which is all this can check: `upstream` is the adapter's and opaque here.
 * A reshape of the envelope itself would want a version field rather than a second shape test.
 */
export const isGrantProps = (props: unknown): props is GrantProps<unknown> =>
	isRecord(props) &&
	isRecord(props.user) &&
	typeof props.user.id === 'string' &&
	typeof props.user.label === 'string' &&
	'upstream' in props

export interface SignInHandlerOptions {
	/** Shown on the approval dialog: the product identity and the page's look, the parts of
	 *  consent that are the app's rather than the mechanism's. */
	approvalDialog: ConsentServer
	/**
	 * The server's icons, as `serverInfo` announces them. A raster `data:` URL among them (PNG first,
	 * then the largest by `sizes`) is served at `/favicon.ico`; without one that path stays a 404.
	 */
	icons?: readonly FaviconSource[]
}

/** Paths the OAuth provider answers before this handler ever sees a request. */
const RESERVED_PATHS = new Set(['/authorize', '/token', '/register'])

const text = (message: string, status: number) =>
	new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=UTF-8' } })

/**
 * The GET /authorize URL that would have produced an authorization request, for handing back to
 * `parseAuthRequest`, or undefined when the request names no client or redirect URI to check.
 *
 * The whole request, not only the client and URI: since 1.x the provider refuses a query without
 * a response type, or without the PKCE challenge a public client must send, before it would say
 * anything about the rest. `resource` is the provider's resolved value, which resolves to itself,
 * so the audience survives the round trip.
 */
const authorizeUrl = <TEnv>(
	c: HonoContext<TEnv>,
	request: Record<string, unknown>,
): URL | undefined => {
	const { clientId, redirectUri } = request
	if (
		typeof clientId !== 'string' ||
		!clientId ||
		typeof redirectUri !== 'string' ||
		!redirectUri
	) {
		return undefined
	}

	const url = new URL('/authorize', c.req.url)
	const fields: [string, unknown][] = [
		['response_type', request.responseType],
		['client_id', clientId],
		['redirect_uri', redirectUri],
		['scope', Array.isArray(request.scope) ? request.scope.join(' ') : request.scope],
		['state', request.state],
		['code_challenge', request.codeChallenge],
		['code_challenge_method', request.codeChallengeMethod],
		['resource', request.resource],
	]
	for (const [name, value] of fields) {
		if (typeof value === 'string' && value) url.searchParams.set(name, value)
	}
	return url
}

/**
 * Sends an authorization request that came back through the unsigned consent form, or out of a
 * flow, back through the provider's own checks: the one place either is trusted again. Returns
 * the GET /authorize URL and the validated request, or `validated` undefined when the provider
 * refused it (logged with `what`), or undefined when the request names nothing to check.
 */
const revalidate = async <TEnv>(
	c: HonoContext<TEnv>,
	request: Record<string, unknown>,
	what: string,
): Promise<{ url: URL; validated?: AuthRequest } | undefined> => {
	const url = authorizeUrl(c, request)
	if (!url) return undefined
	try {
		return { url, validated: await c.env.OAUTH_PROVIDER.parseAuthRequest(new Request(url)) }
	} catch (error) {
		console.warn(`parseAuthRequest rejected ${what}:`, reasonFor(error))
		return { url }
	}
}

/**
 * Answers the dialog's Cancel the way RFC 6749 §4.1.2.1 answers a refusal: back to the client's
 * redirect URI with `error=access_denied`, the client's own `state` and the issuer, so the client
 * learns the user declined and can close the window rather than wait on one that never finishes.
 *
 * The request is the submitter's claim. The form's state is unsigned, and the approve path leaves
 * it to `completeAuthorization`, which checks it against the client's registration and which this
 * path never reaches. So it goes back through `parseAuthRequest` as the query GET /authorize
 * parsed before the dialog rendered, and the redirect is built from what that returns rather than
 * from the form: a check of our own would miss the provider's loopback rule (any port on a
 * loopback redirect, which native clients rely on) and drift from it on every upgrade. Without
 * the check, Cancel would redirect wherever the form said.
 *
 * The redirect mirrors the provider's `authorizationErrorRedirect`, which is not imported for the
 * reason `validatedErrorRedirect` gives below.
 */
const declineAuthorization = async <TEnv>(
	c: HonoContext<TEnv>,
	request: Record<string, unknown>,
): Promise<Response> => {
	const validated = (await revalidate(c, request, 'a declined request'))?.validated
	if (!validated) {
		return text('Invalid request', 400)
	}

	// The provider checks the scheme and compares strings, neither of which promises the URI
	// parses, and a registration can hold one that doesn't.
	let location: URL
	try {
		location = new URL(validated.redirectUri)
	} catch {
		console.warn('A declined request carried a redirect URI that does not parse')
		return text('Invalid request', 400)
	}

	for (const name of ['error', 'error_description', 'error_uri', 'state', 'iss']) {
		location.searchParams.delete(name)
	}
	location.searchParams.set('error', 'access_denied')
	if (validated.state) location.searchParams.set('state', validated.state)
	if (validated.issuer) location.searchParams.set('iss', validated.issuer)
	return new Response(null, { headers: { location: location.toString() }, status: 302 })
}

/**
 * The provider's ready-made error redirect back to the client, when the error carries one.
 *
 * Read by shape rather than `instanceof`: importing the class would load the provider's module,
 * which imports `cloudflare:workers`. The provider sets `redirectTo` only once the client and its
 * redirect URI are validated, so a value here is never an open redirect.
 */
const validatedErrorRedirect = (error: unknown): string | undefined =>
	error instanceof Error &&
	error.name === 'AuthorizationError' &&
	'redirectTo' in error &&
	typeof error.redirectTo === 'string'
		? error.redirectTo
		: undefined

/**
 * Builds the response for a page descriptor, carrying the sealed flow cookie for what is left of
 * the record's window, and any cookies already on `headers`.
 *
 * The shell builds every response itself, and both details below are traps an adapter returning
 * its own `Response` would walk into. A `Headers` with `append` rather than an object literal,
 * because a second `Set-Cookie` key on an object replaces the first rather than accompanying it —
 * on POST /authorize that would silently drop the approval cookie. And never `Response.redirect`,
 * whose headers are immutable, so appending a cookie to one throws and the user gets a bare 500.
 */
const pageResponse = (
	page: SignInPage,
	record: FlowRecord,
	sealed: string,
	headers = new Headers(),
): Response => {
	headers.append('Set-Cookie', flowCookie(sealed, flowSecondsLeft(record)))
	if ('redirect' in page) {
		headers.set('location', page.redirect)
		return new Response(null, { headers, status: 302 })
	}
	headers.set('Content-Type', 'text/html; charset=utf-8')
	return new Response(page.html, { headers, status: 200 })
}

/**
 * Form or query fields as strings; a file upload has no place in a sign-in and is dropped, and
 * so is a query value hono 5 types as possibly undefined.
 */
const stringFields = (body: Record<string, unknown>): Record<string, string> =>
	Object.fromEntries(
		Object.entries(body).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
	)

/**
 * The OAuth provider's `defaultHandler`: consent on `/authorize`, then the adapter's sign-in,
 * then `completeAuthorization`. Every route answers an unauthenticated caller with a fixed
 * message and logs the real reason, because each of them is reachable by anyone.
 */
export const createSignInHandler = <TEnv extends SignInSecrets, P extends A, A>(
	adapter: SignInAdapter<TEnv, P, A>,
	options: SignInHandlerOptions,
) => {
	const seen = new Set<string>()
	for (const step of adapter.steps) {
		if (!step.path.startsWith('/') || RESERVED_PATHS.has(step.path)) {
			throw new TypeError(`A sign-in step cannot be mounted at ${step.path}`)
		}
		const key = `${step.method} ${step.path}`
		if (seen.has(key)) {
			throw new TypeError(`Two sign-in steps are mounted at ${key}`)
		}
		seen.add(key)
	}

	// Checked here, where the consumer's module builds the handler, so a bad value fails the deploy
	// rather than every authorization. A value is posted and compared as written, so it is kept to
	// characters that read the same everywhere, and two equal values would make one button
	// unreachable.
	const choices = options.approvalDialog.choices
	const choiceValues = new Set<string>()
	if (choices?.length === 0) {
		throw new TypeError('approvalDialog.choices is empty; leave it out to show Continue')
	}
	for (const { value } of choices ?? []) {
		if (!/^[a-z0-9-]{1,32}$/.test(value) || choiceValues.has(value)) {
			throw new TypeError(`approvalDialog.choices has an invalid or repeated value: ${value}`)
		}
		choiceValues.add(value)
	}

	const favicon = faviconResponder(options.icons)

	const app = new Hono<{ Bindings: SignInBindings<TEnv> }>()

	// Every response refuses framing, error pages included, not only the html pages that need it
	// most: nothing on these routes has a reason to be framed.
	app.use('*', async (c, next) => {
		await next()
		for (const [name, value] of Object.entries(NO_FRAMING_HEADERS)) c.res.headers.set(name, value)
	})

	// Not behind the gate: an icon is public, and the gate decides who may sign in.
	if (favicon) app.get('/favicon.ico', () => favicon())

	/**
	 * The adapter's gate. A gate that throws (say, reading a flag from KV during an outage) answers
	 * the same fixed 502 as a step that throws, rather than a bare 500.
	 */
	const refusedAtGate = async (c: HonoContext<TEnv>): Promise<Response | undefined> => {
		try {
			const refused = await adapter.gate?.(adapterContext(c))
			return refused ? text(refused.refuse.message, refused.refuse.status) : undefined
		} catch (error) {
			console.error('The sign-in gate failed:', reasonFor(error))
			return text('Sign-in failed', 502)
		}
	}

	/**
	 * The consent page again, for an authorization request whose sign-in failed in a way the user
	 * can retry, with the adapter's message above the buttons. It ends the flow: the cookie is
	 * cleared, and pressing a button starts a new one through POST /authorize like any consent.
	 *
	 * The request goes back through `parseAuthRequest` before the page says where the user goes
	 * back to, because on the POST path it came from the unsigned consent form and the page states
	 * that as fact. When it validates, the page also rewrites its history entry to the GET
	 * /authorize URL that renders it, so a reload starts over the way that URL always does rather
	 * than repeating a step whose flow is gone, and a callback's query leaves the history. Starting
	 * over is consent, except for a client already approved on a page without choices, which goes
	 * straight to sign-in exactly as pressing Continue would. When the request doesn't validate,
	 * neither happens, since reloading that URL would answer the provider's error.
	 */
	const retryPage = async (
		c: HonoContext<TEnv>,
		request: Record<string, unknown>,
		message: string,
		headers = new Headers(),
	): Promise<Response> => {
		const { clientId } = request
		const [checked, client] = await Promise.all([
			revalidate(c, request, 'a request being retried'),
			typeof clientId === 'string' && clientId
				? c.env.OAUTH_PROVIDER.lookupClient(clientId).catch((error: unknown) => {
						console.warn(
							'The client of a request being retried could not be looked up:',
							reasonFor(error),
						)
						return null
					})
				: null,
		])
		const validated = checked?.validated

		// Built for /authorize rather than this step's path, so the form posts where consent posts.
		const page = renderConsentAgain(
			new Request(new URL('/authorize', c.req.url)),
			{
				client,
				server: options.approvalDialog,
				redirectUri: validated?.redirectUri,
				state: { oauthReqInfo: validated ?? request },
			},
			{
				error: message,
				historyUrl:
					validated && checked ? `${checked.url.pathname}${checked.url.search}` : undefined,
			},
		)
		for (const [name, value] of page.headers) headers.set(name, value)
		headers.append('Set-Cookie', flowCookie('', 0))
		return new Response(page.body, { headers, status: 200 })
	}

	/**
	 * Starts a flow for an approved client: mints the nonce, asks the adapter where to send the
	 * user, and seals the record into this browser's cookie.
	 *
	 * The nonce is random per flow, and `state` is the nonce and nothing else. The authorization
	 * request rides in the sealed record instead of the state, so an upstream that hands no state
	 * back (a page on this origin, an emailed link) loses nothing, and the request never sits in an
	 * upstream's logs or the browser's history.
	 */
	const startFlow = async (
		c: HonoContext<TEnv>,
		request: Record<string, unknown>,
		approvalHeaders: Record<string, string> = {},
		choice?: string,
	): Promise<Response> => {
		const nonce = crypto.randomUUID()

		let begun: SignInBeginResult
		try {
			begun = await adapter.begin(adapterContext(c), { state: nonce, choice })
		} catch (error) {
			console.error('Sign-in could not begin:', reasonFor(error))
			return text('Sign-in failed', 502)
		}
		if ('refuse' in begun) {
			return text(begun.refuse.message, begun.refuse.status)
		}
		if ('retry' in begun) {
			return retryPage(c, request, begun.retry.message, new Headers(approvalHeaders))
		}

		// Guarded because on POST /authorize the request came out of a form body, with nothing
		// upstream inspecting it beyond requiring a string `clientId`, so serializing it can fail
		// in principle — JSON.stringify refuses a value it cannot serialize — and an uncaught throw
		// here would be a bare 500 anyone could probe for with one form field. Not only forged input
		// lands here: a missing COOKIE_ENCRYPTION_KEY throws too, reported to the caller as their
		// mistake. The log line carries the real reason either way.
		const record: FlowRecord = { nonce, request, data: begun.data ?? {}, expiresAt: flowExpiry() }
		let sealed: string
		try {
			sealed = await sealFlow(record, c.env.COOKIE_ENCRYPTION_KEY)
		} catch (error) {
			// The client id makes an oversized request diagnosable: the record is capped at what a
			// cookie can hold, and a client with a very long `state` or redirect URI is the case.
			console.warn(
				`The authorization request from client ${String(request.clientId)} could not be sealed into the flow cookie:`,
				reasonFor(error),
			)
			return text('Invalid request', 400)
		}

		return pageResponse(begun, record, sealed, new Headers(approvalHeaders))
	}

	/**
	 * Completes the authorization and sends the client back to its own callback.
	 *
	 * The cast to `AuthRequest` is not a claim the shape has been established. On GET /authorize
	 * the provider parsed it, but on POST /authorize it is the approval form's claim, checked for a
	 * string `clientId` and nothing else, and sealing it only proves we accepted it, not that it is
	 * well-formed. `completeAuthorization` is what validates the fields that matter — it throws
	 * when `redirectUri` is missing, when the client is not registered, and when the redirect URI
	 * is not one that client registered, so there is no open redirect; since 1.x it also refuses a
	 * response type, PKCE method or resource the server does not serve. Those throws are caught
	 * below. Do not add `scope` to that list: it is stored as given, not checked.
	 */
	const finish = async (
		c: HonoContext<TEnv>,
		record: FlowRecord,
		identity: SignInIdentity<P>,
	): Promise<Response> => {
		if (typeof identity.userId !== 'string' || !identity.userId || identity.userId.includes(':')) {
			console.error('Sign-in finished with a userId the provider cannot carry')
			return text('Sign-in failed', 500)
		}
		// Checked here rather than left to the MCP route, because a grant missing either one is minted
		// fine and then answers 401 on every call, and signing in again mints the same broken grant.
		// `props` can't be undefined: the grant is JSON, so an undefined value drops the key entirely.
		if (typeof identity.label !== 'string' || identity.props === undefined) {
			console.error('Sign-in finished without a label or props')
			return text('Sign-in failed', 500)
		}

		const request = record.request as unknown as AuthRequest
		const props: GrantProps<P> = {
			user: { id: identity.userId, label: identity.label },
			upstream: identity.props,
		}

		let redirectTo: string
		try {
			;({ redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
				metadata: { label: identity.label },
				props,
				request,
				scope: request.scope,
				userId: identity.userId,
			}))
		} catch (error) {
			// Error rather than warn, unlike the catches on /authorize. Adding this catch is what took a
			// provider outage from an uncaught 500 to a 400 — the provider reads and writes KV
			// throughout — so anything alerting on 5xx went quiet at the same moment, and the level is
			// what is left to notice one by. The /authorize catches stay at warn because anyone can
			// reach them with no sign-in at all; reaching here costs a completed upstream sign-in.
			console.error('completeAuthorization rejected the request:', reasonFor(error))
			return text('Invalid authorization request', 400)
		}

		// The record is spent, so it is cleared here rather than left to expire. Without this it stays
		// valid in this browser for the rest of its `Max-Age`, and the state that matches it is
		// sitting in that browser's history — so a back-button replay would complete the flow again.
		return new Response(null, {
			headers: { location: redirectTo, 'Set-Cookie': flowCookie('', 0) },
			status: 302,
		})
	}

	app.get('/authorize', async (c) => {
		const refused = await refusedAtGate(c)
		if (refused) return refused

		// parseAuthRequest rejects an unregistered client, a redirect URI that doesn't match the
		// registration, and dangerous redirect schemes. It signals all of these by throwing, so
		// without this catch they surface as a bare 500 that tells the client nothing.
		//
		// The caller is still unauthenticated here, so it gets a fixed message and the provider's
		// own text goes to the log instead. Those messages are static strings today, but relaying
		// a dependency's error verbatim only stays safe until a release adds detail to one.
		//
		// The exception is a failure the provider found after it had validated the client and its
		// redirect URI (an unsupported response type, say): OAuth sends that back to the client,
		// with its state, and the provider has built the redirect, so it is followed rather than
		// replaced by a page the client never sees. That redirect carries the provider's
		// `error_description` on purpose: it goes to the client's own registered callback, which is
		// where OAuth puts it, not into a page this server renders.
		let oauthReqInfo: AuthRequest
		try {
			oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw)
		} catch (error) {
			console.warn('parseAuthRequest rejected the request:', reasonFor(error))
			const redirectTo = validatedErrorRedirect(error)
			if (redirectTo !== undefined) {
				return new Response(null, { status: 302, headers: { location: redirectTo } })
			}
			return text('Invalid authorization request', 400)
		}

		const { clientId } = oauthReqInfo
		if (!clientId) {
			return text('Invalid request', 400)
		}

		// With choices the choice is made on this page, so an approved client sees it too.
		if (
			!choices &&
			(await clientIdAlreadyApproved(c.req.raw, clientId, c.env.COOKIE_ENCRYPTION_KEY))
		) {
			return startFlow(c, { ...oauthReqInfo })
		}

		return renderApprovalDialog(c.req.raw, {
			client: await c.env.OAUTH_PROVIDER.lookupClient(clientId),
			server: options.approvalDialog,
			redirectUri: oauthReqInfo.redirectUri,
			state: { oauthReqInfo },
		})
	})

	// The dialog's Cancel posts to the deny path, so a decline never reaches code that reads only
	// `state`; `renderApprovalDialog` has the reasoning. A deny path reached with any `decision`
	// still declines, since declining is the outcome that cannot go wrong.
	const answerApproval = async (c: HonoContext<TEnv>, declined: boolean) => {
		const refused = await refusedAtGate(c)
		if (refused) return refused

		// This is the route a caller reaches most cheaply: no upstream sign-in, no valid cookie,
		// nothing. A form body whose `state` is absent, is not a string, is not base64 JSON, or
		// decodes without a `clientId` makes `parseApprovalDecision` throw, and an unhandled throw is
		// answered by Hono as a bare 500.
		//
		// Not only forged input lands here, and the 400 is a deliberate simplification rather than a
		// claim. `parseApprovalDecision` calls `importKey`, which throws when COOKIE_ENCRYPTION_KEY
		// is missing — a misconfigured deployment, reported to the caller as their mistake. The log
		// line carries the real reason, so nothing is lost, but do not read this catch as proof that
		// a 400 from this route means the request was bad.
		//
		// Worth knowing when reading coverage on this file: it reports every statement here as
		// covered, because the tests replace `parseApprovalDecision` with a stub that resolves. A
		// green number is not evidence this route is guarded — the test that proves it is the one
		// making that stub reject.
		let approval: Awaited<ReturnType<typeof parseApprovalDecision>>
		try {
			approval = await parseApprovalDecision(c.req.raw, c.env.COOKIE_ENCRYPTION_KEY)
		} catch (error) {
			console.warn('parseApprovalDecision rejected the request:', reasonFor(error))
			return text('Invalid request', 400)
		}

		const { state } = approval
		if (!isRecord(state.oauthReqInfo)) {
			return text('Invalid request', 400)
		}

		if (declined || approval.decision === 'deny') {
			return declineAuthorization(c, state.oauthReqInfo)
		}

		// With choices an approval names one, and begin is told which. A form without one, or with a
		// value the page no longer offers, is most likely a consent tab left open across the deploy
		// that added or changed the choices, so it gets the current page rather than a bare 400, and
		// no approval cookie: the user hasn't approved what this page now asks. Without choices a
		// posted `choice` means nothing and is ignored.
		let choice: string | undefined
		if (choices) {
			choice = approval.choice
			if (!choiceValues.has(choice ?? '')) {
				console.warn('An approval named no choice the consent page offers')
				return retryPage(c, { ...state.oauthReqInfo }, 'Choose how to sign in to continue.')
			}
		}

		// The approval cookie rides on this redirect alongside the flow cookie, which is the whole
		// point of having approved: without it the next authorization asks again.
		return startFlow(c, { ...state.oauthReqInfo }, approval.headers, choice)
	}

	app.post('/authorize', (c) => answerApproval(c, false))
	app.post('/authorize/deny', (c) => answerApproval(c, true))

	for (const step of adapter.steps) {
		app.on(step.method, step.path, async (c) => {
			const refused = await refusedAtGate(c)
			if (refused) return refused

			// Read once, here, so the step is handed the body rather than reading it itself: a
			// request body can be consumed only once, and the state check below needs it first.
			let params: Record<string, string>
			if (step.method === 'GET') {
				params = stringFields(c.req.query())
			} else {
				try {
					params = stringFields(await c.req.parseBody())
				} catch (error) {
					console.warn('A sign-in step body could not be parsed:', reasonFor(error))
					return text('Invalid request', 400)
				}
			}

			const state = params.state
			if (!state) {
				return text('Invalid state', 400)
			}

			// The check that makes a forged request fail, and the one thing a step can rely on having
			// happened. A request with no cookie is the ordinary shape of the attack — the victim's
			// browser never started this flow, so it has nothing to present — and also what a user
			// with cookies blocked looks like, which is the cost of the check being real.
			//
			// A plain comparison rather than a constant-time one. What is compared is a random v4
			// UUID that lives for one flow, so there is no secret to recover a byte at a time, and the
			// attacker cannot replay what they learn against another browser anyway.
			const cookie = getCookie(c, FLOW_COOKIE)
			let record: FlowRecord | undefined
			if (cookie) {
				try {
					record = await openFlow(cookie, c.env.COOKIE_ENCRYPTION_KEY)
				} catch (error) {
					console.warn('The flow cookie could not be opened:', reasonFor(error))
					return text('Invalid state', 400)
				}
			}
			if (!record || record.nonce !== state) {
				console.warn('Callback state did not match the nonce cookie for this browser')
				return text('Invalid state', 400)
			}

			// A step that throws — an upstream timing out, a bug — answers a fixed message rather
			// than Hono's bare 500, and the reason goes to the log at error: reaching a step costs a
			// valid flow cookie, so these are not a stream anyone can produce at will.
			const failed = (error: unknown) => {
				console.error(`Sign-in step ${step.method} ${step.path} failed:`, reasonFor(error))
				return text('Sign-in failed', 502)
			}
			let result: SignInStepResult<P>
			try {
				result = await step.run(adapterContext(c), { data: record.data, params, state })
			} catch (error) {
				return failed(error)
			}
			if ('finish' in result) return finish(c, record, result.finish)
			if ('refuse' in result) return text(result.refuse.message, result.refuse.status)
			if ('retry' in result) return retryPage(c, record.request, result.retry.message)

			const next: FlowRecord = { ...record, data: result.data ?? record.data }
			let sealed: string
			try {
				sealed = await sealFlow(next, c.env.COOKIE_ENCRYPTION_KEY)
			} catch (error) {
				return failed(error)
			}
			return pageResponse(result, next, sealed)
		})
	}

	return app
}
