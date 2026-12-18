/**
 * Per-file coverage thresholds, deliberately kept out of `vitest.config.ts`.
 *
 * They live here because of how the reporting action on CI reads them. It does
 * not parse the config: it runs regexes over the raw file text, one per metric,
 * takes the first match anywhere in the file and presents it as a target for
 * the whole project. Glob keys mean nothing to it. With these entries in the
 * config, it reads the first block below and captions every overall metric with
 * a 100% target, marking all four red — the exact opposite of the intent, since
 * there is no global threshold here and deliberately so.
 *
 * Moved out, those regexes find nothing, the comment shows the percentages with
 * no target beside them, and Vitest enforces every entry below exactly as it
 * would inline. Keep the numbers in this file rather than moving them back.
 *
 * Every number is the measured value rounded down, with enough slack that
 * unrelated work does not trip it. They ratchet against erosion; they are not a
 * target to climb. Raise one when real coverage lands. Say so in the commit when
 * you lower one, because that is coverage being given up.
 *
 * What carries no pin is deliberate too: `require-changes` and the
 * upstream-OAuth helpers are covered through their consumers in the apps built
 * on this package, and the barrels have nothing to decide. They all stay in the
 * denominator so the holes are visible, per the coverage.include comment in
 * vitest.config.ts.
 */
export const coverageThresholds = {
	// The decode helper decides — try the bytes as UTF-8, fall back to the legacy format —
	// and the fallback is what keeps year-old approval cookies readable, so losing its test
	// would be losing the rollout guarantee, not a number.
	'src/oauth/base64.ts': {
		statements: 100,
		branches: 100,
		functions: 100,
		lines: 100,
	},
	// The two halves of the publication policy: what a config resolves to, and what a ceiling
	// publishes. Both are small and decide everything about which tools a client is offered,
	// so any drop here is a regression in the security boundary rather than a rounding
	// artefact.
	'src/registry/tool-ceilings.ts': {
		statements: 100,
		branches: 100,
		functions: 100,
		lines: 100,
	},
	'src/registry/tool-registry.ts': {
		statements: 100,
		branches: 100,
		functions: 100,
		lines: 100,
	},
	'src/registry/error-handling.ts': {
		statements: 100,
		branches: 100,
		functions: 100,
		lines: 100,
	},
	// The factory owns the two invariants that fail silently under local testing — a fresh
	// server per request, the announcement once per isolate — so a drop here is a regression
	// in exactly the code whose failure mode is invisible until load.
	'src/index.ts': {
		statements: 100,
		branches: 100,
		functions: 100,
		lines: 100,
	},
	// The transport carries the retry decisions, the deadline arithmetic and the Retry-After
	// handling. Branches measured 91 at the lift; the uncovered arms are the not-a-URL
	// redirect Location, the non-Error rethrow, and the unreachable throw ending the retry
	// loop. Functions sits below 100 for one reason: `send`, the verb→policy dispatch, is a
	// one-line delegation that the zendesk client's integration tests drive and this package's
	// transport suite does not reach on its own — measured 92 at the lift.
	'src/http/http-client.ts': { branches: 90, functions: 92 },
	// Everything a client can put on the consent page goes through here, and each branch is
	// either an escape or a decision about what the page claims (which icon, where the user goes
	// back to), so an untested branch is an unreviewed claim.
	'src/oauth/consent-page.ts': {
		statements: 100,
		branches: 100,
		functions: 100,
		lines: 100,
	},
	'src/oauth/html.ts': {
		statements: 100,
		branches: 100,
		functions: 100,
		lines: 100,
	},
	// The vendored approval module carries the one deliberate divergence from its original —
	// a non-string clientId is refused rather than written into a cookie whose own reader
	// then discards it wholesale, prior approvals included (#6) — and the tests naming that
	// argument are what these numbers keep alive: the four-clause guard in
	// parseRedirectApproval and the all-strings branch in the cookie read. Measured
	// 80/74/83 (statements/branches/functions) when those tests landed; the uncovered
	// remainder is the parked _encodeState and error arms nothing well-formed constructs.
	'src/oauth/workers-oauth-utils.ts': { statements: 79, branches: 72, functions: 83 },
	// The Google adapter's gates (verified email, hosted domain, exact-address allowlist) are each
	// an access control, and every branch of them is a decision about who gets in.
	'src/oauth/google-sign-in.ts': {
		statements: 100,
		branches: 100,
		functions: 100,
		lines: 100,
	},
	// The shell owns the nonce check, the flow record and every fixed-message answer, for every
	// adapter at once, so a branch lost here is a guarantee lost everywhere. Do not read the 100 as
	// every path being exercised — see the note on POST /authorize, where the approval module is
	// mocked and coverage reports a guarded and an unguarded route identically.
	'src/oauth/sign-in-handler.ts': {
		statements: 100,
		branches: 100,
		functions: 100,
		lines: 100,
	},
	// Which refusal each refresh failure becomes decides whether a user keeps their connection
	// (temporarily_unavailable) or is sent back through sign-in with the grant revoked
	// (invalid_grant), so every arm is a decision a client acts on.
	'src/oauth/token-exchange.ts': {
		statements: 100,
		branches: 100,
		functions: 100,
		lines: 100,
	},
	// Which of a server's icons the Worker serves publicly at /favicon.ico and shows on the consent
	// page, and the rule that a remote URL is never fetched for the favicon.
	'src/server-icons.ts': {
		statements: 100,
		branches: 100,
		functions: 100,
		lines: 100,
	},
	// The seal: each refusal here is a way a record an attacker shaped could otherwise reach a step.
	'src/oauth/flow-cookie.ts': {
		statements: 100,
		branches: 100,
		functions: 100,
		lines: 100,
	},
}
