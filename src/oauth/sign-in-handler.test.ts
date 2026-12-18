/**
 * The shell's own guarantees, pinned against a stub adapter so nothing Google-shaped stands in
 * for them: a step never runs without this browser's flow, the record survives between steps
 * and refuses tampering, every response is built by the shell, and every failure answers a fixed
 * message. The Google flow end to end lives in google-sign-in.test.ts.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { AuthRequest, OAuthHelpers } from '@cloudflare/workers-oauth-provider'
import { FLOW_COOKIE, flowExpiry, openFlow, sealFlow } from './flow-cookie'
import {
	createSignInHandler,
	type SignInAdapter,
	type SignInBeginResult,
	type SignInStepInput,
	type SignInStepResult,
} from './sign-in-handler'
import {
	clientIdAlreadyApproved,
	parseApprovalDecision,
	renderApprovalDialog,
	renderConsentAgain,
} from './workers-oauth-utils'

// The approval seam has its own tests next door. Mocked so every flow here starts from an
// already-approved client and reaches the adapter.
vi.mock('./workers-oauth-utils', () => ({
	clientIdAlreadyApproved: vi.fn(),
	parseApprovalDecision: vi.fn(),
	renderApprovalDialog: vi.fn(),
	renderConsentAgain: vi.fn(),
}))

interface StubEnv {
	COOKIE_ENCRYPTION_KEY: string
}

type StubProps = { who: string }

const SECRET = 'test-cookie-secret'
const origin = 'https://mcp.example.com'

const authRequest: AuthRequest = {
	responseType: 'code',
	clientId: 'test-client',
	redirectUri: 'https://client.example.com/oauth/callback',
	scope: ['profile'],
	state: 'client-state',
}

let begin: Mock<(c: unknown, input: { state: string }) => Promise<SignInBeginResult>>
let stepRun: Mock<(c: unknown, input: SignInStepInput) => Promise<SignInStepResult<StubProps>>>
let doneRun: Mock<(c: unknown, input: SignInStepInput) => Promise<SignInStepResult<StubProps>>>
let gate: Mock<() => Promise<{ refuse: { status: number; message: string } } | undefined>>
let completeAuthorization: Mock

const adapter = (): SignInAdapter<StubEnv, StubProps> => ({
	begin: (c, input) => begin(c, input),
	steps: [
		{ method: 'POST', path: '/step', run: (c, input) => stepRun(c, input) },
		{ method: 'GET', path: '/done', run: (c, input) => doneRun(c, input) },
	],
	gate: () => gate(),
})

const handler = () => createSignInHandler(adapter(), { approvalDialog: { name: 'Stub MCP' } })

const env = () =>
	({
		COOKIE_ENCRYPTION_KEY: SECRET,
		OAUTH_PROVIDER: {
			completeAuthorization,
			lookupClient: vi.fn(async () => null),
			parseAuthRequest: vi.fn(async () => authRequest),
		},
	}) as unknown as StubEnv & { OAUTH_PROVIDER: OAuthHelpers }

/** The flow cookie a response set, as a request `cookie` header value. */
const cookieFrom = (response: Response) =>
	response.headers
		.getSetCookie()
		.find((value) => value.startsWith(`${FLOW_COOKIE}=`))!
		.split(';')[0]

const openCookie = (cookie: string) => openFlow(cookie.slice(FLOW_COOKIE.length + 1), SECRET)

/** Starts a flow and returns the cookie it set and the nonce inside it. */
const startFlow = async (app = handler()) => {
	const response = await app.request(`${origin}/authorize`, undefined, env())
	const cookie = cookieFrom(response)
	return { response, cookie, nonce: (await openCookie(cookie)).nonce }
}

const APPROVAL_COOKIE = '__Host-mcp-approved-clients=signed; Path=/'

/** The consent form's parse answers an approval of `oauthReqInfo`, carrying `fields`. */
const approving = (fields: { choice?: string } = {}, oauthReqInfo: object = authRequest) =>
	vi.mocked(parseApprovalDecision).mockResolvedValue({
		decision: 'approve',
		headers: { 'Set-Cookie': APPROVAL_COOKIE },
		state: { oauthReqInfo },
		...fields,
	})

const postAuthorize = (app = handler(), environment = env()) =>
	app.request(`${origin}/authorize`, { method: 'POST', body: new URLSearchParams() }, environment)

const postStep = (
	app: ReturnType<typeof handler>,
	fields: Record<string, string>,
	cookie?: string,
) =>
	app.request(
		`${origin}/step`,
		{
			method: 'POST',
			body: new URLSearchParams(fields),
			headers: cookie ? { cookie } : {},
		},
		env(),
	)

beforeEach(() => {
	vi.mocked(clientIdAlreadyApproved).mockReset().mockResolvedValue(true)
	begin = vi.fn(async (_c, { state }) => ({
		html: `<form>${state}</form>`,
		data: { started: true },
	}))
	stepRun = vi.fn(async () => ({ redirect: '/done' }))
	doneRun = vi.fn(async () => ({
		finish: { userId: 'user-1', label: 'Ada', props: { who: 'ada' } },
	}))
	gate = vi.fn(async () => undefined)
	completeAuthorization = vi.fn(async () => ({
		redirectTo: 'https://client.example.com/cb?code=1',
	}))
})

describe('the approval dialog', () => {
	// The page states where the user goes back to and matches known-client icons on its host, so
	// it must be the URI the provider validated, not one the client could state on its own.
	it('is given the redirect URI the provider validated', async () => {
		vi.mocked(clientIdAlreadyApproved).mockResolvedValue(false)
		vi.mocked(renderApprovalDialog).mockReturnValue(new Response('dialog'))
		const lookupClient = vi.fn(async () => ({ clientId: 'test-client' }))
		const withLookup = env()
		Object.assign(withLookup.OAUTH_PROVIDER, { lookupClient })

		const response = await handler().request(`${origin}/authorize`, undefined, withLookup)

		expect(await response.text()).toBe('dialog')
		expect(renderApprovalDialog).toHaveBeenCalledWith(
			expect.any(Request),
			expect.objectContaining({
				client: { clientId: 'test-client' },
				server: { name: 'Stub MCP' },
				redirectUri: authRequest.redirectUri,
			}),
		)
	})
})

describe('beginning a flow', () => {
	it('hands the adapter the nonce it seals into the cookie', async () => {
		const { nonce } = await startFlow()

		expect(begin).toHaveBeenCalledWith(expect.anything(), { state: nonce })
	})

	it('seals the authorization request and the adapter data into the record', async () => {
		const { cookie } = await startFlow()

		const record = await openCookie(cookie)
		expect(record.request).toEqual(authRequest)
		expect(record.data).toEqual({ started: true })
	})

	// A page in a sign-in is the clickjacking shape, so the shell, not the adapter, refuses framing.
	it('serves an html descriptor that refuses to be framed', async () => {
		const { response } = await startFlow()

		expect(response.status).toBe(200)
		expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
		expect(response.headers.get('Content-Security-Policy')).toBe("frame-ancestors 'none'")
		expect(response.headers.get('X-Frame-Options')).toBe('DENY')
	})

	it('answers a refusal from begin with its own status and message', async () => {
		begin.mockResolvedValue({ refuse: { status: 403, message: 'Not for you' } })

		const response = await handler().request(`${origin}/authorize`, undefined, env())

		expect(response.status).toBe(403)
		await expect(response.text()).resolves.toBe('Not for you')
		expect(response.headers.get('set-cookie')).toBeNull()
	})

	it('answers a fixed 502 when begin throws, logging the reason', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})
		begin.mockRejectedValue(new Error('upstream secret detail'))

		const response = await handler().request(`${origin}/authorize`, undefined, env())

		expect(response.status).toBe(502)
		await expect(response.text()).resolves.toBe('Sign-in failed')
		expect(error).toHaveBeenCalledWith('Sign-in could not begin:', 'upstream secret detail')
	})
})

describe('a step', () => {
	describe('without this browser’s flow', () => {
		beforeEach(() => {
			vi.spyOn(console, 'warn').mockImplementation(() => {})
		})

		it('never runs when the browser presents no flow cookie', async () => {
			const { nonce } = await startFlow()

			const response = await postStep(handler(), { state: nonce })

			expect(response.status).toBe(400)
			await expect(response.text()).resolves.toBe('Invalid state')
			expect(stepRun).not.toHaveBeenCalled()
		})

		it('never runs when the state is not the nonce in the cookie', async () => {
			const { cookie } = await startFlow()

			const response = await postStep(handler(), { state: 'someone-elses-nonce' }, cookie)

			expect(response.status).toBe(400)
			expect(stepRun).not.toHaveBeenCalled()
		})

		it('never runs when the request carries no state', async () => {
			const { cookie } = await startFlow()

			const response = await postStep(handler(), { otp: '123' }, cookie)

			expect(response.status).toBe(400)
			await expect(response.text()).resolves.toBe('Invalid state')
			expect(stepRun).not.toHaveBeenCalled()
		})

		it('never runs on a record sealed under another key', async () => {
			const foreign = `${FLOW_COOKIE}=${await sealFlow(
				{ nonce: 'n-1', request: { ...authRequest }, data: {}, expiresAt: flowExpiry() },
				'another-deployment',
			)}`

			const response = await postStep(handler(), { state: 'n-1' }, foreign)

			expect(response.status).toBe(400)
			await expect(response.text()).resolves.toBe('Invalid state')
			expect(stepRun).not.toHaveBeenCalled()
		})

		it('never runs on a record with a byte changed', async () => {
			const { cookie, nonce } = await startFlow()
			const index = cookie.length - 5
			const tampered = `${cookie.slice(0, index)}${cookie[index] === 'A' ? 'B' : 'A'}${cookie.slice(index + 1)}`

			const response = await postStep(handler(), { state: nonce }, tampered)

			expect(response.status).toBe(400)
			expect(stepRun).not.toHaveBeenCalled()
		})
	})

	it('carries the record across two steps, with the data each step left', async () => {
		const app = handler()
		const { cookie, nonce } = await startFlow(app)
		stepRun.mockResolvedValue({ redirect: `/done?state=${nonce}`, data: { otp: '123' } })

		const stepped = await postStep(app, { state: nonce, otp: '123' }, cookie)
		expect(stepped.status).toBe(302)
		expect(stepped.headers.get('location')).toBe(`/done?state=${nonce}`)
		expect(stepRun).toHaveBeenCalledWith(expect.anything(), {
			state: nonce,
			data: { started: true },
			params: { state: nonce, otp: '123' },
		})

		const done = await app.request(
			`${origin}/done?state=${nonce}`,
			{ headers: { cookie: cookieFrom(stepped) } },
			env(),
		)
		expect(doneRun).toHaveBeenCalledWith(expect.anything(), {
			state: nonce,
			data: { otp: '123' },
			params: { state: nonce },
		})
		expect(done.status).toBe(302)
		expect(done.headers.get('location')).toBe('https://client.example.com/cb?code=1')
	})

	// A flow that keeps returning pages must not earn a fresh window at every step.
	it('keeps the window it began with across a step that returns a page', async () => {
		vi.useFakeTimers({ now: new Date('2026-12-15T12:00:00Z'), toFake: ['Date'] })
		try {
			const app = handler()
			const { cookie, nonce } = await startFlow(app)
			const { expiresAt } = await openCookie(cookie)
			vi.setSystemTime(new Date('2026-12-15T12:10:00Z'))
			stepRun.mockResolvedValue({ html: '<p>next</p>' })

			const stepped = await postStep(app, { state: nonce }, cookie)

			await expect(openCookie(cookieFrom(stepped))).resolves.toMatchObject({ expiresAt })
			expect(stepped.headers.getSetCookie().join()).toContain('Max-Age=1200')
		} finally {
			vi.useRealTimers()
		}
	})

	it('keeps the data as it was when a step leaves none', async () => {
		const app = handler()
		const { cookie, nonce } = await startFlow(app)

		const stepped = await postStep(app, { state: nonce }, cookie)

		await expect(openCookie(cookieFrom(stepped))).resolves.toMatchObject({
			data: { started: true },
		})
	})

	it('drops a file field from the params it hands a step', async () => {
		const app = handler()
		const { cookie, nonce } = await startFlow(app)
		const body = new FormData()
		body.set('state', nonce)
		body.set('upload', new Blob(['x']), 'x.txt')

		await app.request(`${origin}/step`, { method: 'POST', body, headers: { cookie } }, env())

		expect(stepRun).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ params: { state: nonce } }),
		)
	})

	it('answers a fixed 400 when the body cannot be parsed', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		const { cookie } = await startFlow()

		const response = await handler().request(
			`${origin}/step`,
			{
				method: 'POST',
				body: 'not multipart at all',
				headers: { cookie, 'Content-Type': 'multipart/form-data; boundary=nope' },
			},
			env(),
		)

		expect(response.status).toBe(400)
		await expect(response.text()).resolves.toBe('Invalid request')
		expect(warn).toHaveBeenCalledWith(
			'A sign-in step body could not be parsed:',
			expect.any(String),
		)
		expect(stepRun).not.toHaveBeenCalled()
	})

	it('answers a refusal from a step with its own status and message', async () => {
		const { cookie, nonce } = await startFlow()
		stepRun.mockResolvedValue({
			refuse: { status: 403, message: 'This account is not authorized' },
		})

		const response = await postStep(handler(), { state: nonce }, cookie)

		expect(response.status).toBe(403)
		await expect(response.text()).resolves.toBe('This account is not authorized')
	})

	it('answers a fixed 502 when a step throws, logging the reason and not relaying it', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})
		const { cookie, nonce } = await startFlow()
		stepRun.mockRejectedValue(new Error('token endpoint said: secret detail'))

		const response = await postStep(handler(), { state: nonce }, cookie)

		expect(response.status).toBe(502)
		await expect(response.text()).resolves.toBe('Sign-in failed')
		expect(error).toHaveBeenCalledWith(
			'Sign-in step POST /step failed:',
			'token endpoint said: secret detail',
		)
	})

	it('answers a fixed 502 when a step leaves data too large for the cookie', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {})
		const { cookie, nonce } = await startFlow()
		stepRun.mockResolvedValue({ html: '<p>ok</p>', data: { blob: 'x'.repeat(4_000) } })

		const response = await postStep(handler(), { state: nonce }, cookie)

		expect(response.status).toBe(502)
	})
})

describe('finishing a flow', () => {
	const finishWith = async (
		userId: string,
		identity: { label?: unknown; props?: unknown } = { label: 'Ada', props: { who: 'ada' } },
	) => {
		const app = handler()
		const { cookie, nonce } = await startFlow(app)
		doneRun.mockResolvedValue({ finish: { userId, ...identity } } as never)
		return app.request(`${origin}/done?state=${nonce}`, { headers: { cookie } }, env())
	}

	it('writes the props envelope onto the grant and clears the flow cookie', async () => {
		const response = await finishWith('user-1')

		expect(completeAuthorization).toHaveBeenCalledWith({
			metadata: { label: 'Ada' },
			props: { user: { id: 'user-1', label: 'Ada' }, upstream: { who: 'ada' } },
			request: authRequest,
			scope: authRequest.scope,
			userId: 'user-1',
		})
		expect(response.headers.get('set-cookie')).toBe(
			`${FLOW_COOKIE}=; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=0`,
		)
	})

	// The provider's opaque token format splits on ':', so a userId carrying one mints tokens
	// that fail to parse on every later request.
	it.each(['apple:000123', ''])(
		'refuses the userId %j before the provider sees it',
		async (userId) => {
			const error = vi.spyOn(console, 'error').mockImplementation(() => {})

			const response = await finishWith(userId)

			expect(response.status).toBe(500)
			await expect(response.text()).resolves.toBe('Sign-in failed')
			expect(error).toHaveBeenCalledWith('Sign-in finished with a userId the provider cannot carry')
			expect(completeAuthorization).not.toHaveBeenCalled()
		},
	)
})

describe('finishing without a label or props', () => {
	// Each would mint a grant the MCP route refuses on every call, and signing in again would mint
	// the same one, so it is refused before the provider writes it.
	it.each([
		['a missing label', { props: { who: 'ada' } }],
		['undefined props', { label: 'Ada' }],
	])('refuses %s', async (_name, identity) => {
		const app = handler()
		const { cookie, nonce } = await startFlow(app)
		doneRun.mockResolvedValue({ finish: { userId: 'user-1', ...identity } } as never)
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})

		const response = await app.request(
			`${origin}/done?state=${nonce}`,
			{ headers: { cookie } },
			env(),
		)

		expect(response.status).toBe(500)
		expect(error).toHaveBeenCalledWith('Sign-in finished without a label or props')
		expect(completeAuthorization).not.toHaveBeenCalled()
	})
})

describe('framing', () => {
	it('refuses framing on a plain error response too', async () => {
		const response = await handler().request(`${origin}/done`, undefined, env())

		expect(response.headers.get('Content-Security-Policy')).toBe("frame-ancestors 'none'")
		expect(response.headers.get('X-Frame-Options')).toBe('DENY')
	})
})

describe('the favicon', () => {
	const withIcons = (icons?: { src: string }[]) =>
		createSignInHandler(adapter(), { approvalDialog: { name: 'Stub MCP' }, icons })

	it('serves a raster data-URL icon at /favicon.ico, even past a closed gate', async () => {
		gate.mockResolvedValue({ refuse: { status: 503, message: 'Unavailable' } })

		const response = await withIcons([{ src: `data:image/png;base64,${btoa('\x89PNG')}` }]).request(
			`${origin}/favicon.ico`,
			undefined,
			env(),
		)

		expect(response.status).toBe(200)
		expect(response.headers.get('Content-Type')).toBe('image/png')
		expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([0x89, 0x50, 0x4e, 0x47])
	})

	it.each([
		['no icons', undefined],
		['only an SVG', [{ src: `data:image/svg+xml;base64,${btoa('<svg/>')}` }]],
	])('answers 404 with %s', async (_, icons) => {
		const response = await withIcons(icons).request(`${origin}/favicon.ico`, undefined, env())

		expect(response.status).toBe(404)
	})
})

describe('the gate', () => {
	it('refuses at /authorize before the adapter begins', async () => {
		gate.mockResolvedValue({ refuse: { status: 503, message: 'Unavailable' } })

		const response = await handler().request(`${origin}/authorize`, undefined, env())

		expect(response.status).toBe(503)
		expect(begin).not.toHaveBeenCalled()
	})

	it('refuses at a step before the step runs', async () => {
		const { cookie, nonce } = await startFlow()
		gate.mockResolvedValue({ refuse: { status: 503, message: 'Unavailable' } })

		const response = await postStep(handler(), { state: nonce }, cookie)

		expect(response.status).toBe(503)
		await expect(response.text()).resolves.toBe('Unavailable')
		expect(stepRun).not.toHaveBeenCalled()
	})

	it('answers a fixed 502 when the gate itself throws', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})
		gate.mockRejectedValue(new Error('KV unavailable'))

		const response = await handler().request(`${origin}/authorize`, undefined, env())

		expect(response.status).toBe(502)
		await expect(response.text()).resolves.toBe('Sign-in failed')
		expect(error).toHaveBeenCalledWith('The sign-in gate failed:', 'KV unavailable')
	})
})

describe('mounting steps', () => {
	const withSteps = (steps: SignInAdapter<StubEnv, StubProps>['steps']) => () =>
		createSignInHandler(
			{ begin: async () => ({ redirect: '/' }), steps },
			{
				approvalDialog: { name: 'Stub MCP' },
			},
		)
	const run = async () => ({ redirect: '/' })

	it.each(['/authorize', '/token', '/register', 'callback'])('refuses a step at %s', (path) => {
		expect(withSteps([{ method: 'GET', path, run }])).toThrow(TypeError)
	})

	it('refuses two steps at the same method and path', () => {
		expect(
			withSteps([
				{ method: 'GET', path: '/callback', run },
				{ method: 'GET', path: '/callback', run },
			]),
		).toThrow('Two sign-in steps are mounted at GET /callback')
	})

	it('allows one path under two methods', () => {
		expect(
			withSteps([
				{ method: 'GET', path: '/callback', run },
				{ method: 'POST', path: '/callback', run },
			]),
		).not.toThrow()
	})
})

describe('consent choices', () => {
	const CHOICES = [
		{ value: 'google', label: 'Continue with Google' },
		{ value: 'apple', label: 'Continue with Apple' },
	]
	const withChoices = () =>
		createSignInHandler(adapter(), { approvalDialog: { name: 'Stub MCP', choices: CHOICES } })

	// A bad value would make a button unreachable or post something that compares differently, and
	// the consumer's module builds the handler, so the deploy is what fails.
	it.each([
		['an empty list', []],
		['an uppercase value', [{ value: 'Google', label: 'G' }]],
		[
			'a repeated value',
			[
				{ value: 'a', label: 'A' },
				{ value: 'a', label: 'B' },
			],
		],
		['an empty value', [{ value: '', label: 'Nothing' }]],
	])('refuses %s when the handler is built', (_label, choices) => {
		expect(() =>
			createSignInHandler(adapter(), { approvalDialog: { name: 'Stub MCP', choices } }),
		).toThrow(TypeError)
	})

	it('hands begin the choice the approval named', async () => {
		approving({ choice: 'apple' })

		const response = await postAuthorize(withChoices())

		expect(response.status).toBe(200)
		expect(begin).toHaveBeenCalledWith(expect.anything(), {
			state: expect.any(String),
			choice: 'apple',
		})
	})

	it.each([
		['no choice', {}],
		['a choice the page never offered', { choice: 'github' }],
	])(
		'shows the current page again for an approval naming %s, without running begin',
		async (_label, fields) => {
			// The ordinary shape is a consent tab left open across the deploy that added choices,
			// whose Continue posts none.
			vi.spyOn(console, 'warn').mockImplementation(() => {})
			vi.mocked(renderConsentAgain).mockReturnValue(new Response('consent again'))
			approving(fields)

			const response = await postAuthorize(withChoices())

			expect(response.status).toBe(200)
			await expect(response.text()).resolves.toBe('consent again')
			expect(vi.mocked(renderConsentAgain).mock.calls[0][2]).toMatchObject({
				error: 'Choose how to sign in to continue.',
			})
			// The user hasn't approved what the page now asks, so no approval cookie.
			expect(response.headers.getSetCookie()).toEqual([
				`${FLOW_COOKIE}=; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=0`,
			])
			expect(begin).not.toHaveBeenCalled()
		},
	)

	it('ignores a posted choice when the page offers none', async () => {
		approving({ choice: 'apple' })

		await postAuthorize()

		expect(begin).toHaveBeenCalledWith(expect.anything(), { state: expect.any(String) })
	})

	// The choice is made on the consent page, so skipping it would leave nothing to choose with.
	it('shows consent to an already-approved client', async () => {
		vi.mocked(renderApprovalDialog).mockReturnValue(new Response('dialog'))

		const response = await withChoices().request(`${origin}/authorize`, undefined, env())

		await expect(response.text()).resolves.toBe('dialog')
		expect(begin).not.toHaveBeenCalled()
	})
})

describe('retrying a sign-in', () => {
	const client = { clientId: 'test-client', clientName: 'Claude' }
	const retryEnv = (parseAuthRequest: () => Promise<AuthRequest> = async () => authRequest) => {
		const environment = env()
		Object.assign(environment.OAUTH_PROVIDER, {
			lookupClient: vi.fn(async () => client),
			parseAuthRequest: vi.fn(parseAuthRequest),
		})
		return environment
	}

	beforeEach(() => {
		vi.mocked(renderConsentAgain).mockReturnValue(
			new Response('consent again', {
				headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' },
			}),
		)
	})

	/** What the page was rendered with: the URL it posts from, the options, and the extras. */
	const rendered = () => {
		const [request, options, again] = vi.mocked(renderConsentAgain).mock.calls[0]
		return { url: request.url, options, again }
	}

	const failStep = async (environment = retryEnv()) => {
		const app = handler()
		const { cookie, nonce } = await startFlow(app)
		doneRun.mockResolvedValue({ retry: { message: 'Sign-in didn’t finish.' } })
		return app.request(
			`${origin}/done?state=${nonce}&otp=123`,
			{ headers: { cookie } },
			environment,
		)
	}

	it('shows this flow’s consent again with the message, posting where consent posts', async () => {
		const response = await failStep()

		expect(response.status).toBe(200)
		await expect(response.text()).resolves.toBe('consent again')
		expect(rendered()).toEqual({
			url: `${origin}/authorize`,
			options: {
				client,
				server: { name: 'Stub MCP' },
				redirectUri: authRequest.redirectUri,
				state: { oauthReqInfo: authRequest },
			},
			again: {
				error: 'Sign-in didn’t finish.',
				historyUrl:
					'/authorize?response_type=code&client_id=test-client&redirect_uri=https%3A%2F%2Fclient.example.com%2Foauth%2Fcallback&scope=profile&state=client-state',
			},
		})
	})

	// The page ends the flow: its buttons start a new one through POST /authorize.
	it('clears the flow cookie and keeps the page’s own headers', async () => {
		const response = await failStep()

		expect(response.headers.get('set-cookie')).toBe(
			`${FLOW_COOKIE}=; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=0`,
		)
		expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
		expect(response.headers.get('X-Frame-Options')).toBe('DENY')
	})

	// The request came through the unsigned consent form on the POST path, and the page states
	// where the user goes back to as fact.
	it('says nothing about where the user goes back to, and leaves history, when the request no longer validates', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

		await failStep(
			retryEnv(async () => {
				throw new Error('Invalid redirect URI')
			}),
		)

		const { options, again } = rendered()
		expect(options.redirectUri).toBeUndefined()
		expect(again.historyUrl).toBeUndefined()
		expect(warn).toHaveBeenCalledWith(
			'parseAuthRequest rejected a request being retried:',
			'Invalid redirect URI',
		)
	})

	// Nothing to validate and no client to name: the page still shows, stating nothing it can't.
	it('shows consent again for a request naming no client or redirect URI', async () => {
		begin.mockResolvedValue({ retry: { message: 'Try again.' } })
		approving({}, {})
		const environment = retryEnv()

		const response = await postAuthorize(handler(), environment)

		expect(response.status).toBe(200)
		expect(environment.OAUTH_PROVIDER.parseAuthRequest).not.toHaveBeenCalled()
		expect(environment.OAUTH_PROVIDER.lookupClient).not.toHaveBeenCalled()
		const { options, again } = rendered()
		expect(options).toMatchObject({ client: null, redirectUri: undefined })
		expect(again.historyUrl).toBeUndefined()
	})

	it('shows consent again without the client when looking it up fails', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		const environment = retryEnv()
		vi.mocked(environment.OAUTH_PROVIDER.lookupClient).mockRejectedValue(new Error('KV down'))

		const response = await failStep(environment)

		expect(response.status).toBe(200)
		expect(rendered().options.client).toBeNull()
		expect(warn).toHaveBeenCalledWith(
			'The client of a request being retried could not be looked up:',
			'KV down',
		)
	})

	it('shows consent again from begin, with the approval cookie alongside', async () => {
		begin.mockResolvedValue({ retry: { message: 'Couldn’t start signing in.' } })
		approving()

		const response = await postAuthorize(handler(), retryEnv())

		expect(rendered()).toMatchObject({
			url: `${origin}/authorize`,
			again: { error: 'Couldn’t start signing in.' },
		})
		expect(response.headers.getSetCookie()).toEqual([
			APPROVAL_COOKIE,
			`${FLOW_COOKIE}=; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=0`,
		])
	})
})
