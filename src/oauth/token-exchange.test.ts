/**
 * The token exchange runs on the provider's `/token` route, where a refusal has to be an
 * `OAuthError` to reach the client as anything but a bare 500. These pin which refusal each
 * failure becomes, and that a refresh's output lands on the grant inside the envelope.
 */

import { OAuthError, type TokenExchangeCallbackOptions } from '@cloudflare/workers-oauth-provider'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The library imports `cloudflare:workers`, which Node cannot load, so its error class is stood in
// for with the two fields these tests read; the real one carries the same `code` and `statusCode`.
vi.mock('@cloudflare/workers-oauth-provider', () => ({
	OAuthError: class extends Error {
		readonly statusCode: number
		constructor(
			readonly code: string,
			options: { description: string; statusCode?: number },
		) {
			super(options.description)
			this.statusCode = options.statusCode ?? 400
		}
	},
}))
import { type SignInAdapter, SignInExpired, type SignInRefreshInput } from './sign-in-handler'
import { createTokenExchange } from './token-exchange'

interface Env {
	API_URL: string
}
type Upstream = { refreshToken: string; accessToken?: string }

const env: Env = { API_URL: 'https://api.example.com' }
const user = { id: 'user-1', label: 'Ada' }

const options = (over: Partial<TokenExchangeCallbackOptions> = {}): TokenExchangeCallbackOptions =>
	({
		grantType: 'refresh_token',
		clientId: 'client-1',
		userId: 'user-1',
		grantId: 'grant-1',
		scope: ['mcp'],
		requestedScope: ['mcp'],
		props: { user, upstream: { refreshToken: 'r1' } },
		...over,
	}) as TokenExchangeCallbackOptions

const adapter = (
	refresh?: SignInAdapter<Env, Upstream>['refresh'],
): SignInAdapter<Env, Upstream> => ({
	begin: () => ({ redirect: 'https://upstream.example.com' }),
	steps: [],
	...(refresh ? { refresh } : {}),
})

let revokeGrant: ReturnType<
	typeof vi.fn<(env: Env, grantId: string, userId: string) => Promise<void>>
>

const exchangeFor = (a: SignInAdapter<Env, Upstream>) =>
	createTokenExchange(a, { env: () => env, revokeGrant })

/** The OAuthError a rejected exchange carries, for asserting on its code. */
const refusal = async (promise: Promise<unknown>): Promise<OAuthError> => {
	const error = await promise.then(
		() => undefined,
		(e: unknown) => e,
	)
	expect(error).toBeInstanceOf(OAuthError)
	return error as OAuthError
}

beforeEach(() => {
	revokeGrant = vi.fn(async () => {})
})

describe('a grant from before the envelope', () => {
	it('is refused as invalid_grant before the adapter runs', async () => {
		const refresh = vi.fn()

		const error = await refusal(
			exchangeFor(adapter(refresh))(
				options({ props: { name: 'Ada', email: 'ada@example.com', accessToken: 't' } }),
			),
		)

		expect(error.code).toBe('invalid_grant')
		expect(refresh).not.toHaveBeenCalled()
	})
})

describe('an adapter without refresh', () => {
	it('leaves the props as sign-in wrote them', async () => {
		await expect(exchangeFor(adapter())(options())).resolves.toBeUndefined()
	})
})

describe('an adapter with refresh', () => {
	it('hands it the env, the upstream props and the grant', async () => {
		const refresh = vi.fn((_input: SignInRefreshInput<Env, Upstream>) => undefined)

		await exchangeFor(adapter(refresh))(options())

		expect(refresh).toHaveBeenCalledWith({
			env,
			upstream: { refreshToken: 'r1' },
			grant: {
				type: 'refresh_token',
				grantId: 'grant-1',
				userId: 'user-1',
				clientId: 'client-1',
				scope: ['mcp'],
			},
		})
	})

	it('runs at the first token as well, so the first access token can be split too', async () => {
		const refresh = vi.fn(({ upstream }: SignInRefreshInput<Env, Upstream>) => ({
			accessTokenUpstream: { refreshToken: '', accessToken: upstream.refreshToken },
		}))

		const result = await exchangeFor(adapter(refresh))(
			options({ grantType: 'authorization_code' as never }),
		)

		expect(refresh.mock.calls[0][0].grant.type).toBe('authorization_code')
		expect(result).toEqual({
			accessTokenProps: { user, upstream: { refreshToken: '', accessToken: 'r1' } },
		})
	})

	it('wraps its output in the envelope, keeping the signed-in user', async () => {
		const result = await exchangeFor(
			adapter(() => ({
				upstream: { refreshToken: 'r2' },
				accessTokenUpstream: { refreshToken: '', accessToken: 'a2' },
			})),
		)(options())

		expect(result).toEqual({
			newProps: { user, upstream: { refreshToken: 'r2' } },
			accessTokenProps: { user, upstream: { refreshToken: '', accessToken: 'a2' } },
		})
	})

	it('is not run for a grant type it was not written for', async () => {
		const refresh = vi.fn()

		await exchangeFor(adapter(refresh))(
			options({ grantType: 'urn:ietf:params:oauth:grant-type:token-exchange' as never }),
		)

		expect(refresh).not.toHaveBeenCalled()
	})
})

// The upstream token is issued before the MCP one, so only the adapter knows how long the MCP token
// may live without outliving it. These pin that its number reaches the provider untouched, and that
// one the provider would refuse is corrected here instead.
describe('a per-exchange accessTokenTTL', () => {
	it('reaches the provider for this exchange', async () => {
		const result = await exchangeFor(
			adapter(() => ({
				accessTokenUpstream: { refreshToken: '', accessToken: 'a2' },
				accessTokenTTL: 1_500,
			})),
		)(options({ grantType: 'authorization_code' as never }))

		expect(result).toEqual({
			accessTokenProps: { user, upstream: { refreshToken: '', accessToken: 'a2' } },
			accessTokenTTL: 1_500,
		})
	})

	it('can come without any props', async () => {
		const result = await exchangeFor(adapter(() => ({ accessTokenTTL: 60 })))(options())

		expect(result).toEqual({ accessTokenTTL: 60 })
	})

	it('leaves the worker default in place when the result has none', async () => {
		const result = await exchangeFor(adapter(() => ({ upstream: { refreshToken: 'r2' } })))(
			options(),
		)

		expect(result?.accessTokenTTL).toBeUndefined()
	})

	// Corrected rather than refused: refresh may already have rotated the upstream session, and a
	// refusal would drop the rotated props, leaving the grant with a refresh token that is retired.
	it.each([
		['under the provider floor', 59, 60],
		['zero', 0, 60],
		['negative', -1, 60],
		['fractional', 1_800.5, 1_800],
		['fractional under the floor', 59.9, 60],
		['not a number', Number.NaN, 60],
		['infinite', Number.POSITIVE_INFINITY, 60],
	])('is corrected and logged when %s, keeping the rotation', async (_label, given, issued) => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

		const result = await exchangeFor(
			adapter(() => ({ upstream: { refreshToken: 'r2' }, accessTokenTTL: given })),
		)(options())

		expect(result).toEqual({
			newProps: { user, upstream: { refreshToken: 'r2' } },
			accessTokenTTL: issued,
		})
		expect(logged).toHaveBeenCalledWith(
			`Sign-in refresh returned accessTokenTTL ${given}; it must be whole seconds, at least 60. Issuing ${issued}.`,
		)
	})
})

describe('an adapter written as a class', () => {
	it('keeps its this when refresh runs', async () => {
		class Adapter implements SignInAdapter<Env, Upstream> {
			readonly steps = []
			private readonly next = { refreshToken: 'r2' }
			begin() {
				return { redirect: 'https://upstream.example.com' }
			}
			refresh() {
				return { upstream: this.next }
			}
		}

		await expect(exchangeFor(new Adapter())(options())).resolves.toMatchObject({
			newProps: { user, upstream: { refreshToken: 'r2' } },
		})
	})
})

describe('a refresh that fails', () => {
	it('revokes the grant and answers invalid_grant when the upstream session has ended', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {})

		const error = await refusal(
			exchangeFor(
				adapter(() => {
					throw new SignInExpired()
				}),
			)(options()),
		)

		expect(error.code).toBe('invalid_grant')
		expect(revokeGrant).toHaveBeenCalledWith(env, 'grant-1', 'user-1')
	})

	it("recognises another copy's SignInExpired by its name", async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {})
		class ForeignExpired extends Error {
			override name = 'SignInExpired'
		}

		const error = await refusal(
			exchangeFor(
				adapter(() => {
					throw new ForeignExpired('gone')
				}),
			)(options()),
		)

		expect(error.code).toBe('invalid_grant')
		expect(revokeGrant).toHaveBeenCalledWith(env, 'grant-1', 'user-1')
	})

	it('still answers invalid_grant when the revoke itself fails', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {})
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
		revokeGrant.mockRejectedValue(new Error('KV is down'))

		const error = await refusal(
			exchangeFor(
				adapter(() => {
					throw new SignInExpired()
				}),
			)(options()),
		)

		expect(error.code).toBe('invalid_grant')
		expect(logged).toHaveBeenCalledWith('Revoking an ended grant failed:', 'KV is down')
	})

	// A passing upstream outage must not cost the user their connection, so anything other than
	// SignInExpired refuses this token without revoking the grant.
	it('answers temporarily_unavailable and keeps the grant on any other throw', async () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

		const error = await refusal(
			exchangeFor(
				adapter(async () => {
					throw new Error('upstream 502')
				}),
			)(options()),
		)

		expect(error.code).toBe('temporarily_unavailable')
		expect(error.statusCode).toBe(503)
		expect(revokeGrant).not.toHaveBeenCalled()
		expect(logged).toHaveBeenCalledWith('Sign-in refresh failed:', 'upstream 502')
	})
})
