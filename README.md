# @levibe/mcp-worker

Shared MCP server infrastructure for Cloudflare Workers: a tool registry with reach-level ceilings, a retrying fetch transport, and OAuth for MCP clients with a pluggable sign-in (Google included), composed by one factory that returns the Worker to `export default`.

The modules were extracted from [zendesk-mcp-cloudflare](https://github.com/levibe/zendesk-mcp-cloudflare) after they had been running in production there. That repo's CLAUDE.md and this one carry the design arguments; this README covers what a consumer needs to get right.

## Surfaces

Subpath exports keep dependency reach honest. A consumer of `./registry` plus `./http` needs none of the optional peers.

| Import path                   | What it carries                                                                                                                                                                                                               | Runtime peers it needs                               |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `@levibe/mcp-worker`          | `createMcpWorker`, `googleSignIn` and the sign-in adapter types, plus everything `./registry` exports                                                                                                                         | all five                                             |
| `@levibe/mcp-worker/registry` | `toolFactory`, `ToolDefinition`, `registerTools`, `registerAllTools`, `announceWithheldTools`, `resolveCeilings`, `isWithinCeiling`, the level types, `withErrorHandling`, `requireChanges`, `McpToolResponse`, `InferParams` | zod (types only from `@modelcontextprotocol/server`) |
| `@levibe/mcp-worker/http`     | `HttpClient`, `HttpRequestError`, `HttpClientOptions`                                                                                                                                                                         | none                                                 |
| `@levibe/mcp-worker/oauth`    | `createSignInHandler`, `googleSignIn`, the adapter and props types, the upstream OAuth helpers, the approval dialog, the base64 helpers                                                                                       | hono, `@cloudflare/workers-oauth-provider`           |

## Installing

The package lives on GitHub Packages, which requires a token to install even public packages. The registry mapping is safe to commit; the credential is not, and since pnpm 11 it cannot be. pnpm refuses to expand environment variables in auth settings that come from a committed project-level `.npmrc`, because that file could route the secret to an attacker-controlled registry. It warns and then sends no Authorization header at all, so the install fails with a 401 that looks like a bad token rather than an ignored one.

Commit an `.npmrc` with only the mapping:

```
@levibe:registry=https://npm.pkg.github.com
```

Then add the dependency:

```bash
pnpm add @levibe/mcp-worker
```

The credential is a classic PAT with `read:packages`. The package is public, so the PAT needs that scope and nothing else (note that `gh auth token` does not carry it). What varies per environment is how the credential reaches pnpm from a source it still trusts, which means user-level config:

- **Locally**: put the credential in your user-level `~/.npmrc`, where pnpm still expands environment references:

  ```
  //npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_TOKEN}
  ```

- **GitHub Actions**: let `actions/setup-node` write the credential into a runner-owned user-level config, and pass the token to every step that runs pnpm (an env reference in config errors when the variable is unset, so job-level `env` is simplest):

  ```yaml
  - uses: actions/setup-node@v4
    with:
      registry-url: https://npm.pkg.github.com
      scope: '@levibe'
  - run: pnpm install --frozen-lockfile
    env:
      NODE_AUTH_TOKEN: ${{ secrets.PACKAGES_READ_TOKEN }}
  ```

- **Cloudflare Workers Builds**: three dashboard settings, all of them build-time values rather than runtime vars. Set `SKIP_DEPENDENCY_INSTALL=true` as a build variable, because Workers Builds otherwise runs its automatic dependency install before the build command executes, and that install 401s on this package before any credential could be configured (both deployed consumers hit exactly this on their first connected build). Set `GITHUB_PACKAGES_TOKEN` as a build secret rather than a plain build variable, so Workers Builds keeps the token masked in the build logs. Then have the build command authenticate and install itself, ahead of its deploy step:

  ```sh
  pnpm config set //npm.pkg.github.com/:_authToken "$GITHUB_PACKAGES_TOKEN" && pnpm install --frozen-lockfile
  ```

  `pnpm config set` writes the token into user-level config as a literal, so nothing depends on env-var expansion, and it is the same authenticate command the consumers' CI workflows run before their installs, so the two deploy paths cannot drift. The alternative, which avoids the skip variable: commit the credential reference as a separate file (say `.npmrc.build`) and set `NPM_CONFIG_USERCONFIG` pointing at that file alongside `GITHUB_PACKAGES_TOKEN`. Designating the file as user-level config is what makes pnpm willing to expand it, and the automatic install then authenticates by itself.

## Quick start

```ts
// src/tools/create-tool.ts: bind the registry to your client once.
import { toolFactory, type ToolDefinition } from '@levibe/mcp-worker/registry'
import type { MyClient } from '../my-client'

export const createTool = toolFactory<MyClient>()
export type MyToolDefinition = ToolDefinition<MyClient>
```

```ts
// src/index.ts: one config call builds the whole Worker.
import { createMcpWorker, googleSignIn } from '@levibe/mcp-worker'
import { MyClient } from './my-client'
import { toolCategories } from './tools'

export default createMcpWorker({
	server: { name: 'my-api', title: 'My API', version: '1.0.0' },
	toolCategories,
	signIn: googleSignIn({ requireAllowedEmails: true }),
	createClient: (env: Env, props) => new MyClient(env, props),
	ceilingsFrom: (env) => env.TOOL_CEILINGS,
})
```

No type arguments: the factory infers the env from `signIn` and your own functions (annotate `createClient`'s `env` with your `Env`), the client from `createClient`, and the props from `signIn`. An `Env` missing the secrets the adapter reads is a compile error.

The factory owns two invariants that fail silently under local testing and loudly under load: the `McpServer` and the client are rebuilt for every request, and the withheld-tools announcement runs once per isolate from inside `fetch`. Do not reconstruct this wiring by hand to save a dependency; the doc comment on `createMcpWorker` explains what goes wrong.

Defaults a deployment can override, each documented on `McpWorkerOptions`: `route` (`/mcp`; the OAuth resource is the request's origin followed by this path, so changing it on a live deployment signs every user out, and Claude's hosted connector needs a path rather than a bare root; the doc comment on `route` explains why), `refreshTokenTTL` (90 days; a risk-posture decision, so state your own number when your deployment has its own argument), `clientRegistrationTTL` (400 days), `accessTokenTTL` (the OAuth provider library's default of one hour; when `refresh` hands tools an upstream access token, return a per-exchange `accessTokenTTL` from `refresh` instead, as "Refresh" below describes), `cacheHints` (five minutes on `tools/list`), and `allowedOriginHostnames` (widen browser origins one hostname at a time, never with a wildcard). `googleSignIn` takes `requireAllowedEmails` (off; when true, a blank or unset `ALLOWED_EMAILS` refuses every sign-in instead of admitting anyone; state it on a deployment whose tools are not for strangers).

## Server metadata

`server` is MCP's `Implementation`, announced to clients as `serverInfo`, so clients that show a server's name and icon can use `title`, `websiteUrl` and `icons`. The Worker's favicon and consent page take their identity from it too:

```ts
server: {
	name: 'my-api',
	title: 'My API',
	version: '1.0.0',
	websiteUrl: 'https://example.com',
	// The PNG's bytes, base64-encoded, go after the comma.
	icons: [{ src: `data:image/png;base64,${ICON_BASE64}`, mimeType: 'image/png', sizes: ['128x128'] }],
},
```

The Worker also serves `/favicon.ico` from those icons: a PNG, WebP or JPEG given as a base64 `data:` URL (PNG first, then one not marked `theme: 'dark'`, then the largest by `sizes`), cached for a week. Remote URLs are never fetched, so with no raster data URL (none, only SVG, only links) `/favicon.ico` stays a 404. List a PNG data URL beside an SVG to get both. Keep a data-URL icon small, 64 pixels or so: `serverInfo` carries every icon in full on each `initialize`.

The consent page shows `title` (or `name`, without one) and a logo from `icons`: a raster or SVG `data:` URL or an http(s) URL, one not marked `theme: 'dark'` first, then the largest by `sizes`. A remote icon makes the page load it from its host, as a remote `logo` would; list a data-URL icon to keep the page self-contained. `approvalDialog.name` and `approvalDialog.logo` override them; `logo: ''` shows the name's initial instead.

With a `websiteUrl`, the logo and the footer's brand link to it in a new tab. `approvalDialog.website` overrides it; `website: ''` leaves them unlinked.

## Tool annotations

Every registered tool carries MCP annotations, the hints a client reads when deciding whether to ask the user before a call. Registration derives the ones a tool's level settles:

| Level            | Derived                                        |
| ---------------- | ---------------------------------------------- |
| `read`           | `readOnlyHint: true`                           |
| `stage`, `write` | `readOnlyHint: false`                          |
| `delete`         | `readOnlyHint: false`, `destructiveHint: true` |

State the rest (`title`, `idempotentHint`, `openWorldHint`, and `destructiveHint` on a `stage` or `write`) as `annotations` on the definition. A hint left unset takes the MCP spec's default, so a `stage` or `write` tool counts as destructive unless it says otherwise. To give every tool of a deployment the same hints, set them where you bind the factory:

```ts
const bind = toolFactory<MyClient>()

// This API's writes only ever add; none overwrites or removes anything.
export const createTool: typeof bind = (...args) => ({
	...bind(...args),
	annotations: { destructiveHint: false },
})
```

The level wins where the two disagree. `readOnlyHint` isn't accepted on a definition, and a `delete` stays destructive whatever it states, because a write marked read-only or a delete marked additive is one a client may run without asking.

## The consent page

Before sign-in, `/authorize` shows a consent page: the client and your server side by side, what the client will be able to do, Continue and Cancel, and where the user goes back to. `approvalDialog` configures it. Without it the page shows the server's title and logo, as "Server metadata" above describes, in neutral greys:

```ts
approvalDialog: {
	name: 'My App',
	permissions: [
		{ label: 'Tasks', access: 'See and add', detail: 'Only lists you can see.', icon: TASK_ICON },
	],
	limits: "{client} can't delete anything.",
	nextStep: "Next, you'll sign in with Google.",
	links: [{ label: 'Privacy', href: 'https://example.com/privacy' }],
	theme: { light: { accent: '#1A6272' }, dark: { accent: '#F8FBFB' } },
	logo: 'data:image/png;base64,…',
},
```

`ConsentServer` documents every field. Client-supplied values are escaped and a client appears only by the name it gave itself; a client with no name gets a warning to close the window unless the user started the connection. `logo` takes an https URL or a `data:image/…` URL; inline it to keep the page from loading anything from elsewhere. Claude and ChatGPT show their own icons by default (`KNOWN_CLIENTS`); `knownClients` replaces that list, so spread `KNOWN_CLIENTS` into yours to keep them. It matches the redirect URI the provider validated, never the name. `{client}` in `limits` becomes the client's name, or "This app" for a client that gave none. The markup fields (`icon`, `brandMark`, `decoration`, a choice's `icon`) and configured URLs go into the page as written, so keep them to your own constants.

### Choices

When a sign-in starts with a choice, such as which identity provider to use, `choices` puts it on the consent page: one button per choice in place of Continue, so the user consents and picks in one press.

```ts
approvalDialog: {
	name: 'My App',
	choices: [
		{ value: 'google', label: 'Continue with Google', icon: GOOGLE_ICON },
		{ value: 'apple', label: 'Continue with Apple', icon: APPLE_ICON },
	],
	nextStep: 'Use the account with the same email as your My App account.',
	nextStepDetail: 'Longer guidance, behind an info tip.',
},
```

`begin` receives the pressed value as `choice`, already checked against the list. A form naming no choice, or one no longer offered (such as a consent tab left open across the deploy that added choices), gets the page again and `begin` does not run. Values are lowercase letters, digits and hyphens, up to 32 characters, and unique, or `createSignInHandler` throws. With choices set, an already-approved client still sees the page, since the choice is made there. With choices, `nextStep` sits under the buttons as a note.

## Sign-in

`signIn` is required. `googleSignIn` signs users in through Google; a deployment whose users sign in to their own account on another upstream writes its own adapter:

```ts
import type { SignInAdapter } from '@levibe/mcp-worker'

export const mySignIn: SignInAdapter<MySecrets, MyProps> = {
	// After consent. `state` is this flow's nonce: send it upstream, or put it in your page's form.
	// `choice` is the consent page's pressed choice, when `approvalDialog.choices` is set.
	begin: (c, { state }) => ({ redirect: upstreamAuthorizeUrl(c.env, state) }),
	steps: [
		{
			method: 'GET',
			path: '/callback',
			// Runs only once `state` matches the nonce in this browser's flow cookie.
			run: async (c, { params, data }) => ({
				finish: { userId: '…', label: '…', props: await exchange(c.env, params.code) },
			}),
		},
	],
}
```

The shell owns consent, the flow cookie, the nonce check and every response, so an adapter cannot skip them. Steps return descriptors, not `Response`s: `{ redirect }` or `{ html }` (either may carry `data`, which the shell keeps in the sealed flow cookie for the next step), `{ refuse: { status, message } }` with a fixed message, `{ retry: { message } }`, or `{ finish }`. `retry`, from `begin` or a step, shows the consent page again for the same authorization request with the message above the buttons and ends the flow; use it for a failure the user can try again, such as cancelling at the upstream. Its message is fixed wording too, never the upstream's. A step that throws answers a fixed 502. `userId` must not contain `:`, which the OAuth provider's token format uses as a separator.

Every grant's props are an envelope, `{ user: { id, label }, upstream }`, where `upstream` is the adapter's own props. `createClient` receives them as its second argument, and a tool reads them through `getMcpAuthContext()`.

### Refresh

An adapter that holds an upstream session per grant adds `refresh`, which runs whenever a client exchanges a code or a refresh token at `/token`:

```ts
// Seconds left on an upstream access token, less a margin for clock skew and the request in flight.
const ttlFor = (expiresAt: number) => Math.floor(expiresAt - Date.now() / 1000) - 300

refresh: async ({ env, upstream, grant }) => {
	// grant.type is 'authorization_code' for the first token after sign-in, 'refresh_token' after.
	// Reuse the token sign-in got only while what's left of it covers the 60-second minimum.
	if (grant.type === 'authorization_code' && ttlFor(upstream.expiresAt) >= 60) {
		return {
			accessTokenUpstream: { accessToken: upstream.accessToken },
			accessTokenTTL: ttlFor(upstream.expiresAt), // what is left of the token sign-in got
		}
	}
	const session = await refreshUpstream(env, upstream.refreshToken) // throw SignInExpired if it's gone
	return {
		upstream: session, // the grant's props from now on, e.g. a rotated refresh token
		accessTokenUpstream: { accessToken: session.accessToken }, // only this access token's
		accessTokenTTL: ttlFor(session.expiresAt),
	}
}
```

`accessTokenUpstream` lets a tool hold the upstream access token while the upstream refresh token stays on the grant. Type the adapter as `SignInAdapter<Env, Grant, Token>` to say what an access token carries: `createClient` then receives `Token`, and `Grant` must satisfy `Token`, since a token issued without a split carries the grant's props. The third parameter defaults to the second, so an adapter that never splits needs no change. `accessTokenTTL` sets how long this exchange's MCP access token lives: keep it no longer than the upstream access token's remaining lifetime, with a margin, so a client refreshes before the token a tool holds expires. The upstream token is issued before the MCP one, so even its full lifetime is too long. Give whole seconds, at least 60: anything else is logged and corrected to the nearest value that is, rather than refused, so a rotation `refresh` already made isn't lost. Raising a short value to 60 can outlive the upstream token, so when too little is left, refresh upstream first, as the example does. Absent, `createMcpWorker`'s `accessTokenTTL` applies.

Throw `SignInExpired` when the upstream session has ended: the grant is revoked and the client is told `invalid_grant`, which sends the user back through sign-in. Any other throw answers `temporarily_unavailable` and keeps the grant, so an upstream outage doesn't disconnect anyone. `googleSignIn` has no `refresh`; a periodic re-check of the Google account would go there.

Two exchanges for one grant can run at once (a client retrying a refresh it thinks failed, or presenting its previous refresh token, which the provider still accepts), and the provider writes the grant back without a compare-and-set. So `refresh` may see the same upstream refresh token twice, and the last write wins. An upstream that rotates refresh tokens works only if presenting a superseded one again re-issues the same successor rather than revoking the session. Where it can't, throw a plain error on a reuse rejection, not `SignInExpired`, so the duplicate request fails as `temporarily_unavailable` and the grant survives. A KV lock wouldn't serialize these: KV is eventually consistent.

Bound that, though. A duplicate's rejection is a one-off, but if a rotated refresh token is ever lost (the grant write after the exchange failing, say), every later refresh is rejected as reuse, and without a bound the grant answers `temporarily_unavailable` until its refresh token lapses (90 days by default). Note the first reuse rejection of each upstream refresh token (in KV under a hash of the token, say, with a TTL no shorter than the grant's refresh token's, so a client that retries rarely still reaches the bound). When a reuse rejection finds a note for the same token more than ten minutes old, throw `SignInExpired` so the user signs in again. A duplicate presents a token the winning refresh already rotated away, which the grant never presents again; a lost rotation presents the same token every time.

## The companion env.d.ts

`wrangler types` generates an `Env` with bindings and plain vars only. Secrets set through the dashboard or `wrangler secret put` never appear in it, so on day one `createMcpWorker` fails to fit your `Env` to the secrets `signIn` reads, with an error that reads like a broken package rather than a missing field. Hand-maintain a companion `env.d.ts` that merges the secret contract into the generated interface. The shell needs `COOKIE_ENCRYPTION_KEY`; `googleSignIn` adds the Google ones:

```ts
// env.d.ts, committed. Keep in sync with the secrets you actually set.
interface Env {
	GOOGLE_CLIENT_ID: string
	GOOGLE_CLIENT_SECRET: string
	COOKIE_ENCRYPTION_KEY: string
	// Optional: restricts Google sign-in to a single hosted domain.
	HOSTED_DOMAIN?: string
	// Optional: restricts Google sign-in to a comma-separated list of exact addresses.
	ALLOWED_EMAILS?: string
}
```

## Upgrading to the sign-in adapters

- Replace `requireAllowedEmails` at the top level with `signIn: googleSignIn({ requireAllowedEmails })`, or `googleSignIn()` without it.
- Drop the explicit type arguments to `createMcpWorker` and annotate `createClient`'s `env` instead.
- Read the Google props as `props.upstream` (`email`, `accessToken`, and `name` when Google supplies one) and the signed-in user as `props.user`.
- Every grant issued before the upgrade answers `invalid_token` once and its user signs in again, because its props predate the envelope. Flows in progress at deploy also fail once.

## Upgrading to 0.7

0.7 moves to `@cloudflare/workers-oauth-provider` 1.x, which binds every token to one canonical resource.

- Install `@cloudflare/workers-oauth-provider@^1.4.2`. `hono` 5 is supported alongside 4.
- `route` takes one path. An array is a type error.
- The factory returns `{ fetch, purgeExpiredData }` rather than the provider instance. `export default` works as before.
- `purgeExpiredData` returns a `cursor` while a sweep is unfinished; see "Sweeping expired grants" below.
- Nobody is signed out: the resource is `https://<host>/mcp`, the value 0.x advertised and existing grants carry. A grant bound to the bare origin, from a client that discovered through `/.well-known/oauth-protected-resource` before 0.6, fails its next refresh with `invalid_grant` and that user signs in once.

## The OAUTH_KV assumption

The OAuth provider library looks up its KV namespace by the literal binding name `OAUTH_KV`. Nothing in the types enforces this, so a differently named binding fails at request time, not at deploy time. Bind it exactly:

```jsonc
"kv_namespaces": [{ "binding": "OAUTH_KV", "id": "..." }]
```

### Sweeping expired grants

KV expires most records by itself. `purgeExpiredData` sweeps what it misses (grants whose client is gone, tokens whose grant is gone) one batch per call, and returns a `cursor` until the sweep is done. Keep it between runs, or every run re-checks the same first batch:

```ts
const worker = createMcpWorker({/* … */})

export default {
	fetch: worker.fetch,
	async scheduled(_event, env) {
		const cursor = (await env.OAUTH_KV.get('purge-cursor')) ?? undefined
		const result = await worker.purgeExpiredData(env, { batchSize: 100, cursor })
		if (result.cursor) await env.OAUTH_KV.put('purge-cursor', result.cursor)
		else await env.OAUTH_KV.delete('purge-cursor')
	},
} satisfies ExportedHandler<Env>
```

## The double-wrap trap

`registerTools` applies `withErrorHandling` to every handler already. A handler that wraps its own result gets encoded a second time: the inner response becomes the text of the outer one, `isError` is buried where no client can see it, and a write the upstream API rejected reads back as a success. Nothing about it looks wrong until a write fails, which is how it once eroded onto every write handler in the zendesk tree at once.

Handlers return the client's result and pass a worded confirmation as the final argument to `createTool`. Hold the line with lint; this package carries the same guard internally:

```js
// eslint.config.mjs
{
	files: ['src/**/*.ts'],
	ignores: ['src/**/*.test.ts'],
	rules: {
		'no-restricted-imports': [
			'error',
			{
				patterns: [
					{
						group: ['@levibe/mcp-worker', '@levibe/mcp-worker/*'],
						importNames: ['withErrorHandling'],
						message:
							'registerTools wraps every handler in withErrorHandling already. Wrapping again encodes the response as text and drops its isError, reporting a failed write as a success. Return the client result and pass a successMessage to your createTool instead.',
					},
				],
			},
		],
	},
}
```

## Server and handler options

`serverOptions` goes to `new McpServer` and `handlerOptions` to `createMcpHandler`:

```ts
export default createMcpWorker({
	// …
	serverOptions: { instructions: 'Search before you create.', maxToolInputElements: 2_000 },
	handlerOptions: { onerror: (error) => console.error('mcp handler', error) },
})
```

`maxToolInputElements` defaults to 10,000, where the SDK leaves it unlimited (GHSA-46jr-4wx8-v453): a tool call whose arguments hold more array elements and object members, counting keys at every level including the top, answers `isError` without the tool running. `maxRequestBodySize` limits what a request can make the Worker read only together with `legacy: 'reject'`, which refuses 2025-era clients. Without it, `agents` reads every request up to 4 MiB to decide whether it is a 2025-era request before the limit applies. The doc comments on both options give the reasoning.

## Peer dependencies and the two-zod hazard

Everything whose types or instances cross the package boundary is a peer, never a dependency: zod, `@modelcontextprotocol/server`, and optionally `agents`, `hono`, and `@cloudflare/workers-oauth-provider`. zod is the load-bearing one. `ZodRawShape` crosses in `ToolDefinition.schema`, and two zod instances break `instanceof` and inference in ways that surface far from the cause. After installing, `pnpm why zod` should find exactly one version.

`@modelcontextprotocol/server` must be 2.3.0 or later, the first release with `maxToolInputElements` (see "Server and handler options"). `agents` pins its own server peer to one exact version, 2.4.0 from 0.32 through 0.37, so pnpm reports an unmet peer for any other. Allow the version you install in `pnpm-workspace.yaml`:

```yaml
peerDependencyRules:
  allowedVersions:
    'agents>@modelcontextprotocol/server': '2.5.0'
```

npm refuses the same conflict with `ERESOLVE`; the equivalent there is an `overrides` entry in `package.json`, `"agents": { "@modelcontextprotocol/server": "$@modelcontextprotocol/server" }`.

The same hazard is why `pnpm link` must not be used to verify this package against a consumer: a linked package resolves imports through its own `node_modules`, which holds its devDependency copy of zod, so a linked run executes the exact two-instance topology the peer strategy exists to prevent. Verify with `pnpm pack` and a tarball install instead. Linking stays useful only for type-checking during the inner loop.

## Invariants the code holds

Worth knowing before changing anything, because each one looks refactorable into something worse:

- **`errorFromResponse` is the single construction site** for transport errors raised once a response is in hand. The status and `Retry-After` are read off the `Response` itself rather than passed by a call site that has to remember to. Raising an `HttpRequestError` by hand inside that `try` makes a refusal the API stated plainly read as a request that never got an answer, and it gets sent again.
- **`activate` has no rank.** The level vocabulary is `read < stage < write < delete`, plus `activate`, which no tool can declare and no ceiling can permit. "This server never activates anything" is a type, not a habit. A consumer that does activate things argues for its own declarable subset rather than forking the vocabulary.
- **The retry policy is not configurable.** The status sets, timeouts, ladder, jitter, and spread are internal constants with their arguments attached in `http-client.ts`. The sets exist precisely so nobody adds 504 back to the write set; consumer-supplied sets would mean the package could no longer hold that line anywhere.
- **One OAuth provider per hostname.** The provider takes its canonical resource, every token's audience, when it is built, and compares it exactly, while the factory runs at module scope where no hostname is known. So `fetch` builds a provider per origin on first use, with `${origin}${route}` as the resource: what 0.x advertised at that hostname, and so what existing grants carry. A single provider with a hardcoded hostname, or a trailing slash, signs users out. The provider serves metadata only for that resource, so the path-less `/.well-known/oauth-protected-resource`, which once advertised the bare origin, answers 404.

## Development

```bash
pnpm install             # no token needed: nothing here installs from GitHub Packages
pnpm run validate        # type-check, lint, format:check, test, build
pnpm run test:watch      # re-run on change
pnpm run test:coverage   # coverage report (text plus coverage/index.html)
```

Releasing: commit `Bump version to X.Y.Z` with a CHANGELOG entry, tag `vX.Y.Z`, create the GitHub Release. The publish workflow validates, checks the version against the tag, and publishes to GitHub Packages. Consumers that adopt a release within 7 days of publish need an exact `minimumReleaseAgeExclude` pin with a dated comment, per the house self-expiring convention.
