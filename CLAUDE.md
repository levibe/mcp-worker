# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

`@levibe/mcp-worker` packages the MCP-server infrastructure extracted from zendesk-mcp-cloudflare: the tool registry with reach-level ceilings (`src/registry/`), the retrying HTTP transport (`src/http/`), the sign-in shell with its flow-cookie CSRF binding and the Google adapter (`src/oauth/`), and the `createMcpWorker` factory (`src/index.ts`) that composes them into a Worker. It publishes to GitHub Packages with subpath exports mirroring those directories.

The modules arrived as a pure copy of the post-Phase-A zendesk tree (zendesk-mcp-cloudflare#93), and the README covers the consumer-facing contracts. What follows is the rationale a change here has to survive.

## The factory owns two invariants that fail silently

MCP revision 2026-07-28 removed protocol-level sessions, and `createMcpWorker` is built the way that implies: it hands `createMcpHandler` a factory that builds a fresh `McpServer` and a fresh client for every request. Nothing is cached across calls and nothing needs to be — a client built by `createClient` holds configuration and opens no connection.

Hoisting the server to module scope to save rebuilding the tools is the mistake the factory exists to make impossible. Since server 2.3.0 the SDK refuses an instance that is still serving, but the refusal shows only under load: a shared instance still answers sequential requests correctly, which is exactly what local testing produces, and an overlapping request is answered with a 500 whose reason reaches nothing but `onerror`. The failure is load-dependent and hard to attribute. That is why per-request construction sits inside the handler where nobody can hoist it, and why the factory test pins it. Rebuilding is cheap besides: since 2.3.0 `registerTool` no longer converts tool schemas at registration.

The second invariant is the announcement. `announceWithheldTools` is separate from `registerAllTools` because since the per-request rebuild, anything logged as a side effect of registration would repeat on every tool call. The ceilings come from `env`, which module scope never sees on Workers, so the announcement runs from inside `fetch` behind a once-per-isolate flag — the factory is called once at the consumer's module scope, so its closure lifetime is the isolate's. A refused config is deliberately not folded into that once: failing closed is otherwise invisible, so the refusal is logged on every request it affects while the announcement happens once.

## One provider per hostname, and what the factory returns

`@cloudflare/workers-oauth-provider` 1.x takes its canonical resource, the audience of every token, as an absolute URL when it is built, and compares it exactly. The factory runs at the consumer's module scope, where no hostname is known, so `fetch` builds a provider per `new URL(request.url).origin` on first use and keeps it in a `Map` in the factory's closure: isolate lifetime, the same reasoning as the announcement flag. The resource is `${origin}${route}`, and that is not a free choice: it is byte-for-byte what 0.x advertised at the route's metadata URL, so it is what a grant in KV carries. The exception is a grant from a client that discovered through the path-less metadata URL before 0.6, which 0.x bound to the bare origin: no resource built here matches it, so that client gets `invalid_grant` once and signs in again. A trailing slash, a dropped path or a hardcoded hostname answers every existing session `invalid_grant` and signs everyone out. The same binding is why `route` is a single string: one provider cannot serve two resources.

Because there is no one provider instance, the factory returns `{ fetch, purgeExpiredData }`. The sweep runs on a provider with a fixed loopback resource (`http://localhost${route}`, loopback because it is the one `http` resource the provider accepts), which is safe because `purgeExpiredData` only lists and deletes `grant:` and `token:` keys and never reads the resource. That provider is built when the factory runs rather than on first use, so the provider's construction checks, such as a lifetime under 60 seconds, fail the deploy instead of every request. A provider member a consumer needs is added to the returned object on purpose, not by returning an instance again.

Since 1.2 the provider hands `tokenExchangeCallback` the request's `env`, so an adapter's `refresh` reads its config from there. A refresh failure answers `invalid_grant` only for `SignInExpired`; since 1.1 the provider revokes the grant and its tokens when the callback throws that code, so throwing it is the whole of ending a session. Anything else answers `temporarily_unavailable` and keeps the grant. Collapsing the two would turn every upstream blip into a forced sign-in.

## The tool list's TTL is the only staleness bound

`cacheHints` defaults to five minutes on `tools/list`, `cacheScope: 'private'`. The TTL is not a hint that a client may re-check sooner; it is the only bound on staleness there is, because this architecture cannot tell a client the list changed — `tools/list_changed` needs a long-lived handler holding an event bus, and the handler is rebuilt per request, so every request gets a fresh bus with no subscribers. Hoisting the bus would not fix it either: it would be per-isolate, reaching only the clients that happened to land where something changed. So read the number as an answer to "how long may a client go on offering a tool we have removed", and raise it only with that question in view.

A stale list is a staleness problem rather than a security one. Registration re-runs per request, so a tool a lowered ceiling no longer covers stops existing the moment the new config is live; a client holding the old list gets `Tool not found` when it calls, because publication is enforced at call time and not by what the list says.

`private` rather than `public` because `public` would add only sharing through an intermediary, and the known consumers have none: connectors fetch server-side and `mcp-remote` runs per user. A consumer whose list varies per identity must not raise the scope — per-deployment configuration is what keeps the identical-bytes property true.

## Which tools a consumer's clients can use

Publication is a comparison of two declarations: the level a tool declares at its definition site, and the ceiling its group's deployment config carries. `registerTools` offers a tool exactly when its level fits under the ceiling, and returns what it withheld. The vocabulary in `src/registry/tool-ceilings.ts` is ordered `read < stage < write < delete`, drawn on whether the thing takes effect without a human having looked at it — `stage` builds something inert, `write` touches something live.

`activate` — making a staged thing take effect — is in the vocabulary and deliberately undeclarable: no tool can carry it and no ceiling can permit it, so "this server never activates anything" is a type rather than a habit. The full vocabulary and the declarable subset are separate types on purpose. The ban is a policy expressed through the mechanism, not a limitation of it; a consumer that genuinely activates things argues for its own subset rather than forking the vocabulary.

The level is a required argument of the bound tool factory with no default, because a default is either fail-open or a silent withhold — the safety property is "nothing is exposed until a human classified it". The tool's name plays no part, so no naming convention ever publishes a future tool by itself. A withheld tool stays live code — compiled, linted, tested — because withholding is a runtime comparison against configuration, which no static analysis can prove dead. `resolveCeilings` fails closed to `read` on every group when the config is missing or malformed, and the caller logs the refusal loudly because a silent fail-closed just looks like tools vanishing.

The level also decides the MCP annotations it settles, and decides them over the definition rather than under it: `readOnlyHint` is exactly "the level is `read`", and a `delete` is destructive. Clients use those two hints to skip asking the user, so a definition that could contradict them could publish a write that runs unconfirmed; the type refuses `readOnlyHint` and registration overrides both anyway. Everything else (`title`, `idempotentHint`, `openWorldHint`, `destructiveHint` below `delete`) the level can't settle, so it stays the definition's, and unset falls to the spec's defaults, which are the cautious ones.

## A cookie is what binds a sign-in, and a signature would not

Sign-in is split in two (`src/oauth/`). The shell, `createSignInHandler`, owns consent on `/authorize`, the flow cookie, the nonce check, every response, and `completeAuthorization`. An adapter, such as `googleSignIn`, owns only what is the upstream's: `begin` (where to send an approved user) and its steps (how to turn what comes back into an identity). Keep anything security-relevant in the shell, because the next adapter would otherwise have to rederive it.

When a flow starts, the shell mints a random nonce, sends it upstream as the `state`, and seals the nonce, the authorization request and the adapter's data into an `HttpOnly; Secure; SameSite=Lax` cookie, `__Host-mcp-auth-flow`, encrypted with AES-GCM under a key HKDF-derives from `COOKIE_ENCRYPTION_KEY`. Before any step runs, the shell refuses a request whose `state` doesn't match the nonce in this browser's cookie. That stops an authorization-code injection: an attacker starts a flow of their own and hands the victim the resulting callback URL, and without the check the victim's client session ends up bound to the attacker's upstream identity.

The trap is thinking the seal does that job. Sealing proves the record is one we minted, and the attacker's record **is** one we minted, obtained by starting a flow themselves. What an attacker cannot do is set a cookie on somebody else's browser, so the cookie is the control and the seal only keeps its contents honest. The record lives in a cookie rather than KV because `/authorize` is open to anyone, so KV would mean a write per anonymous visit.

Details that each fail in a way that looks like something else:

- `SameSite=Lax` is required rather than chosen. The return from Google is a cross-site top-level navigation, which `Lax` permits and `Strict` drops, so `Strict` would refuse every sign-in rather than only the forged ones. The same rule means a POST step is reachable only same-site, which is the intended shape for a page on this origin posting a credential back.
- The shell builds every response. Cookies go on a `Headers` and are `append`ed: `POST /authorize` already carries the approval cookie, and a second `Set-Cookie` key on a plain object literal replaces it rather than accompanying it. And never `Response.redirect`, whose headers are immutable, so appending a cookie throws. That is why adapters return descriptors (`redirect`, `html`, `finish`, `refuse`) rather than a `Response`.
- The `__Host-` prefix is part of the control, not decoration. Without it a sibling host on the same parent domain can set the cookie with `Domain=` and end or replace this browser's flow. The approved-clients cookie carries the prefix for the same reason.
- A missing cookie is fatal, and that is the deliberate cost. The alternative is a check that is decorative, since the attack's ordinary shape is a browser presenting no cookie at all.
- The sealed cookie must stay under a browser's 4 KB limit, which browsers enforce by dropping the cookie silently. `sealFlow` refuses past that, so an adapter keeping too much data fails at the step that added it, not later as a nonce mismatch.

A step cannot restart the flow to soften the missing-cookie cost: restarting means calling `begin` directly, and `GET /authorize` only reaches that after the approval gate, so a restart skips consent and inverts the attack rather than fixing it.

The shell writes props as an envelope, `{ user: { id, label }, upstream }`, so whoever reads them finds the signed-in user in one place whatever the upstream. `createMcpWorker` answers a grant without the envelope with an `invalid_token` 401, so a client holding a grant from before the envelope signs in again rather than reaching a tool. A future reshape of the envelope should add a version field rather than a second shape test.

## The transport

The in-code comments in `src/http/http-client.ts` are the spec for the retry model; change behavior only by arguing with them where they sit. The short form: the verb picks the policy, a single deadline covers every attempt and every backoff, `Retry-After` is honored and never clamped, the statusless case retries for reads and never for writes, and `errorFromResponse` is the single construction site for failures raised once a response is in hand. `HttpRequestError` carries the HTTP status when the API answered and leaves it undefined when the request never completed; classify on that and on nothing else.

The policy is deliberately not configurable through `HttpClientOptions`. The status sets exist precisely so nobody adds 504 back to the write set, and consumer-supplied sets would mean this package could no longer hold that line anywhere. Every optional field on a published release is API honored forever; a knob gets added when a consumer argues for one, with the argument recorded next to it.

App identity enters through options instead: `label` prefixes the error messages, `redirectHint` optionally extends the cross-host-redirect message, and the credential gate lives in the consumer's `authHeader` closure — it is called first on every attempt, outside the try, so a throw there is a plain `Error` the classifier never retries.

## Dependency policy

Everything whose types or instances cross the boundary is a peer, never a dependency; zod and `@modelcontextprotocol/server` required, `agents`, `hono` and the oauth-provider optional. All five are duplicated in devDependencies so this repo's own tests run. The two-zod hazard and the resulting never-`pnpm link` verification rule are documented in the README — the B-gate shape is `pnpm pack` plus a tarball install into the consumer.

The server peer starts at 2.3.0, the first release with `maxToolInputElements`, because the factory's default limit is the package's answer to GHSA-46jr-4wx8-v453 and an older server would ignore it silently. `agents` pins its server peer to one exact version, so this repo and its consumers carry a `peerDependencyRules` allowance for the server they actually run; the comment on it in `pnpm-workspace.yaml` has the detail.

`@cloudflare/workers-types` is a devDependency only, wired through `tsconfig.json` by its bare entrypoint, which since major 5 is the latest runtime (under 4 it was the oldest compatibility date and predated `Headers.getSetCookie`, and the `/latest` subpath it took to reach the current one no longer exists). The emitted d.ts refers to `Request`, `Response`, `Headers` and `ExecutionContext` as bare globals, which resolve against the consumer's own generated types — the package forces nothing ambient on consumers. The root `env.d.ts` plays the consumer's generated-`Env` role for the lifted OAuth tests and sits outside `src/` so the build never sees it.

The supply-chain settings in `pnpm-workspace.yaml` follow the house convention: 7-day `minimumReleaseAge`, strict, with exact-version exclusion pins that expire by themselves. The pins were copied from zendesk-mcp-cloudflare with their comments; the trap worth remembering is that `agents@latest` quietly resolves to 0.18.0, which predates `createMcpHandler`.

## Code quality

oxfmt owns formatting and ESLint owns everything else, switched apart through `eslint-config-prettier` — the package is named for Prettier, but all it does is switch off ESLint's own stylistic rules, which is exactly what you want behind oxfmt. The formatter settings live in `.oxfmtrc.json` (tabs, single quotes, no semicolons); `trailingComma` is left at oxfmt's `all` default rather than the `es5` the old Prettier config carried. `no-explicit-any` is held at `error` across the whole package, vendored code included; a new `any` anywhere needs its own argued-for exemption.

The `no-restricted-imports` guard on `withErrorHandling` exists because `registerTools` is the only place that may call it — a second wrap encodes the inner response as the text of the outer one and buries `isError`, so a failed write reports as a success. The exemptions are the defining file, the one call site, the registry barrel (a re-export is an import to this rule), and tests. The README carries the copy-paste version of the same guard for consumers.

## Testing

Vitest with no runtime of its own: everything under test is pure or reachable through a stubbed `fetch`. The OAuth provider is the one dependency run through Vite (`server.deps.inline`), so `src/index.provider.test.ts` can stand in for its `cloudflare:workers` import and pin the resource and metadata against the real library rather than the module mock `src/index.test.ts` uses. Spy and stub teardown lives in `vitest.config.ts` (`restoreMocks`, `unstubGlobals`) rather than per-file `afterEach`; fake timers still need `vi.useRealTimers()` per file. Coverage measures all of `src/` so untested modules sit visibly at 0%, nothing gates on the overall number, and the per-file ratchets live in `vitest.thresholds.ts` with the reasoning for which metrics each pins — they have to stay in that separate file because the CI reporting action regexes `vitest.config.ts` and would misread any inline number as a project-wide target. Set thresholds from the measured value rounded down; say so in the commit when you lower one.

Error-message assertion strings are behavior, not tests to update. They were kept byte-identical through the extraction, and the zendesk suite passing against this package's tarball is what proved the lift; an edit to one of those assertions is a semver-visible change to what consumers match on.

```bash
pnpm install             # no token needed: nothing here installs from GitHub Packages
pnpm run validate        # type-check, lint, format:check, test, build — what CI runs, split
pnpm run test:watch      # re-run on change while working
pnpm run test:coverage   # coverage report (text plus coverage/index.html)
```

## Releasing

Keep a Changelog. The release is a `Bump version to X.Y.Z` commit, a `vX.Y.Z` tag, and a GitHub Release; publish.yml fires on the release, re-validates, checks the version against the tag, and publishes to GitHub Packages. `prepublishOnly` runs `validate`, so a red suite cannot publish. Consumers adopting a release inside the 7-day window pin the exact version in their `minimumReleaseAgeExclude` with a dated comment.
