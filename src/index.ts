import OAuthProvider, {
	type OAuthProviderOptions,
	type PurgeOptions,
	type PurgeResult,
} from '@cloudflare/workers-oauth-provider'
import { type Implementation, McpServer, type McpServerOptions } from '@modelcontextprotocol/server'
import { createMcpHandler, type CreateMcpHandlerOptions } from 'agents/mcp/server'
import { consentLogo, faviconResponder } from './server-icons'
import type { ConsentServer } from './oauth/consent-page'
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
	SignInBeginInput,
	SignInContext,
	SignInGrant,
	SignInIdentity,
	SignInRefreshInput,
	SignInRefreshResult,
	SignInRefusal,
	SignInRetry,
	SignInSecrets,
	SignInStep,
	SignInStepInput,
} from './oauth/sign-in-handler'
export { SignInExpired } from './oauth/sign-in-handler'

// And the consent page's configuration, which every deployment's `approvalDialog` is.
export type {
	ConsentChoice,
	ConsentColors,
	ConsentPermission,
	ConsentServer,
	ConsentTheme,
} from './oauth/consent-page'
export { KNOWN_CLIENTS } from './oauth/client-icons'
export type { KnownClient } from './oauth/client-icons'

export interface McpWorkerOptions<TEnv extends SignInSecrets, C, P extends A, A = P> {
	/**
	 * Passed to `new McpServer(...)` — rebuilt per request, never hoisted, by construction — and
	 * announced as `serverInfo`, so `title`, `websiteUrl` and `icons` reach clients that show them.
	 * A raster `data:` URL among `icons` is also served at `/favicon.ico`, and the consent page
	 * takes its name, logo and link from here unless `approvalDialog` sets its own; the README says which.
	 */
	server: Implementation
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
	 * What the approval dialog lists and how it looks; see `ConsentServer`. Its `name` defaults to
	 * `server.title ?? server.name` and its `logo` to one of `server.icons`, and its `website` to
	 * `server.websiteUrl`, so a deployment states its identity once (a remote icon is then loaded by
	 * the page, as a remote `logo` would be); set any of them here to show something else, or
	 * `logo: ''` for the name's initial and `website: ''` for no link. Top-level rather than on the adapter because consent is the shell's: every adapter
	 * shows the same dialog before its own sign-in begins.
	 */
	approvalDialog?: Omit<ConsentServer, 'name'> & { name?: string }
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
	 * Which path the MCP endpoint answers on. Default '/mcp'. Whatever is passed reaches three
	 * places that must agree: the `apiHandlers` key on the OAuth provider, `createMcpHandler`'s own
	 * exact route match, and the OAuth resource, which is the request's origin followed by this
	 * path. A route half-applied 404s the endpoint.
	 *
	 * The resource is every token's audience, and the provider compares it exactly, so changing the
	 * route of a live deployment signs every user out: their grants carry the old path.
	 *
	 * Keep '/mcp' rather than mounting the bare root on a dedicated mcp.* subdomain. Claude's
	 * hosted connector, tested against the live product, derives the OAuth resource from the exact
	 * URL it is given; given a bare-origin URL it runs the whole OAuth exchange and then does not
	 * open an MCP session, and redirecting '/' to '/mcp' does not rescue it. Clients you drive
	 * yourself (mcp-remote, the Inspector, an SDK client) work at either.
	 */
	route?: string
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
 * What `createMcpWorker` returns, to `export default`: the Worker's `fetch`, plus the provider's
 * KV sweep for a scheduled handler.
 */
export interface McpWorker<TEnv> {
	fetch(request: Request, env: TEnv, ctx: ExecutionContext): Promise<Response>
	/**
	 * Sweeps expired and orphaned grants and tokens from `OAUTH_KV`, one batch per call. Returns a
	 * `cursor` until the sweep is done; pass it back as `options.cursor` on the next call, or every
	 * call re-checks the same first batch.
	 */
	purgeExpiredData(env: TEnv, options?: PurgeOptions): Promise<PurgeResult>
}

/** How many hostnames' providers one isolate keeps; see the cache in `createMcpWorker`. */
const MAX_PROVIDERS = 16

/** The hosts the provider allows an `http` resource on: `localhost`, `127.0.0.0/8` and `::1`. */
const isLoopback = (hostname: string): boolean =>
	hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname)

/**
 * Builds the whole Worker: the OAuth provider around a streamable-HTTP MCP endpoint, with
 * per-group tool ceilings resolved from config on every request. Returns the worker to
 * `export default`.
 *
 * Two invariants live in here so that no consumer can reconstruct them wrongly, because both
 * fail silently under local testing and loudly under load:
 *
 * - The `McpServer` and the client are rebuilt for every request, inside the handler where
 *   nobody can hoist them. A shared instance answers sequential requests perfectly correctly;
 *   it comes apart only under concurrency, where the SDK refuses the overlapping request with a
 *   500 that only `onerror` hears about.
 *
 * - The withheld-tools announcement runs once per isolate, from inside `fetch`, because the
 *   ceilings come from `env` and module scope never sees `env` on Workers. The factory is
 *   called once at the consumer's module scope, so this closure's lifetime is the isolate's.
 *   Two first requests racing can double-log; that is benign and not worth a lock.
 */
export const createMcpWorker = <TEnv extends SignInSecrets, C, P extends A, A = P>(
	options: McpWorkerOptions<TEnv, C, P, A>,
): McpWorker<TEnv> => {
	let announced = false

	const route = options.route ?? '/mcp'
	// The resource is built by appending the route to an origin, so a route without its leading
	// slash would name another host entirely.
	if (!route.startsWith('/')) {
		throw new TypeError("route must be a path starting with '/'")
	}
	// The SDK checks this too, but inside the per-request server, where a bad value would answer
	// every request with a 500 rather than fail the deploy.
	const maxToolInputElements = options.serverOptions?.maxToolInputElements ?? 10_000
	if (!(maxToolInputElements >= 1)) {
		throw new RangeError('maxToolInputElements must be at least 1, or Infinity')
	}
	// The Omit on handlerOptions is only a type, so a cast could still hand the handler a wildcard
	// allowlist or an auth context other than the grant's. Dropped here so neither can arrive, and
	// the allowlist set only when given, so unset keeps `agents`' default. The route is added below.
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
	const mcpHandler = {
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
				route,
			})(request, env, ctx)
		},
	}

	const providerOptions: Omit<OAuthProviderOptions<TEnv>, 'resourceMetadata'> = {
		apiHandlers: { [route]: mcpHandler },
		authorizeEndpoint: '/authorize',
		clientRegistrationEndpoint: '/register',
		defaultHandler: createSignInHandler(options.signIn, {
			approvalDialog: {
				...options.approvalDialog,
				name: options.approvalDialog?.name ?? options.server.title ?? options.server.name,
				logo: options.approvalDialog?.logo ?? consentLogo(options.server.icons),
				website: options.approvalDialog?.website ?? options.server.websiteUrl,
			},
		}),
		clientRegistrationTTL: options.clientRegistrationTTL ?? 34_560_000,
		refreshTokenTTL: options.refreshTokenTTL ?? 7_776_000,
		...(options.accessTokenTTL !== undefined ? { accessTokenTTL: options.accessTokenTTL } : {}),
		tokenEndpoint: '/token',
		tokenExchangeCallback: createTokenExchange(options.signIn),
	}
	const providerFor = (resource: string) =>
		new OAuthProvider<TEnv>({ ...providerOptions, resourceMetadata: { resource } })

	/**
	 * The sweep's provider. `purgeExpiredData` lists and deletes `grant:` and `token:` keys in
	 * `OAUTH_KV` and never reads the resource, so a fixed loopback one serves every hostname's
	 * records; loopback because it is the one `http` resource the provider accepts. Built here
	 * rather than on first use so the provider's construction checks (lifetimes under 60
	 * seconds, for one) fail the deploy instead of every request.
	 */
	const sweeper = providerFor(`http://localhost${route}`)

	/**
	 * One provider per origin, because the provider takes its canonical resource (every token's
	 * audience) at construction, and the hostname is only known per request. `${origin}${route}`
	 * is byte-for-byte what 0.x advertised to a client connecting at that hostname's route, which
	 * is what the grants already in KV carry, so nobody is signed out; the provider compares
	 * audiences exactly, so a trailing slash here would sign everyone out. Cached for the
	 * isolate's lifetime, like the announcement flag. A wildcard route lets a caller invent
	 * hostnames, so the cache holds `MAX_PROVIDERS` and drops the oldest past that: an evicted
	 * hostname costs a rebuild, never a wrong answer.
	 */
	const providers = new Map<string, OAuthProvider<TEnv>>()

	const favicon = faviconResponder(options.server.icons)

	return {
		fetch: (request, env, ctx) => {
			const url = new URL(request.url)
			// The provider accepts an `http` resource only on a loopback host, so `wrangler dev`
			// works and a plain-http request to a real hostname would fail construction on every
			// request. Send it to https, where its resource is the one its grants carry.
			if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
				url.protocol = 'https:'
				return Promise.resolve(Response.redirect(url.toString(), 308))
			}
			// Answered here rather than by a provider: an icon is public and per-Worker, not per-origin.
			if (favicon && url.pathname === '/favicon.ico') return Promise.resolve(favicon())
			const { origin } = url
			let provider = providers.get(origin)
			if (provider === undefined) {
				provider = providerFor(`${origin}${route}`)
				if (providers.size >= MAX_PROVIDERS) providers.delete(providers.keys().next().value!)
				providers.set(origin, provider)
			}
			// A shallow copy per request, because the provider attaches its helpers to `env` only
			// when `OAUTH_PROVIDER` is unset, and Workers hands an isolate's requests one `env`
			// object: the first hostname's helpers, bound to its resource, would serve every other
			// hostname's sign-in.
			return provider.fetch(request, { ...env }, ctx)
		},
		purgeExpiredData: (env, purgeOptions) => sweeper.purgeExpiredData(env, purgeOptions),
	}
}
