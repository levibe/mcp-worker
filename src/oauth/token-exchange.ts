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
} from './sign-in-handler'

/** The shortest access token the provider will issue, in seconds (its KV expiration floor). */
const MIN_ACCESS_TOKEN_TTL = 60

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
	<TEnv, P>(adapter: SignInAdapter<TEnv, P>, deps: TokenExchangeDeps<TEnv>) =>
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

		const { refresh } = adapter
		const { grantType } = options
		if (!refresh || (grantType !== 'authorization_code' && grantType !== 'refresh_token')) {
			return undefined
		}

		const env = deps.env()

		let result: Awaited<ReturnType<typeof refresh>>
		try {
			result = await refresh({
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
			if (error instanceof SignInExpired) {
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
		const { accessTokenTTL } = result
		// The provider's own floor is 60 seconds, and below it the provider answers invalid_request,
		// which blames the client for the adapter's number. A token that short also means the upstream
		// one is nearly spent, and the adapter should have refreshed it rather than handed it on.
		if (
			accessTokenTTL !== undefined &&
			(!Number.isInteger(accessTokenTTL) || accessTokenTTL < MIN_ACCESS_TOKEN_TTL)
		) {
			console.error(
				`Sign-in refresh returned accessTokenTTL ${accessTokenTTL}; it must be whole seconds, at least ${MIN_ACCESS_TOKEN_TTL}`,
			)
			throw new OAuthError('server_error', {
				description: 'Token issuance is unavailable',
				statusCode: 500,
			})
		}
		const envelope = (upstream: P | undefined): GrantProps<P> | undefined =>
			upstream === undefined ? undefined : { user: options.props.user, upstream }
		return {
			newProps: envelope(result.upstream),
			accessTokenProps: envelope(result.accessTokenUpstream),
			accessTokenTTL,
		}
	}
