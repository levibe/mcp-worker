# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.12.1] - 2026-12-22

### Changed

- The consent page's `limits` line keeps the same spacing as the permission rows, except when the list scrolls.

## [0.12.0] - 2026-12-22

### Added

- `{client}` in `approvalDialog.limits` becomes the client's name.

### Changed

- Footer links on the consent page no longer underline on hover.
- The consent page centers the line under its sign-in choices.
- The consent page's `limits` line follows the permission list without a divider, with more space above the buttons.

### Fixed

- The consent page's info icons sit centered in their hover circle in Safari.

## [0.11.0] - 2026-12-21

### Added

- The consent page's logo and footer brand link to `server`'s `websiteUrl` in a new tab, unless `approvalDialog.website` sets another URL or `''`.

### Changed

- The consent page's footer links open in a new tab.

## [0.10.0] - 2026-12-18

### Added

- `server` accepts every MCP `Implementation` field, such as `title`, `websiteUrl` and `icons`, and the Worker serves `/favicon.ico` from a raster `data:` URL among the icons.
- The consent page takes its name and logo from `server`'s `title` and `icons` unless `approvalDialog` sets them, so `approvalDialog` is optional.

### Changed

- The consent page is wider (585px), and its sign-in buttons are 48px tall with 16px text.

## [0.9.0] - 2026-12-17

### Added

- `approvalDialog.choices` replaces Continue with one button per choice, such as an identity provider, and `begin` receives the one pressed. With choices set, consent shows even for an already-approved client.
- `{ retry: { message } }` from `begin` or a step shows the consent page again with the message.
- `approvalDialog.nextStepDetail` puts longer guidance behind an info tip on the next-step line.
- A pressed choice button shows a spinner and holds the other choices until the page moves on.
- Claude and ChatGPT show their own icons on the consent page by default, from the exported `KNOWN_CLIENTS`.
- `approvalDialog.logo` accepts a `data:image/…` URL, so a server's logo can be inlined.

### Fixed

- A consent page `decoration` shows in front of the `backdrop` again; since 0.8.0 the backdrop covered it.

## [0.8.0] - 2026-12-17

### Added

- `approvalDialog` configures a branded consent page: permission rows with info tips, a limits line, a next-step line, colours for light and dark, a backdrop, footer links, a brand mark, a decoration slot and icons for known clients. See the README's "The consent page".
- `renderApprovalDialog` takes an optional `redirectUri`, the one the provider validated, which the page names as where the user goes back to.

### Changed

- The approval dialog is a redesigned consent page that follows the system's light or dark mode. It no longer lists a client's own website, policy, terms, contacts or redirect URIs, and Approve is now Continue.

## [0.7.0] - 2026-12-16

### Added

- `parseApprovalDecision`, which reads the approval dialog's form and says whether it was approved or declined.

### Changed

- **Breaking:** requires `@cloudflare/workers-oauth-provider` 1.4.2 or later. Existing sessions keep working; see the README's "Upgrading to 0.7".
- **Breaking:** `createMcpWorker` returns `{ fetch, purgeExpiredData }` instead of the OAuth provider instance.
- **Breaking:** `route` takes a single path; the array form is gone.
- **Breaking:** requires `agents` 0.35.1 or later; 0.36 and 0.37 are accepted too.
- **Breaking:** Cancel on `renderApprovalDialog` now posts the form to `<dialog path>/deny` with `decision=deny`. If you handle that form yourself, route that path and read it with `parseApprovalDecision`; `parseRedirectApproval` throws on a decline. `createSignInHandler` already handles it.
- `purgeExpiredData` returns a `cursor` until a sweep is done; pass it back to resume. See the README's "Sweeping expired grants".
- A grant from before the props envelope is revoked, not only refused, when it next refreshes.
- Accepts `hono` 5 as well as 4.
- A plain-http request to a non-local hostname is redirected to https.
- An authorization request refused after its client and redirect URI were validated is sent back to that client with the OAuth error, instead of a 400 page.

### Fixed

- Cancel on the approval dialog sends the browser back to the client with `access_denied`; it previously did nothing in a popup, and the client never learned the user declined.

## [0.6.0] - 2026-12-16

### Added

- `serverOptions` and `handlerOptions` on `createMcpWorker`, passed to `McpServer` and `createMcpHandler`. See the README's "Server and handler options" section.
- Registered tools carry MCP annotations: `readOnlyHint` from the tool's level, `destructiveHint: true` on a `delete`, and any other hints from an optional `annotations` on the definition. See the README's "Tool annotations" section.

### Changed

- **Breaking:** requires `@modelcontextprotocol/server` 2.3.0 or later. `agents` 0.20 still pins 2.0.0, so allow your version in `peerDependencyRules`; see the README.
- **Breaking:** a tool call whose arguments hold more than 10,000 array elements and object members answers `isError` without running the tool. Set `serverOptions.maxToolInputElements` to raise the limit, or `Infinity` to turn it off.

### Fixed

- Protected-resource metadata is served only for the routes the worker mounts; every other path under `/.well-known/oauth-protected-resource`, the path-less one included, answers 404. Mounting `/` keeps the path-less document.

## [0.5.0] - 2026-12-15

### Added

- Sign-in adapters: `createSignInHandler` runs consent, a sealed per-flow cookie and the nonce check around an adapter's own steps, and `googleSignIn` is the first adapter. See the README's "Sign-in" section.
- Optional `refresh` on a sign-in adapter, run at every code and refresh-token exchange to refresh or split the grant's upstream props. Throwing `SignInExpired` revokes the grant and answers `invalid_grant`; any other throw answers `temporarily_unavailable`. See the README's "Refresh" section.
- Optional `accessTokenTTL` on `createMcpWorker`, and on a `refresh` result for that exchange's token alone.
- `SignInAdapter` takes an optional third type parameter for what an access token carries, which `createClient` receives; it defaults to the grant's props.
- `createClient` receives the grant's props as a second argument, so a client can act as the signed-in user instead of a shared credential.

### Changed

- **Breaking:** `createMcpWorker` requires `signIn` and infers its type arguments; `requireAllowedEmails` moves into `googleSignIn`. The README's upgrade section has the steps.
- **Breaking:** a grant's props are an envelope, `{ user: { id, label }, upstream }`. Grants issued before the upgrade answer `invalid_token`, so their users sign in again once.
- The OAuth `state` is a bare nonce; the authorization request travels in an encrypted `__Host-mcp-auth-flow` cookie instead.
- Sign-in cookies carry the `__Host-` prefix. Sign-ins in progress at upgrade fail once, and approved clients see the approval dialog once more.
- Every response from the sign-in routes refuses to be framed.
- `POST /authorize` refuses an approval whose `Origin` isn't the server's own.
- Failed Google calls answer a fixed message and log the status instead of Google's response body.

### Removed

- `createGoogleHandler`, `GoogleHandlerEnv` and `Props`. Use `googleSignIn` and `GoogleProps`.

## [0.4.1] - 2026-08-24

### Fixed

- `HttpClient` resolves an empty 204 that carries a JSON content type (Google's answer when a `fields` mask leaves nothing) to a bare success instead of failing it as invalid JSON.

## [0.4.0] - 2026-08-22

### Added

- Optional `ALLOWED_EMAILS` secret on `GoogleHandlerSecrets`: comma-separated exact addresses admitted at the OAuth callback, compared case-insensitively with whitespace around entries tolerated. Unset or blank admits anyone; when `HOSTED_DOMAIN` is also set, both checks apply.
- Optional `requireAllowedEmails` on `McpWorkerOptions`: when true, a blank or unset `ALLOWED_EMAILS` answers `/authorize` and `/callback` with a 503 instead of admitting anyone.

### Changed

- The OAuth callback refuses a sign-in whose userinfo `verified_email` is not `true`; both gates compare the address, so an unverified one no longer reaches them.

## [0.3.0] - 2026-08-14

### Added

- `route` accepts a string array, mounting the MCP endpoint on several paths at once; `['/mcp', '/']` keeps the canonical path and also answers at the bare subdomain root, so a dedicated `mcp.*` subdomain needs no `/mcp` suffix. Overlapping routes sort most-specific-first, and an empty array throws.

## [0.2.0] - 2026-08-07

### Changed

- The vendored `workers-oauth-utils` is typed by narrowing from `unknown`; the scoped `no-explicit-any` override is gone and the rule holds at `error` package-wide
- `ApprovalDialogOptions.state` is `object` and `ParsedApprovalResult.state` is `Record<string, unknown> & { oauthReqInfo?: unknown }`, both formerly `any`-typed. Passing state in accepts what it always did; reading the returned state now yields `unknown` values that need narrowing where `any` compiled unchecked
- `parseRedirectApproval` refuses a state whose `oauthReqInfo.clientId` is a truthy non-string; it previously wrote it into the approval cookie, which the cookie's own reader then rejected wholesale
- The repository and package are public; installing still needs a token with `read:packages`, but no repository access
- Lifted comments no longer point at the config test and grant figure that stayed in zendesk-mcp-cloudflare; they speak from the package's point of view

### Fixed

- The README install flow no longer 401s under pnpm 11: the committed `.npmrc` keeps only the registry mapping, and the credential moves to user-level config per environment

## [0.1.0] - 2026-08-05

### Added

- `createMcpWorker` factory on the root entry: per-request `McpServer` and client construction, once-per-isolate withheld-tools announcement, documented TTL and route defaults
- `./registry`: `toolFactory`, tool ceilings (`read < stage < write < delete`, `activate` undeclarable), `registerTools`/`registerAllTools`, `withErrorHandling`, `requireChanges`
- `./http`: `HttpClient` with the verb-driven retry policy, single-deadline bounding, and `Retry-After` handling; `HttpRequestError`
- `./oauth`: `createGoogleHandler` with the nonce-cookie CSRF binding, the vendored approval dialog, upstream OAuth helpers, UTF-8-safe base64 helpers
- All lifted as a pure copy from zendesk-mcp-cloudflare after its Phase A parameterization (zendesk-mcp-cloudflare#93); the five dead `ApprovalDialogOptions` cookie fields were dropped at lift time
