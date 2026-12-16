import {
	OAuthError,
	type TokenExchangeCallbackOptions,
	type TokenExchangeCallbackResult,
} from '@cloudflare/workers-oauth-provider'
import { isRecord } from './narrow'
import { type GrantProps, reasonFor, type SignInAdapter, SignInExpired } from './sign-in-handler'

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

export interface TokenExchangeDeps<TEnv> {
	/** The env of the request being answered, or undefined if none has been seen. */
	env: () => TEnv | undefined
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
		if (env === undefined) {
			// Unreachable while the factory's fetch wrapper is in place: every request records its env
			// before the provider sees it. Refused rather than run without config.
			console.error('Token exchange ran before any request recorded an env')
			throw new OAuthError('server_error', {
				description: 'Token issuance is unavailable',
				statusCode: 500,
			})
		}

		const user = options.props.user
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
		const envelope = (upstream: P): GrantProps<P> => ({ user, upstream })
		return {
			...(result.upstream !== undefined ? { newProps: envelope(result.upstream) } : {}),
			...(result.accessTokenUpstream !== undefined
				? { accessTokenProps: envelope(result.accessTokenUpstream) }
				: {}),
		}
	}
