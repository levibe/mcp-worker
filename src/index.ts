import OAuthProvider, {
	getOAuthApi,
	OAuthError,
	type OAuthProviderOptions,
} from '@cloudflare/workers-oauth-provider'
import { McpServer, type McpServerOptions } from '@modelcontextprotocol/server'
import { createMcpHandler, type CreateMcpHandlerOptions } from 'agents/mcp/server'
import {
	createSignInHandler,
	type GrantProps,
	isGrantProps,
	type SignInAdapter,
	type SignInSecrets,
} from './oauth/sign-in-handler'
import { createTokenExchange } from './oauth/token-exchange'
import type { ToolDefinition } from './registry/types'
import { announceWithheldTools, registerAllTools } from './registry/tool-registry'
import { resolveCeilings, type ResolvedCeilings } from './registry/tool-ceilings'

// The registry surface rides along on the root entry: a consumer of the factory always needs
// toolFactory and the level types, so it should not need a second import path to reach them.
export * from './registry'

// Likewise a sign-in adapter: every deployment passes one, and Google's ships here, so the root
// entry carries it and the types a consumer writing its own adapter needs.
export { googleSignIn } from './oauth/google-sign-in'
export type { GoogleHandlerSecrets, GoogleProps, GoogleSignInOptions } from './oauth/google-sign-in'
export type {
	GrantProps,
	SignInAdapter,
	SignInContext,
	SignInGrant,
	SignInIdentity,
	SignInRefreshInput,
	SignInRefreshResult,
	SignInRefusal,
	SignInSecrets,
	SignInStep,
	SignInStepInput,
} from './oauth/sign-in-handler'
export { SignInExpired } from './oauth/sign-in-handler'

/**
 * RFC 9728 §3.1 builds a protected resource's metadata URL by inserting this segment between the
 * authority and the resource's own path. So whatever follows the prefix is the path of the
 * resource being asked about, and the path-less form asks about the bare origin.
 */
const PROTECTED_RESOURCE_METADATA = '/.well-known/oauth-protected-resource'

/**
 * Which resource a protected-resource metadata request is asking about, as a path, or null when
 * the request is not one of these at all. Both the bare prefix and the prefix with a trailing
 * slash name the origin itself, which is the '/' route.
 */
const metadataResourcePath = (pathname: string): string | null => {
	if (pathname === PROTECTED_RESOURCE_METADATA) return '/'
	if (!pathname.startsWith(`${PROTECTED_RESOURCE_METADATA}/`)) return null
	return pathname.slice(PROTECTED_RESOURCE_METADATA.length)
}

/**
 * The provider answers a protected-resource metadata request at every path under the well-known
 * prefix, deriving the `resource` it advertises from the path it was asked at — so
 * `/.well-known/oauth-protected-resource` advertises the bare origin whether or not an MCP
 * endpoint is mounted there. That is how a client configured with the '/mcp' URL ends up holding
 * a grant whose RFC 8707 resource is the origin: it discovered through the path-less document
 * and believed it. Nothing visibly breaks while requests still go to the configured URL, but the
 * token audience is wrong, and a client that treats the advertised `resource` as the endpoint is
 * pointed at a URL this worker 404s.
 *
 * So the metadata is scoped to the routes actually mounted, and this refuses every other path
 * under the prefix. Answering the path-less request with the canonical endpoint as its
 * `resource` is not open to us: RFC 9728 §3.3 requires the returned value to be identical to the
 * identifier the metadata URL was built from, and a client MUST NOT use a response where it is
 * not — so a conforming client would discard that document, and only the clients that caused
 * this would accept it. Refusing costs no discovery either, because the 401 from the endpoint
 * names the right document in `WWW-Authenticate`.
 *
 * The provider's own `resourceMetadata.resource` is not the lever. It is one static string
 * applied to both documents, so it cannot say "origin here, endpoint there", and it would have
 * to carry a hostname this package never sees — the origin is only known per request. And the
 * provider answers the well-known paths before any handler it is given, so the refusal has to
 * sit in front of its `fetch`.
 *
 * One dead end is accepted knowingly. The provider derives the 401's `resource_metadata`
 * pointer from the request pathname rather than the matched route, so an unauthenticated
 * request to a subpath like '/mcp/' is pointed at a document this refuses. Serving that
 * document anyway would advertise a resource the worker does not serve — the endpoint
 * exact-matches its route, so '/mcp/' 404s once authenticated — which is the defect this
 * exists to remove. The pointer misleads either way; refusing keeps the metadata honest.
 */
const refuseUnmountedMetadata = (
	request: Request,
	routes: readonly string[],
): Response | undefined => {
	// OPTIONS is the provider's to answer even on a refused path: a browser preflights the GET
	// (the MCP auth spec's MCP-Protocol-Version header is not safelisted), and a preflight must
	// succeed for the GET to be sent at all — refuse it and the client reads an opaque CORS
	// failure instead of the 404 the GET would have received.
	if (request.method === 'OPTIONS') return undefined
	const resourcePath = metadataResourcePath(new URL(request.url).pathname)
	if (resourcePath === null || routes.includes(resourcePath)) return undefined
	// The provider echoes the Origin on the documents it does serve, so the refusal echoes it
	// too: without that a browser client reads a CORS failure instead of the 404 the server
	// actually sent. The refusal must not outlive a config change that mounts the route, and the
	// echo varies by requester — so no-store, matching the provider's own error responses, and
	// Vary: Origin.
	const origin = request.headers.get('Origin')
	return new Response(`No MCP endpoint is served at ${resourcePath}`, {
		status: 404,
		headers: {
			'Cache-Control': 'no-store',
			Pragma: 'no-cache',
			Vary: 'Origin',
			...(origin === null ? {} : { 'Access-Control-Allow-Origin': origin }),
		},
	})
}

export interface McpWorkerOptions<TEnv extends SignInSecrets, C, P extends A, A = P> {
	/** Passed to `new McpServer(...)` — rebuilt per request, never hoisted, by construction. */
	server: { name: string; version: string; description?: string }
	toolCategories: Record<string, ToolDefinition<C>[]>
	/**
	 * How users sign in, e.g. `googleSignIn({ requireAllowedEmails: true })`. Required rather
	 * than defaulting to Google: a default would have to carry Google's env constraint through
	 * overloads, and the type errors those produce point nowhere near the cause. The factory infers
	 * `TEnv` and the props types from here.
	 */
	signIn: SignInAdapter<TEnv, P, A>
	/**
	 * Built fresh per request. Must be cheap: configuration only, no connections. `props` is what
	 * sign-in encrypted into the caller's access token: the signed-in user, plus the adapter's own
	 * props as `upstream`, so a client that acts as that user (rather than under one shared
	 * credential from `env`) reads it here. Typed as what an access token carries, which is the
	 * grant's props unless the adapter's `refresh` splits off a narrower `accessTokenUpstream`.
	 */
	createClient: (env: TEnv, props: GrantProps<A>) => C
	/** Where the raw ceilings config lives, e.g. `(env) => env.TOOL_CEILINGS`. */
	ceilingsFrom: (env: TEnv) => unknown
	/**
	 * The approval dialog's product identity. Top-level rather than on the adapter because consent
	 * is the shell's: every adapter shows the same dialog before its own sign-in begins.
	 */
	approvalDialog: { name: string; description?: string; logo?: string }
	/**
	 * Ninety days unless the deployment says otherwise. How long a refresh token lives is a
	 * risk-posture decision — the token is the only revocation there is for a server whose
	 * upstream identity is never re-checked — so the default is a moderate middle between the
	 * OAuth provider library's thirty days (a re-auth every month) and a deployment-argued
	 * year. State your own number when your deployment has its own argument —
	 * zendesk-mcp-cloudflare does, next to the year-long figure in its own index.ts.
	 */
	refreshTokenTTL?: number
	/**
	 * How long an MCP access token lives, in seconds, unless the adapter's `refresh` returns its own
	 * `accessTokenTTL` for that exchange. The provider library's default (one hour) unless set. An
	 * adapter whose tokens carry an upstream access token should return the per-exchange value
	 * rather than lean on this: the upstream token is issued before the MCP one, so a fixed number
	 * equal to the upstream's lifetime lets the MCP token outlive it.
	 */
	accessTokenTTL?: number
	/**
	 * Which path the MCP endpoint answers on. Default '/mcp'. Whatever is passed reaches two
	 * places that must agree — the `apiHandlers` key on the OAuth provider and
	 * `createMcpHandler`'s own exact route match — because a route half-applied 404s the endpoint.
	 *
	 * An array mounts the same endpoint on several paths at once. The usual reason is a dedicated
	 * mcp.* subdomain, where the '/mcp' suffix is redundant: `['/mcp', '/']` keeps the canonical
	 * path working while also answering at the bare subdomain root, so a client can be pointed at
	 * the subdomain itself. The provider matches '/' exactly rather than as a prefix, so a root
	 * mount does not shadow '/authorize', '/token', '/register' or the OAuth metadata.
	 *
	 * One caveat, established by testing against the live product: a bare root works for clients
	 * you drive yourself — mcp-remote, the Inspector, an SDK client — but not for Claude's hosted
	 * connector. That connector derives the OAuth resource from the exact URL it is given, so a
	 * bare-origin URL ('https://host', no path) yields a bare-origin resource; the connector runs
	 * the whole OAuth exchange and then does not open an MCP session against it. Redirecting '/' to
	 * '/mcp' does not rescue it either — the connector follows the redirect but still keys the
	 * resource off the URL that was entered. So the bare root is a convenience for clients you
	 * control; a Claude connector has to be given the '/mcp' URL, and no server-side setting
	 * changes that. Prefer a single '/mcp' route unless a self-driven client actually needs the
	 * root alias.
	 */
	route?: string | string[]
	/**
	 * Passed through to `createMcpHandler`. A request with no Origin header always passes, so
	 * this only decides which browsers may call the endpoint — the default permits localhost
	 * plus the worker's own workers.dev hostname, and a custom domain therefore allows
	 * localhost and nothing else. Widen it one hostname at a time, never with a wildcard.
	 */
	allowedOriginHostnames?: string[]
	/**
	 * Five minutes on `tools/list` unless the deployment says otherwise. The TTL is the only
	 * bound on staleness there is, because nothing here can tell a client the list has
	 * changed — so read the number as an answer to "how long may a client go on offering a
	 * tool we have removed" before raising it. `private` because the only benefit available
	 * is a client not re-fetching its own list.
	 */
	cacheHints?: McpServerOptions['cacheHints']
	/**
	 * Four hundred days, and it exists only to stay out of the way of the grant. A grant is
	 * swept once the client it was issued against is gone, and this TTL is stamped at
	 * registration and never rolls forward on use, so whichever of the two is shorter is what
	 * actually bounds a session. Left at the library's ninety-day default it would end every
	 * session at ninety days no matter what the grant said — the same outage, arriving from
	 * the side nobody was looking at.
	 *
	 * The four hundred is sized over the longest grant a deployment argues, not this
	 * package's ninety-day default: zendesk-mcp-cloudflare runs a year-long grant, and the
	 * month of headroom above it is sized to how clients are actually minted rather than to
	 * anything in the spec — a connector registers a fresh client each time it connects, so a
	 * client and the grant issued against it are minutes apart in practice. It would not
	 * cover a client reused for a new grant much later, which is worth re-deriving rather
	 * than assuming if a client ever starts being long-lived.
	 */
	clientRegistrationTTL?: number
	/**
	 * Passed to `new McpServer(...)` alongside the server info, e.g. `instructions` or `logger`.
	 * `cacheHints` has its own option above.
	 *
	 * `maxToolInputElements` defaults to 10,000 where the SDK leaves it unlimited
	 * (GHSA-46jr-4wx8-v453). Validation allocates for every array element and object member it
	 * refuses, about 600 bytes each when measured, so with no limit one request well inside the 4 MiB
	 * body limit can spend a Worker's 128 MB. 10,000 holds that to a few megabytes and is far above
	 * any argument list a model writes for a tool. Raise it for a tool that takes bulk input;
	 * `Infinity` turns it off.
	 */
	serverOptions?: Omit<McpServerOptions, 'cacheHints'>
	/**
	 * Passed to `createMcpHandler`, e.g. `maxRequestBodySize` or `onerror`. The route and the origin
	 * allowlist have their own options above (the allowlist's type there refuses a wildcard), and the
	 * auth context is always the grant's props. One overlap remains: while `allowedOriginHostnames`
	 * is unset, a `corsOptions.origin` here also joins the default origin allowlist.
	 *
	 * `maxRequestBodySize` bounds what a request can make the Worker read only with
	 * `legacy: 'reject'`. On the default, `agents` first reads and parses every POST body up to the
	 * SDK's 4 MiB default to tell whether it is a 2025-era request, and serves those through a
	 * compatibility lane of its own with the same 4 MiB default; this limit then refuses an
	 * oversized 2026-07-28 request only after it was read. `legacy: 'reject'` skips that read and
	 * closes the lane, refusing 2025-era clients. `maxToolInputElements` sits on the server, so it
	 * covers both.
	 */
	handlerOptions?: Omit<CreateMcpHandlerOptions, 'allowedOriginHostnames' | 'authContext' | 'route'>
}

/**
 * Builds the whole Worker: the OAuth provider around a streamable-HTTP MCP endpoint, with
 * per-group tool ceilings resolved from config on every request. Returns the instance to
 * `export default`.
 *
 * Two invariants live in here so that no consumer can reconstruct them wrongly, because both
 * fail silently under local testing and loudly under load:
 *
 * - The `McpServer` and the client are rebuilt for every request, inside the handler where
 *   nobody can hoist them. A shared instance answers sequential requests perfectly correctly;
 *   it comes apart only under concurrency, where the SDK refuses the overlapping request with a
 *   500 that only `onerror` hears about, and on the 2025-era lane of `agents` 0.20 the refusal
 *   also closes the instance, failing the request it was already serving.
 *
 * - The withheld-tools announcement runs once per isolate, from inside `fetch`, because the
 *   ceilings come from `env` and module scope never sees `env` on Workers. The factory is
 *   called once at the consumer's module scope, so this closure's lifetime is the isolate's.
 *   Two first requests racing can double-log; that is benign and not worth a lock.
 */
export const createMcpWorker = <TEnv extends SignInSecrets, C, P extends A, A = P>(
	options: McpWorkerOptions<TEnv, C, P, A>,
): OAuthProvider<TEnv> => {
	let announced = false

	// Normalized to an array and sorted most-specific-first. The OAuth provider returns the first
	// apiHandler whose route prefix-matches (every route but '/', which it matches exactly), so a
	// shorter route offered ahead of a longer path it prefixes would shadow it — the request would
	// land on the prefix's handler and its inner exact-match would 404 the longer path. Longest
	// first prevents that; '/' never shadows anything, so it simply sorts last. `.slice()` keeps
	// the sort from mutating a caller's array.
	const routes = (Array.isArray(options.route) ? options.route : [options.route ?? '/mcp'])
		.slice()
		.sort((a, b) => b.length - a.length)
	if (routes.length === 0) {
		throw new TypeError('route must include at least one path')
	}
	// The SDK checks this too, but inside the per-request server, where a bad value would answer
	// every request with a 500 rather than fail the deploy.
	const maxToolInputElements = options.serverOptions?.maxToolInputElements ?? 10_000
	if (!(maxToolInputElements >= 1)) {
		throw new RangeError('maxToolInputElements must be at least 1, or Infinity')
	}
	// The Omit on handlerOptions is only a type, so a cast could still hand the handler a wildcard
	// allowlist or an auth context other than the grant's. Dropped here so neither can arrive, and
	// the allowlist set only when given, so unset keeps `agents`' default. The route is per handler.
	const {
		allowedOriginHostnames: _allowedOriginHostnames,
		authContext: _authContext,
		...passedHandlerOptions
	} = (options.handlerOptions ?? {}) as CreateMcpHandlerOptions
	const handlerOptions: CreateMcpHandlerOptions = {
		...passedHandlerOptions,
		...(options.allowedOriginHostnames !== undefined
			? { allowedOriginHostnames: options.allowedOriginHostnames }
			: {}),
	}
	// Checked here for the same reason as the limit above: the handler is built per request too.
	const { maxRequestBodySize } = handlerOptions
	if (
		maxRequestBodySize !== undefined &&
		!(Number.isFinite(maxRequestBodySize) && maxRequestBodySize > 0)
	) {
		throw new RangeError('maxRequestBodySize must be a positive, finite number of bytes')
	}
	const serverOptions: McpServerOptions = {
		...options.serverOptions,
		maxToolInputElements,
		cacheHints: options.cacheHints ?? {
			'tools/list': { ttlMs: 300_000, cacheScope: 'private' },
		},
	}

	const createServer = (
		env: TEnv,
		props: GrantProps<A>,
		ceilings: ResolvedCeilings['ceilings'],
	) => {
		const server = new McpServer(options.server, serverOptions)

		registerAllTools(server, options.createClient(env, props), options.toolCategories, ceilings)

		return server
	}

	/**
	 * The wrapper is not ceremony. `OAuthProvider` calls `fetch(request, env, ctx)` while the
	 * handler's own `fetch` takes `(request, options)`, so passing the handler straight through
	 * would land `env` in the options argument. Calling the handler itself, which does take the
	 * three, is what keeps `ctx.props` reaching `getMcpAuthContext()` inside a tool.
	 */
	const makeMcpHandler = (handlerRoute: string) => ({
		fetch: (request: Request, env: TEnv, ctx: ExecutionContext): Promise<Response> => {
			// Resolved once per request, like the server itself — it is a small parse of a small
			// object, and per-request is what keeps a config-only deploy taking effect without a
			// special path. Malformed or missing config fails closed to read on every group.
			const resolved = resolveCeilings(
				options.ceilingsFrom(env),
				Object.keys(options.toolCategories),
			)

			// The refusal is logged on every request it affects, not once behind the flag below:
			// failing closed is otherwise invisible, and one line per affected request is the
			// representative loudness for a config that is broken right now.
			if (resolved.error) {
				console.error(`TOOL_CEILINGS refused (${resolved.error}); every group falls closed to read`)
			}

			if (!announced) {
				announced = true
				announceWithheldTools(options.toolCategories, resolved)
			}

			// A grant written before props were an envelope (or by anything other than the shell)
			// cannot build a client, and a tool reading `props.user` off it would throw mid-call. An
			// invalid_token 401 is the answer a client acts on: it drops the token and signs in
			// again, which is the one-time cost of the envelope arriving.
			if (!isGrantProps(ctx.props)) {
				return Promise.resolve(
					Response.json(
						{ error: 'invalid_token' },
						{ headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' }, status: 401 },
					),
				)
			}
			// The provider types props as unknown because it can't know what sign-in wrote. Past the
			// envelope check the shell wrote the envelope, and the upstream half is the adapter's own:
			// sign-in's props or the `accessTokenUpstream` its `refresh` split off, both an `A`.
			const props = ctx.props as GrantProps<A>

			return createMcpHandler(() => createServer(env, props, resolved.ceilings), {
				...handlerOptions,
				route: handlerRoute,
			})(request, env, ctx)
		},
	})

	/**
	 * The env of the requests this isolate answers, for the token exchange. The provider calls
	 * `tokenExchangeCallback` with the grant and nothing of the request, so an adapter's `refresh`
	 * could not otherwise reach its config. Read from a closure rather than threaded through,
	 * because the provider is built once and its options are fixed.
	 *
	 * Sound because an isolate runs one version of one Worker, so every request it answers carries
	 * the same bindings: a concurrent request overwriting this writes an equivalent env. It is the
	 * same per-isolate lifetime the announcement flag above relies on.
	 */
	let isolateEnv: TEnv | undefined

	const providerOptions: OAuthProviderOptions<TEnv> = {
		apiHandlers: Object.fromEntries(routes.map((r) => [r, makeMcpHandler(r)])),
		authorizeEndpoint: '/authorize',
		clientRegistrationEndpoint: '/register',
		defaultHandler: createSignInHandler(options.signIn, { approvalDialog: options.approvalDialog }),
		clientRegistrationTTL: options.clientRegistrationTTL ?? 34_560_000,
		refreshTokenTTL: options.refreshTokenTTL ?? 7_776_000,
		...(options.accessTokenTTL !== undefined ? { accessTokenTTL: options.accessTokenTTL } : {}),
		tokenEndpoint: '/token',
		tokenExchangeCallback: createTokenExchange(options.signIn, {
			env: () => {
				if (isolateEnv !== undefined) return isolateEnv
				// Unreachable while the fetch override below is in place: every request records its env
				// before the provider sees it. Refused rather than run without config.
				console.error('Token exchange ran before any request recorded an env')
				throw new OAuthError('server_error', {
					description: 'Token issuance is unavailable',
					statusCode: 500,
				})
			},
			revokeGrant: (env, grantId, userId) =>
				getOAuthApi(providerOptions, env).revokeGrant(grantId, userId),
		}),
	}
	const provider = new OAuthProvider(providerOptions)

	// Still the provider instance, not a wrapper around it, so a consumer keeps everything else on
	// it (`purgeExpiredData` from a scheduled handler, for one). Only `fetch` changes: it records
	// the env before the provider answers, the token endpoint included, and refuses metadata for a
	// route this worker does not mount.
	provider.fetch = (request, env, ctx) => {
		isolateEnv = env
		const refusal = refuseUnmountedMetadata(request, routes)
		if (refusal) return Promise.resolve(refusal)
		return OAuthProvider.prototype.fetch.call(provider, request, env, ctx)
	}

	return provider
}
