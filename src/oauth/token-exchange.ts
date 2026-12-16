import {
	OAuthError,
	type TokenExchangeCallbackOptions,
	type TokenExchangeCallbackResult,
} from '@cloudflare/workers-oauth-provider'
import {
	type GrantProps,
	isGrantProps,
	reasonFor,
	type SignInAdapter,
	SignInExpired,
	type SignInRefreshResult,
} from './sign-in-handler'

/** The shortest access token the provider will issue, in seconds (its KV expiration floor). */
const MIN_ACCESS_TOKEN_TTL = 60

/**
 * An adapter's `accessTokenTTL` as the provider will take it: whole seconds, at least its floor.
 *
 * Corrected and logged rather than refused. By the time this runs, `refresh` may already have
 * rotated the upstream session, and refusing the exchange would drop the rotated props with it,
 * leaving the grant holding a refresh token the upstream has retired. A short token costs a
 * client an early refresh; a refused one can cost the user their session. Left to the provider,
 * a value under the floor answers invalid_request, blaming the client for the adapter's number.
 */
const usableTTL = (ttl: number | undefined): number | undefined => {
	if (ttl === undefined || (Number.isInteger(ttl) && ttl >= MIN_ACCESS_TOKEN_TTL)) return ttl
	const usable = Number.isFinite(ttl)
		? Math.max(MIN_ACCESS_TOKEN_TTL, Math.floor(ttl))
		: MIN_ACCESS_TOKEN_TTL
	console.error(
		`Sign-in refresh returned accessTokenTTL ${ttl}; it must be whole seconds, at least ${MIN_ACCESS_TOKEN_TTL}. Issuing ${usable}.`,
	)
	return usable
}

export interface TokenExchangeDeps<TEnv> {
	/** The env of the request being answered. */
	env: () => TEnv
	revokeGrant: (env: TEnv, grantId: string, userId: string) => Promise<void>
}

/**
 * The provider's `tokenExchangeCallback`: the envelope check, then the adapter's `refresh`.
 *
 * Every refusal here is an `OAuthError`, because anything else the provider answers as a bare 500
 * and the client cannot tell a dead session from a broken server.
 */
export const createTokenExchange =
	<TEnv, P extends A, A>(adapter: SignInAdapter<TEnv, P, A>, deps: TokenExchangeDeps<TEnv>) =>
	async (
		options: TokenExchangeCallbackOptions,
	): Promise<TokenExchangeCallbackResult | undefined> => {
		// First, and before any adapter code: a grant minted before the props envelope still
		// refreshes cleanly on its own, and its new access token answers 401 on the MCP route all the
		// same, so a client would refresh and retry in a loop and never sign in again. Refusing it as
		// invalid_grant is what sends it back through /authorize.
		if (!isGrantProps(options.props)) {
			throw new OAuthError('invalid_grant', {
				description: 'This grant predates the current sign-in; sign in again',
			})
		}

		const { grantType } = options
		if (!adapter.refresh || (grantType !== 'authorization_code' && grantType !== 'refresh_token')) {
			return undefined
		}

		const env = deps.env()

		// Called as a method, the way the shell calls `gate` and `begin`, so an adapter written as a
		// class keeps its `this`.
		let result: SignInRefreshResult<P, A> | void
		try {
			result = await adapter.refresh({
				env,
				upstream: options.props.upstream as P,
				grant: {
					type: grantType,
					grantId: options.grantId,
					userId: options.userId,
					clientId: options.clientId,
					scope: options.scope,
				},
			})
		} catch (error) {
			// By name as well as by class: an adapter built against another copy of this package throws
			// that copy's class, and missing it would keep a dead grant answering 503 until it lapses.
			if (
				error instanceof SignInExpired ||
				(error instanceof Error && error.name === 'SignInExpired')
			) {
				// Revoked as well as refused: the grant still holds the dead session's props, and nothing
				// else would remove them before the refresh token's TTL. A failed revoke is logged and
				// does not change the answer — the client is told to sign in again either way.
				console.warn('The upstream session has ended; revoking the grant:', reasonFor(error))
				try {
					await deps.revokeGrant(env, options.grantId, options.userId)
				} catch (revokeError) {
					console.error('Revoking an ended grant failed:', reasonFor(revokeError))
				}
				throw new OAuthError('invalid_grant', {
					description: 'The sign-in has ended; sign in again',
				})
			}
			console.error('Sign-in refresh failed:', reasonFor(error))
			throw new OAuthError('temporarily_unavailable', {
				description: 'The upstream session could not be refreshed; try again later',
				statusCode: 503,
			})
		}

		if (!result) return undefined
		const accessTokenTTL = usableTTL(result.accessTokenTTL)
		const envelope = <U>(upstream: U | undefined): GrantProps<U> | undefined =>
			upstream === undefined ? undefined : { user: options.props.user, upstream }
		return {
			newProps: envelope(result.upstream),
			accessTokenProps: envelope(result.accessTokenUpstream),
			accessTokenTTL,
		}
	}
