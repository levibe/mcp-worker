import { fetchUpstreamAuthToken, getUpstreamAuthorizeUrl } from './upstream'
import type { SignInAdapter, SignInContext, SignInRefusal, SignInSecrets } from './sign-in-handler'

/**
 * What the consumer's `Env` must supply for Google sign-in — secrets only, no bindings. It
 * extends the shell's own secret, so a consumer constrains on this one name.
 */
export interface GoogleHandlerSecrets extends SignInSecrets {
	GOOGLE_CLIENT_ID: string
	GOOGLE_CLIENT_SECRET: string
	HOSTED_DOMAIN?: string
	/**
	 * Comma-separated exact addresses admitted at the OAuth callback; unset or blank admits
	 * anyone. Entries are trimmed, empty ones dropped, and the comparison is case-insensitive
	 * equality on the whole address.
	 *
	 * The knob exists for consumers whose authorized users are not on a single hosted domain.
	 * A gmail.com address shares its domain with every personal Google account, so
	 * HOSTED_DOMAIN cannot admit one such user without admitting them all — restriction has
	 * to be by exact address. When both are set, a sign-in must clear both checks.
	 */
	ALLOWED_EMAILS?: string
}

/**
 * The upstream half of the grant's props for a Google sign-in, readable as
 * `props.upstream` in `createClient` and through `getMcpAuthContext()` in a tool.
 */
export interface GoogleProps {
	/** Absent when Google omits it. The grant's label falls back to `email`; this does not. */
	name?: string
	email: string
	accessToken: string
}

export interface GoogleSignInOptions {
	/**
	 * When true, a blank or unset ALLOWED_EMAILS refuses every sign-in rather than admitting
	 * everyone. The package default stays opt-in because a consumer may legitimately run an
	 * unrestricted gate; a deployment whose tools read someone's whole mailbox states this
	 * and gets a misconfiguration answered as an outage instead of an open door.
	 */
	requireAllowedEmails?: boolean
}

/** Google needs the authorize and token-exchange redirect URIs to match exactly. */
const CALLBACK_PATH = '/callback'

/**
 * ALLOWED_EMAILS as compared: entries trimmed, lowercased, empties dropped. One parser for
 * the requireAllowedEmails check and the callback gate, so the two cannot drift on what
 * counts as a configured list.
 */
const parseAllowedEmails = (raw: string | undefined): string[] =>
	(raw ?? '')
		.split(',')
		.map((entry) => entry.trim().toLowerCase())
		.filter((entry) => entry !== '')

/**
 * Sign-in through Google: a redirect to Google's consent screen, and one `/callback` step that
 * exchanges the code, reads the account, and applies the verified-email, HOSTED_DOMAIN and
 * ALLOWED_EMAILS gates.
 *
 * Typed against exactly the Google secrets, which is what lets it fit any consumer `Env` that
 * carries them, and refuse at compile time one that does not.
 */
export const googleSignIn = (
	options: GoogleSignInOptions = {},
): SignInAdapter<GoogleHandlerSecrets, GoogleProps> => ({
	/**
	 * The requireAllowedEmails refusal, asked at every door: GET /authorize so a misconfigured
	 * deployment refuses before anyone sees a dialog, POST /authorize so an approval submitted
	 * after the secret was cleared still goes nowhere, and /callback so a flow already in
	 * flight cannot land past the gate. Logged per affected request, the way a fallen-closed
	 * TOOL_CEILINGS is, because the caller's fixed sentence deliberately says nothing an
	 * unauthenticated stranger could use.
	 */
	gate: (c: SignInContext<GoogleHandlerSecrets>): SignInRefusal | undefined => {
		if (!options.requireAllowedEmails || parseAllowedEmails(c.env.ALLOWED_EMAILS).length > 0) {
			return undefined
		}
		console.error(
			'ALLOWED_EMAILS is unset or blank and this deployment requires it; refusing sign-in',
		)
		return { refuse: { status: 503, message: 'Server misconfigured: sign-in is unavailable' } }
	},

	// The callback is built from whichever host the request arrived on, so a worker reached
	// through a custom domain sends Google that domain's callback, which has to be registered
	// with Google too (see the README).
	begin: (c, { state }) => ({
		redirect: getUpstreamAuthorizeUrl({
			clientId: c.env.GOOGLE_CLIENT_ID,
			hostedDomain: c.env.HOSTED_DOMAIN,
			redirectUri: new URL(CALLBACK_PATH, c.request.url).href,
			scope: 'email profile',
			state,
			upstreamUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
		}),
	}),

	steps: [
		{
			method: 'GET',
			path: CALLBACK_PATH,
			run: async (c, { params }) => {
				const code = params.code
				if (!code) {
					return { refuse: { status: 400, message: 'Missing code' } }
				}

				// These answer 500 while the shell's guards answer a fixed 400, and the split is
				// deliberate. A 400 says the caller sent something bad. Here the caller sent nothing
				// wrong at all — Google refused us — so the status reports the dependency.
				const [accessToken, googleErrResponse] = await fetchUpstreamAuthToken({
					clientId: c.env.GOOGLE_CLIENT_ID,
					clientSecret: c.env.GOOGLE_CLIENT_SECRET,
					code,
					grantType: 'authorization_code',
					redirectUri: new URL(CALLBACK_PATH, c.request.url).href,
					upstreamUrl: 'https://accounts.google.com/o/oauth2/token',
				})
				if (googleErrResponse) {
					return {
						refuse: { status: googleErrResponse.status, message: await googleErrResponse.text() },
					}
				}

				const userResponse = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
					headers: {
						Authorization: `Bearer ${accessToken}`,
					},
				})
				if (!userResponse.ok) {
					// The status only: the body is upstream text about this sign-in, and the log outlives it.
					console.warn(`Google userinfo answered ${userResponse.status}`)
					return { refuse: { status: 500, message: 'Failed to fetch user info' } }
				}

				const {
					id,
					name,
					email,
					verified_email: verifiedEmail,
				} = (await userResponse.json()) as {
					id: string
					name?: string
					email: string
					verified_email?: boolean
				}

				// Refuse an address Google has not confirmed the signer-in owns.
				//
				// Both gates below compare this string, and it rides into `props` as the caller's
				// identity, so it is the one value in this flow an access control cannot take on trust.
				// Google does not promise the address is one the account proved it owns: a Workspace or
				// Cloud Identity tenant on a domain whose ownership is still unverified can carry any
				// local part at that domain, and Google reports `verified_email: false` for it. Their
				// own guidance is not to treat the address as an identifier until the flag is true.
				//
				// Compared against `true` rather than tested for falsiness, so a response that stops
				// carrying the field refuses everyone rather than admitting everyone — for a gate that
				// is the right side to fail on, and it fails loudly enough to be noticed. The caller
				// gets a fixed sentence and the reason goes to the log, matching how the rest of the
				// sign-in answers an unauthenticated caller.
				if (verifiedEmail !== true) {
					// The address itself stays out of the log: a rejection path is no place to retain PII.
					console.warn('Google reported the address as unverified; refusing sign-in')
					return { refuse: { status: 403, message: 'This account is not authorized' } }
				}

				// Enforce domain restriction if HOSTED_DOMAIN is set.
				//
				// Both sides are lowercased before comparing. A domain is case-insensitive by
				// definition, and the local part is not, but neither is compared here — the suffix being
				// matched starts at the `@`, so lowercasing the whole address cannot make two different
				// mailboxes look alike. Google normally hands back a lowercase `email`, so this is not a
				// bug anyone was hitting; it is an access control that should not depend on a habit of
				// the identity provider's, since the failure it would produce is a refusal that looks
				// arbitrary.
				//
				// Keep the `@`. Matching the bare domain would admit `ada@notexample.com` against a
				// hosted domain of `example.com`, and there is a test pinning exactly that.
				const hostedDomain = c.env.HOSTED_DOMAIN?.toLowerCase()
				if (hostedDomain && !email.toLowerCase().endsWith(`@${hostedDomain}`)) {
					return {
						refuse: {
							status: 403,
							message: `Access restricted to ${c.env.HOSTED_DOMAIN} domain users only`,
						},
					}
				}

				// Enforce the exact-address allowlist if ALLOWED_EMAILS is set.
				//
				// It runs after the domain check, so when both are set a sign-in has to clear both, the
				// domain first. `parseAllowedEmails` trims entries and drops empty ones before the list
				// is judged non-empty — a human edits this secret by hand, and a stray space or trailing
				// comma must neither refuse everyone nor quietly admit the empty string. A value that is
				// blank once parsed means no restriction, the same as unset (unless requireAllowedEmails
				// already refused at the gate).
				//
				// Both sides are lowercased for the same reason as the domain above. Here the comparison
				// is equality on the whole address rather than a suffix, so there is no lookalike hazard
				// for lowercasing to weaken.
				//
				// The refusal names no addresses, unlike the domain message above. A hosted domain is an
				// organization's public name; this list is private addresses, and an unauthenticated
				// caller does not get it echoed back.
				const allowedEmails = parseAllowedEmails(c.env.ALLOWED_EMAILS)
				if (allowedEmails.length > 0 && !allowedEmails.includes(email.toLowerCase())) {
					return { refuse: { status: 403, message: 'This account is not authorized' } }
				}

				return {
					// Google can omit `name`, and the grant needs a label, so the address stands in.
					finish: { userId: id, label: name || email, props: { accessToken, email, name } },
				}
			},
		},
	],
})
