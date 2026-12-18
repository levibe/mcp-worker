/**
 * Against the real OAuth provider rather than the module mock `index.test.ts` uses, because what
 * these pin is the provider's own answer to the resource the factory hands it: the metadata a
 * client discovers through, and the audience every existing grant was issued against.
 */

import { describe, expect, it, vi } from 'vitest'

// The provider imports `cloudflare:workers` for `WorkerEntrypoint`, which Node cannot load. The
// factory hands it plain handler objects, so the class is never constructed.
vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {} }))

import { createMcpWorker, googleSignIn } from './index'

const env = {
	COOKIE_ENCRYPTION_KEY: 'key',
	GOOGLE_CLIENT_ID: 'id',
	GOOGLE_CLIENT_SECRET: 'secret',
	OAUTH_KV: {} as KVNamespace,
}

const worker = ({
	route,
	accessTokenTTL,
	icons,
}: { route?: string; accessTokenTTL?: number; icons?: { src: string }[] } = {}) =>
	createMcpWorker({
		server: { name: 'Widget Server', version: '1.0.0', icons },
		toolCategories: {},
		signIn: googleSignIn(),
		createClient: () => ({}),
		ceilingsFrom: () => ({}),
		approvalDialog: { name: 'Widget MCP' },
		...(route === undefined ? {} : { route }),
		...(accessTokenTTL === undefined ? {} : { accessTokenTTL }),
	})

const get = (w: ReturnType<typeof worker>, url: string) =>
	w.fetch(new Request(url), env, {} as ExecutionContext)

describe('the protected-resource metadata', () => {
	it('names the endpoint on the hostname it was asked at, as 0.x did', async () => {
		const w = worker()

		const first = await get(w, 'https://one.example.com/.well-known/oauth-protected-resource/mcp')
		const second = await get(w, 'https://two.example.com/.well-known/oauth-protected-resource/mcp')

		expect(await first.json()).toMatchObject({ resource: 'https://one.example.com/mcp' })
		expect(await second.json()).toMatchObject({ resource: 'https://two.example.com/mcp' })
	})

	// 0.x answered here with the bare origin as the resource, which is how a client configured with
	// the '/mcp' URL could end up holding a grant bound to the origin.
	it('serves nothing at the path-less URL', async () => {
		const response = await get(
			worker(),
			'https://one.example.com/.well-known/oauth-protected-resource',
		)

		expect(response.status).toBe(404)
	})

	it('follows the configured route', async () => {
		const response = await get(
			worker({ route: '/api/mcp' }),
			'https://one.example.com/.well-known/oauth-protected-resource/api/mcp',
		)

		expect(await response.json()).toMatchObject({ resource: 'https://one.example.com/api/mcp' })
	})

	it("points an unauthenticated request at the endpoint's document", async () => {
		const response = await get(worker(), 'https://one.example.com/mcp')

		expect(response.status).toBe(401)
		expect(response.headers.get('WWW-Authenticate')).toContain(
			'resource_metadata="https://one.example.com/.well-known/oauth-protected-resource/mcp"',
		)
	})
})

// The provider validates its options when it is built, and the factory builds one at module scope,
// so a bad lifetime fails the deploy rather than every request after it.
it('refuses a lifetime the provider cannot store when the worker is built', () => {
	expect(() => worker({ accessTokenTTL: 30 })).toThrow()
})

describe('the favicon', () => {
	it("serves the server's raster icon on any hostname", async () => {
		const response = await get(
			worker({ icons: [{ src: `data:image/png;base64,${btoa('png')}` }] }),
			'https://one.example.com/favicon.ico',
		)

		expect(response.status).toBe(200)
		expect(response.headers.get('Content-Type')).toBe('image/png')
		await expect(response.text()).resolves.toBe('png')
	})

	it('leaves the path to the sign-in shell without one, which answers 404', async () => {
		const response = await get(worker(), 'https://one.example.com/favicon.ico')

		expect(response.status).toBe(404)
	})
})

describe('plain http', () => {
	it('sends a real hostname to https, keeping the path and query', async () => {
		const response = await get(worker(), 'http://one.example.com/mcp?x=1')

		expect(response.status).toBe(308)
		expect(response.headers.get('Location')).toBe('https://one.example.com/mcp?x=1')
	})

	it.each(['http://localhost:8787', 'http://127.0.0.1:8787', 'http://[::1]:8787'])(
		'serves a loopback host as it is: %s',
		async (origin) => {
			const response = await get(worker(), `${origin}/.well-known/oauth-protected-resource/mcp`)

			expect(await response.json()).toMatchObject({ resource: `${origin}/mcp` })
		},
	)
})

describe('one isolate serving several hostnames', () => {
	it('leaves the shared env untouched, so each hostname gets its own helpers', async () => {
		const shared = { ...env }
		const w = worker()

		await w.fetch(new Request('https://one.example.com/authorize'), shared, {} as ExecutionContext)
		await w.fetch(new Request('https://two.example.com/authorize'), shared, {} as ExecutionContext)

		expect(shared).not.toHaveProperty('OAUTH_PROVIDER')
	})

	it('keeps answering each hostname with its own resource past the cache size', async () => {
		const w = worker()
		const resourceAt = async (host: string) =>
			(
				(await (
					await get(w, `https://${host}/.well-known/oauth-protected-resource/mcp`)
				).json()) as { resource: string }
			).resource

		for (let i = 0; i < 20; i += 1) await resourceAt(`h${i}.example.com`)

		expect(await resourceAt('h0.example.com')).toBe('https://h0.example.com/mcp')
		expect(await resourceAt('h19.example.com')).toBe('https://h19.example.com/mcp')
	})
})
