/**
 * The factory's job is wiring, so what these pin is the wiring's two silent invariants — a
 * fresh server and client per request, the ceilings announcement once per isolate — plus the
 * defaults and pass-throughs a consumer's one config call relies on. The OAuth provider and
 * the MCP handler are mocked at the module seam: what they do is theirs to test, and what
 * this file asserts is exactly what they were handed.
 */

import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import OAuthProvider, { getOAuthApi } from '@cloudflare/workers-oauth-provider'
import { type CallToolResult, InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { createMcpHandler } from 'agents/mcp/server'
import { z } from 'zod'
import {
	createMcpWorker,
	googleSignIn,
	type McpWorkerOptions,
	type SignInAdapter,
	SignInExpired,
} from './index'
import { toolFactory } from './registry/tool-registry'

// The factory calls the provider's prototype `fetch` behind its own override, so the mock carries
// one, set fresh in beforeEach. Its response is identifiable by its body, which is how the
// metadata tests below tell a request the factory passed through from one it answered itself.
vi.mock('@cloudflare/workers-oauth-provider', () => ({
	default: vi.fn(),
	getOAuthApi: vi.fn(),
	OAuthError: class extends Error {
		constructor(readonly code: string) {
			super(code)
		}
	},
}))
vi.mock('agents/mcp/server', () => ({ createMcpHandler: vi.fn() }))
// A spy that still builds the real server, so a test can read what the factory handed the
// constructor and also call a tool on the server it got.
vi.mock('@modelcontextprotocol/server', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@modelcontextprotocol/server')>()
	return {
		...actual,
		McpServer: vi.fn(function (...args: ConstructorParameters<typeof actual.McpServer>) {
			return new actual.McpServer(...args)
		}),
	}
})

type StubClient = { readonly kind: 'stub' }

interface StubEnv {
	COOKIE_ENCRYPTION_KEY: string
	GOOGLE_CLIENT_ID: string
	GOOGLE_CLIENT_SECRET: string
	TOOL_CEILINGS?: unknown
}

const env: StubEnv = {
	COOKIE_ENCRYPTION_KEY: 'key',
	GOOGLE_CLIENT_ID: 'id',
	GOOGLE_CLIENT_SECRET: 'secret',
	TOOL_CEILINGS: { widgets: 'read' },
}

const createTool = toolFactory<StubClient>()

const toolCategories = {
	widgets: [createTool('list_widgets', 'read', 'List widgets', {}, async () => ({}))],
}

type StubProps = { name?: string; email: string; accessToken: string }

type StubOptions = McpWorkerOptions<StubEnv, StubClient, StubProps>

const workerOptions = (over: Partial<StubOptions> = {}): StubOptions => ({
	server: { name: 'Widget Server', version: '1.0.0' },
	toolCategories,
	signIn: googleSignIn(),
	createClient: vi.fn(() => ({ kind: 'stub' as const })),
	ceilingsFrom: (e) => e.TOOL_CEILINGS,
	approvalDialog: { name: 'Widget MCP' },
	...over,
})

const providerMock = vi.mocked(OAuthProvider)
const handlerMock = vi.mocked(createMcpHandler)
const serverMock = vi.mocked(McpServer)

/** The config object the factory handed the OAuth provider. */
const providerConfig = () =>
	providerMock.mock.calls[0][0] as unknown as Record<string, unknown> & {
		apiHandlers: Record<
			string,
			{ fetch: (request: Request, env: StubEnv, ctx: ExecutionContext) => Promise<Response> }
		>
	}

/** The options the factory handed `new McpServer` for its first request. */
const serverOptionsGiven = () => serverMock.mock.calls[0][1]

/** The options the factory handed `createMcpHandler` for its first request. */
const handlerOptionsGiven = () =>
	(handlerMock.mock.calls[0] as unknown as [unknown, Record<string, unknown>])[1]

/** Every server the per-request factory built, in order. */
let servers: McpServer[]

/** What the sign-in shell writes onto every grant. */
const grantProps = {
	user: { id: 'google-user-1', label: 'Ada' },
	upstream: { name: 'Ada', email: 'ada@example.com', accessToken: 'token' },
}

const fetchOnce = (route = '/mcp', props: unknown = grantProps) =>
	providerConfig().apiHandlers[route].fetch(new Request(`http://localhost${route}`), env, {
		props,
	} as unknown as ExecutionContext)

beforeEach(() => {
	// restoreMocks in vitest.config.ts does not reach mocks created inside a vi.mock factory,
	// so their call history would accumulate across tests and providerConfig() would read the
	// first test's config forever. Cleared by hand for that reason, and the prototype fetch
	// replaced so no test's delegation leaks into the next.
	providerMock.mockClear()
	providerMock.prototype.fetch = vi.fn(async () => new Response('delegated'))
	handlerMock.mockClear()
	serverMock.mockClear()
	servers = []
	// The mock plays the one part of the real handler this file depends on: it invokes the
	// server factory once per call, the way the real one builds a server per request.
	handlerMock.mockImplementation(((serverFactory: () => McpServer) => {
		servers.push(serverFactory())
		return vi.fn(async () => new Response(null))
	}) as unknown as typeof createMcpHandler)
	vi.spyOn(console, 'log').mockImplementation(() => {})
	vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('per-request construction', () => {
	it('builds a fresh server and a fresh client for every request', async () => {
		const options = workerOptions()
		createMcpWorker(options)

		await fetchOnce()
		await fetchOnce()

		expect(servers).toHaveLength(2)
		expect(servers[0]).not.toBe(servers[1])
		expect(options.createClient).toHaveBeenCalledTimes(2)
	})

	it("hands createClient the signed-in user's props", async () => {
		const options = workerOptions()
		createMcpWorker(options)

		await fetchOnce()

		expect(options.createClient).toHaveBeenCalledWith(env, grantProps)
	})

	// Grants issued before props became an envelope carry the bare upstream props. A client built
	// from one would read `props.user` as undefined mid-call; a 401 makes the client sign in again.
	it.each([
		['a grant written before the envelope', grantProps.upstream],
		['null props', null],
		['a user without an id', { user: { label: 'Ada' }, upstream: {} }],
		['no upstream', { user: { id: 'u', label: 'Ada' } }],
	])('answers invalid_token for %s, building nothing', async (_label, props) => {
		const options = workerOptions()
		createMcpWorker(options)

		const response = await fetchOnce('/mcp', props)

		expect(response.status).toBe(401)
		expect(response.headers.get('WWW-Authenticate')).toBe('Bearer error="invalid_token"')
		expect(options.createClient).not.toHaveBeenCalled()
		expect(servers).toHaveLength(0)
	})
})

describe('the ceilings on the request path', () => {
	it('announces them once per isolate, not once per request', async () => {
		createMcpWorker(workerOptions())

		await fetchOnce()
		await fetchOnce()

		const announcements = vi
			.mocked(console.log)
			.mock.calls.filter(([line]) => String(line).includes('Tool ceilings'))
		expect(announcements).toHaveLength(1)
	})

	it('logs a refused config on every request it affects', async () => {
		createMcpWorker(workerOptions({ ceilingsFrom: () => undefined }))

		await fetchOnce()
		await fetchOnce()

		const refusals = vi
			.mocked(console.error)
			.mock.calls.filter(([line]) => String(line).includes('falls closed to read'))
		expect(refusals).toHaveLength(2)
	})
})

// An adapter whose refresh keeps the upstream refresh token on the grant hands tools a narrower
// shape, and createClient must be typed against that rather than the grant's.
describe('an adapter that splits its access tokens', () => {
	type Grant = { accessToken: string; refreshToken: string }
	type Token = { accessToken: string }

	it('types createClient against what an access token carries', () => {
		const signIn: SignInAdapter<StubEnv, Grant, Token> = {
			begin: () => ({ redirect: 'https://upstream.example.com' }),
			steps: [],
			refresh: ({ upstream }) => ({ accessTokenUpstream: { accessToken: upstream.accessToken } }),
		}

		createMcpWorker({
			server: { name: 'Widget Server', version: '1.0.0' },
			toolCategories,
			signIn,
			createClient: (_env, props) => {
				expectTypeOf(props.upstream).toEqualTypeOf<Token>()
				return { kind: 'stub' as const }
			},
			ceilingsFrom: (e) => e.TOOL_CEILINGS,
			approvalDialog: { name: 'Widget MCP' },
		})
	})

	it('refuses a token shape the grant does not satisfy', () => {
		// An access token issued without a split carries the grant's props, so they must fit `A`.
		// @ts-expect-error Grant has no `scope`
		expectTypeOf<SignInAdapter<StubEnv, Grant, { scope: string }>>().not.toBeNever()
	})
})

describe('the provider config', () => {
	it('passes accessTokenTTL through only when it is set', () => {
		createMcpWorker(workerOptions())
		expect('accessTokenTTL' in providerConfig()).toBe(false)

		providerMock.mockClear()
		createMcpWorker(workerOptions({ accessTokenTTL: 900 }))
		expect(providerConfig().accessTokenTTL).toBe(900)
	})

	// The provider hands the callback the grant and nothing of the request, so the env an adapter's
	// refresh reads has to come from the factory's fetch. These pin that a request records it and
	// that a revoke reaches the provider's own helpers with it.
	describe('the env a refresh sees', () => {
		const grantOptions = {
			grantType: 'refresh_token',
			clientId: 'client-1',
			userId: 'user-1',
			grantId: 'grant-1',
			scope: [],
			requestedScope: [],
			props: { user: { id: 'user-1', label: 'Ada' }, upstream: { session: 'old' } },
		}

		const workerWithRefresh = (refresh: (input: unknown) => unknown) => {
			const worker = createMcpWorker(
				workerOptions({ signIn: { ...googleSignIn(), refresh } as never }),
			)
			const exchange = providerConfig().tokenExchangeCallback as (o: unknown) => Promise<unknown>
			return { worker, exchange }
		}

		it('is the env of the request the provider was handed', async () => {
			const refresh = vi.fn(() => ({ upstream: { session: 'new' } }))
			const { worker, exchange } = workerWithRefresh(refresh)

			await worker.fetch(new Request('http://localhost/token'), env, {} as ExecutionContext)
			const result = await exchange(grantOptions)

			expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ env }))
			expect(result).toEqual({
				newProps: { user: { id: 'user-1', label: 'Ada' }, upstream: { session: 'new' } },
			})
		})

		it("hands the provider a refresh's own accessTokenTTL over the worker's", async () => {
			const worker = createMcpWorker(
				workerOptions({
					accessTokenTTL: 3_600,
					signIn: { ...googleSignIn(), refresh: () => ({ accessTokenTTL: 900 }) } as never,
				}),
			)
			const exchange = providerConfig().tokenExchangeCallback as (o: unknown) => Promise<unknown>

			await worker.fetch(new Request('http://localhost/token'), env, {} as ExecutionContext)

			expect(providerConfig().accessTokenTTL).toBe(3_600)
			await expect(exchange(grantOptions)).resolves.toMatchObject({ accessTokenTTL: 900 })
		})

		it('refuses a refresh with server_error before any request has recorded one', async () => {
			vi.spyOn(console, 'error').mockImplementation(() => {})
			const refresh = vi.fn()
			const { exchange } = workerWithRefresh(refresh)

			await expect(exchange(grantOptions)).rejects.toThrow('server_error')
			expect(refresh).not.toHaveBeenCalled()
		})

		it('revokes an ended grant through the provider helpers', async () => {
			const revokeGrant = vi.fn(async () => {})
			vi.mocked(getOAuthApi).mockReturnValue({ revokeGrant } as never)
			vi.spyOn(console, 'warn').mockImplementation(() => {})
			const { worker, exchange } = workerWithRefresh(() => {
				throw new SignInExpired()
			})

			await worker.fetch(new Request('http://localhost/token'), env, {} as ExecutionContext)
			await expect(exchange(grantOptions)).rejects.toThrow('invalid_grant')

			expect(getOAuthApi).toHaveBeenCalledWith(providerConfig(), env)
			expect(revokeGrant).toHaveBeenCalledWith('grant-1', 'user-1')
		})
	})

	it('defaults the TTLs and the route the way the docs say', () => {
		createMcpWorker(workerOptions())

		const config = providerConfig()
		expect(config.refreshTokenTTL).toBe(7_776_000)
		expect(config.clientRegistrationTTL).toBe(34_560_000)
		expect(Object.keys(config.apiHandlers)).toEqual(['/mcp'])
		expect(config.authorizeEndpoint).toBe('/authorize')
		expect(config.clientRegistrationEndpoint).toBe('/register')
		expect(config.tokenEndpoint).toBe('/token')
	})

	it('lets a deployment state its own TTLs', () => {
		createMcpWorker(
			workerOptions({
				refreshTokenTTL: 31_536_000,
				clientRegistrationTTL: 1_000,
				cacheHints: { 'tools/list': { ttlMs: 60_000, cacheScope: 'private' } },
			}),
		)

		const config = providerConfig()
		expect(config.refreshTokenTTL).toBe(31_536_000)
		expect(config.clientRegistrationTTL).toBe(1_000)
	})

	it('hands the provider a default handler that answers fetch', () => {
		createMcpWorker(workerOptions())

		const handler = providerConfig().defaultHandler as { fetch?: unknown }
		expect(typeof handler.fetch).toBe('function')
	})
})

// Compile-time only: the adapter carries the env it reads, and the factory infers one env type
// that has to satisfy both the adapter and the consumer's own functions, so an Env missing the
// adapter's secrets is a type error at the call site rather than an undefined secret at sign-in.
describe('the env the adapter needs', () => {
	it('is enforced by the type of signIn', () => {
		// A consumer's real Env: its own secret, and no Google ones.
		interface EnvWithoutGoogle {
			COOKIE_ENCRYPTION_KEY: string
			WIDGET_TOKEN: string
		}
		const createClient = (env: EnvWithoutGoogle) => ({
			kind: 'stub' as const,
			token: env.WIDGET_TOKEN,
		})

		const build = () =>
			createMcpWorker({
				server: { name: 'Widget Server', version: '1.0.0' },
				toolCategories,
				signIn: googleSignIn(),
				// @ts-expect-error the env googleSignIn reads lacks WIDGET_TOKEN, and this Env lacks the Google secrets
				createClient,
				ceilingsFrom: () => undefined,
				approvalDialog: { name: 'Widget MCP' },
			})

		expect(typeof build).toBe('function')
	})

	it('infers the env, client and props without type arguments', () => {
		createMcpWorker({
			server: { name: 'Widget Server', version: '1.0.0' },
			toolCategories,
			signIn: googleSignIn(),
			createClient: (_env: StubEnv, props) => {
				const email: string = props.upstream.email
				const id: string = props.user.id
				return { kind: 'stub' as const, email, id }
			},
			ceilingsFrom: (e) => e.TOOL_CEILINGS,
			approvalDialog: { name: 'Widget MCP' },
		})

		expect(providerMock).toHaveBeenCalledOnce()
	})
})

describe('the route and the origin allowlist', () => {
	// A route half-applied 404s the endpoint, so the same string has to reach both the
	// apiHandlers key and the handler's own route match.
	it('uses a custom route in both places it must agree with itself', async () => {
		createMcpWorker(workerOptions({ route: '/api/mcp' }))

		expect(Object.keys(providerConfig().apiHandlers)).toEqual(['/api/mcp'])

		await fetchOnce('/api/mcp')

		expect(handlerOptionsGiven().route).toBe('/api/mcp')
	})

	// A dedicated mcp.* subdomain makes the '/mcp' path redundant, so a deployment can mount the
	// endpoint at several paths at once — typically the canonical '/mcp' plus a bare '/' alias, so
	// the subdomain root is itself a working MCP endpoint. Each path needs its own apiHandlers key
	// and its own inner route, or the half it missed 404s.
	it('mounts an apiHandler at every route when given an array', () => {
		createMcpWorker(workerOptions({ route: ['/mcp', '/'] }))

		expect(Object.keys(providerConfig().apiHandlers)).toEqual(['/mcp', '/'])
	})

	it('hands each route its own inner route so the exact-match agrees', async () => {
		createMcpWorker(workerOptions({ route: ['/mcp', '/'] }))

		await fetchOnce('/')

		expect(handlerOptionsGiven().route).toBe('/')
	})

	it('rejects an empty route array rather than silently dropping the endpoint', () => {
		expect(() => createMcpWorker(workerOptions({ route: [] }))).toThrow(TypeError)
	})

	// The provider returns the first apiHandler whose route prefix-matches (every route but '/',
	// which it matches exactly), so a prefix offered before the longer path it prefixes would
	// shadow it — the request lands on the prefix's handler, whose inner exact-match then 404s
	// the longer path. Offering the more specific route first is what stops that.
	it('orders overlapping routes most-specific-first so a prefix cannot shadow', () => {
		createMcpWorker(workerOptions({ route: ['/mcp', '/mcp/tools'] }))

		expect(Object.keys(providerConfig().apiHandlers)).toEqual(['/mcp/tools', '/mcp'])
	})

	it('passes allowedOriginHostnames through when given', async () => {
		createMcpWorker(workerOptions({ allowedOriginHostnames: ['app.example.com'] }))

		await fetchOnce()

		expect(handlerOptionsGiven().allowedOriginHostnames).toEqual(['app.example.com'])
	})

	// Absent rather than undefined, so the handler's own default decides — an explicit
	// `undefined` would still be an own property, and whether a library reads `in` or `??`
	// is not something this wiring should have an opinion about.
	it('omits the key entirely when no allowlist was given', async () => {
		createMcpWorker(workerOptions())

		await fetchOnce()

		expect('allowedOriginHostnames' in handlerOptionsGiven()).toBe(false)
	})
})

describe('the server and handler options', () => {
	it('hands the server its own options alongside the info, with the default limit and cacheHints', async () => {
		createMcpWorker(workerOptions({ serverOptions: { instructions: 'Use the widget tools.' } }))

		await fetchOnce()

		expect(serverMock.mock.calls[0][0]).toEqual({ name: 'Widget Server', version: '1.0.0' })
		expect(serverOptionsGiven()).toEqual({
			instructions: 'Use the widget tools.',
			maxToolInputElements: 10_000,
			cacheHints: { 'tools/list': { ttlMs: 300_000, cacheScope: 'private' } },
		})
	})

	it("keeps a deployment's own limit and cacheHints", async () => {
		const cacheHints = { 'tools/list': { ttlMs: 60_000, cacheScope: 'private' as const } }
		createMcpWorker(workerOptions({ serverOptions: { maxToolInputElements: 50 }, cacheHints }))

		await fetchOnce()

		expect(serverOptionsGiven()).toMatchObject({ maxToolInputElements: 50, cacheHints })
	})

	// Spread alone would let an explicit undefined erase the default; Infinity is the off switch.
	it('keeps the default when the limit is given as undefined', async () => {
		createMcpWorker(workerOptions({ serverOptions: { maxToolInputElements: undefined } }))

		await fetchOnce()

		expect(serverOptionsGiven()).toMatchObject({ maxToolInputElements: 10_000 })
	})

	it.each([0, -1, Number.NaN])('refuses a limit of %s when the worker is built', (limit) => {
		expect(() =>
			createMcpWorker(workerOptions({ serverOptions: { maxToolInputElements: limit } })),
		).toThrow(RangeError)
	})

	it.each([0, -1, Number.NaN, Infinity])(
		'refuses a body size of %s when the worker is built',
		(size) => {
			expect(() =>
				createMcpWorker(workerOptions({ handlerOptions: { maxRequestBodySize: size } })),
			).toThrow(RangeError)
		},
	)

	// The keys it owns are cast in past the Omit, the way a caller could.
	it('hands the handler its options, keeping the route, allowlist and auth context its own', async () => {
		const onerror = vi.fn()
		createMcpWorker(
			workerOptions({
				route: '/tools',
				handlerOptions: {
					maxRequestBodySize: 65_536,
					onerror,
					route: '/elsewhere',
					allowedOriginHostnames: '*',
					authContext: { props: { user: 'someone else' } },
				} as StubOptions['handlerOptions'],
			}),
		)

		await fetchOnce('/tools')

		expect(handlerOptionsGiven()).toEqual({ maxRequestBodySize: 65_536, onerror, route: '/tools' })
	})

	it('refuses the options it owns through types', () => {
		expectTypeOf<NonNullable<StubOptions['serverOptions']>>().not.toHaveProperty('cacheHints')
		expectTypeOf<NonNullable<StubOptions['handlerOptions']>>().not.toHaveProperty('route')
		expectTypeOf<NonNullable<StubOptions['handlerOptions']>>().not.toHaveProperty('authContext')
	})

	describe('a tool input over the limit', () => {
		const tagWidgets = vi.fn(async () => ({}))
		const categories = {
			widgets: [
				createTool('tag_widgets', 'read', 'Tag widgets', { ids: z.array(z.string()) }, tagWidgets),
			],
		}

		/** Calls the tool with `count` ids, in process, on the server the factory built for one request. */
		const callTool = async (count: number, serverOptions?: StubOptions['serverOptions']) => {
			createMcpWorker(workerOptions({ toolCategories: categories, serverOptions }))
			await fetchOnce()
			const [client, transport] = InMemoryTransport.createLinkedPair()
			const response = new Promise<unknown>((resolve) => {
				client.onmessage = resolve
			})
			await servers[0].connect(transport)
			await client.send({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: { name: 'tag_widgets', arguments: { ids: Array(count).fill('w') } },
			})
			return (await response) as { result: CallToolResult }
		}

		beforeEach(() => tagWidgets.mockClear())

		// `ids` itself is one member, so 10,000 ids is 10,001 elements.
		it.each([
			{ limit: undefined, ids: 10_000, message: 'more than the maximum of 10000 elements' },
			{ limit: 3, ids: 3, message: 'more than the maximum of 3 elements' },
		])(
			'is refused before the tool runs, with a limit of $limit',
			async ({ limit, ids, message }) => {
				const { result } = await callTool(ids, { maxToolInputElements: limit })

				expect(result.isError).toBe(true)
				expect(result.content[0]).toMatchObject({ text: expect.stringContaining(message) })
				expect(tagWidgets).not.toHaveBeenCalled()
			},
		)

		it('runs the tool at the limit', async () => {
			const { result } = await callTool(9_999)

			expect(result.isError).toBeUndefined()
			expect(tagWidgets).toHaveBeenCalledOnce()
		})
	})
})

/**
 * The provider serves an RFC 9728 document at every path under the well-known prefix, deriving the
 * `resource` it advertises from the path it was asked at — so left alone it advertises the bare
 * origin at the path-less URL, a resource a worker mounted only at '/mcp' serves nothing at. These
 * pin the scoping that stops that: a document is served for a mounted route and refused everywhere
 * else, and everything that is not a metadata request reaches the provider untouched.
 */
describe('the protected-resource metadata', () => {
	const request = (
		path: string,
		over: Partial<StubOptions> = {},
		headers: Record<string, string> = {},
	) =>
		createMcpWorker(workerOptions(over)).fetch(
			new Request(`http://localhost${path}`, { headers }),
			env,
			{} as ExecutionContext,
		)

	it('refuses the path-less document, which names a resource nothing is mounted at', async () => {
		const response = await request('/.well-known/oauth-protected-resource')

		expect(response.status).toBe(404)
		// A cached refusal would outlive a config change that mounts '/', so it is uncacheable.
		expect(response.headers.get('Cache-Control')).toBe('no-store')
	})

	it('refuses it with a trailing slash too, which names the same bare origin', async () => {
		const response = await request('/.well-known/oauth-protected-resource/')

		expect(response.status).toBe(404)
	})

	it('serves the document for the route it does mount', async () => {
		const response = await request('/.well-known/oauth-protected-resource/mcp')

		expect(await response.text()).toBe('delegated')
	})

	// A deployment that mounts the root really does serve the bare origin, so the document naming
	// it is honest there — the refusal is about what is mounted, not about the path-less shape.
	it('serves the path-less document when the origin is itself a mounted route', async () => {
		const response = await request('/.well-known/oauth-protected-resource', {
			route: ['/mcp', '/'],
		})

		expect(await response.text()).toBe('delegated')
	})

	it('follows the configured route rather than a hardcoded /mcp', async () => {
		const served = await request('/.well-known/oauth-protected-resource/api/mcp', {
			route: '/api/mcp',
		})
		const refused = await request('/.well-known/oauth-protected-resource/mcp', {
			route: '/api/mcp',
		})

		expect(await served.text()).toBe('delegated')
		expect(refused.status).toBe(404)
	})

	it('leaves every other request to the provider', async () => {
		const response = await request('/authorize')

		expect(await response.text()).toBe('delegated')
	})

	// Without the echo a browser client reads a CORS failure rather than the 404 the server sent,
	// which is a worse answer to the same question.
	it('echoes the Origin on the refusal, and sends no CORS header without one', async () => {
		const withOrigin = await request(
			'/.well-known/oauth-protected-resource',
			{},
			{ Origin: 'https://app.example.com' },
		)
		const withoutOrigin = await request('/.well-known/oauth-protected-resource')

		expect(withOrigin.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com')
		// The echo varies by requester, so a shared cache must not replay one origin's answer to
		// another.
		expect(withOrigin.headers.get('Vary')).toBe('Origin')
		expect(withoutOrigin.headers.get('Access-Control-Allow-Origin')).toBeNull()
	})

	// A browser preflights the GET (the MCP auth spec's MCP-Protocol-Version header is not
	// safelisted), and a preflight must succeed for the GET to be sent at all — so OPTIONS reaches
	// the provider even on a refused path, and the refusal itself arrives on the GET.
	it('leaves OPTIONS preflights to the provider even on a refused path', async () => {
		const response = await createMcpWorker(workerOptions()).fetch(
			new Request('http://localhost/.well-known/oauth-protected-resource', {
				method: 'OPTIONS',
				headers: { Origin: 'https://app.example.com', 'Access-Control-Request-Method': 'GET' },
			}),
			env,
			{} as ExecutionContext,
		)

		expect(await response.text()).toBe('delegated')
	})
})
