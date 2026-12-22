import type { ClientInfo } from '@cloudflare/workers-oauth-provider'
import { describe, expect, it } from 'vitest'
import type { ConsentServer } from './consent-page'
import {
	type ApprovalDialogOptions,
	type ConsentAgain,
	renderApprovalDialog,
	renderConsentAgain,
} from './workers-oauth-utils'

type RenderOptions = {
	clientName?: string
	redirectUri?: string
	server?: Partial<ConsentServer>
}

const dialogOptions = (options: RenderOptions): ApprovalDialogOptions => ({
	client:
		options.clientName === undefined
			? null
			: ({ clientId: 'client-a', clientName: options.clientName } as ClientInfo),
	server: { name: 'Widget', ...options.server },
	redirectUri: options.redirectUri,
	state: { oauthReqInfo: { clientId: 'client-a' } },
})

const render = (options: RenderOptions = {}) =>
	renderApprovalDialog(
		new Request('https://mcp.example.com/authorize'),
		dialogOptions(options),
	).text()

/** The page the sign-in shell shows again after a failure, for the approval path. */
const renderAgain = (again: ConsentAgain) =>
	renderConsentAgain(
		new Request('https://mcp.example.com/authorize'),
		dialogOptions({}),
		again,
	).text()

const PERMISSIONS: ConsentServer['permissions'] = [
	{ label: 'Tasks', access: 'See and add', detail: 'Only lists you can see.' },
	{ label: 'Notes', access: 'See' },
]

describe('consent page heading', () => {
	it('names the client by the name it gave', async () => {
		const html = await render({ clientName: 'Claude' })

		expect(html).toContain('<h1>Connect Claude to Widget</h1>')
		expect(html).toContain('<title>Connect Claude to Widget</title>')
		expect(html).not.toContain('class="caution"')
	})

	it('escapes a client name, which the client chose', async () => {
		const html = await render({ clientName: '<img src=x onerror=alert(1)>' })

		expect(html).not.toContain('<img src=x')
		expect(html).toContain('Connect &lt;img src=x onerror=alert(1)&gt; to Widget')
	})

	// A client that names itself nothing is the shape a phishing link takes, so the page says so
	// and asks the user whether they started this.
	it.each([
		['no client record', undefined],
		['an empty name', ''],
		['a name of only spaces', '   '],
	])('warns about an unnamed app for %s', async (_label, clientName) => {
		const html = await render({ clientName })

		expect(html).toContain('<h1>Connect an app to Widget</h1>')
		expect(html).toContain('<title>Connect an app to Widget</title>')
		expect(html).toContain('class="caution" role="note"')
		expect(html).toContain('If someone sent you this link, close this window.')
	})
})

describe('consent page permissions', () => {
	it('lists each area with its access, escaped', async () => {
		const html = await render({
			clientName: 'Claude',
			server: { permissions: [{ label: 'Tasks & lists', access: 'See <all>' }] },
		})

		expect(html).toContain('<h2>Claude can use your</h2>')
		expect(html).toContain('<span class="area">Tasks &amp; lists</span>')
		expect(html).toContain('<span class="access">See &lt;all&gt;</span>')
	})

	it('gives a row with detail an info button tied to its tip, and a row without none', async () => {
		const html = await render({ server: { permissions: PERMISSIONS } })

		expect(html).toContain('popovertarget="tip-0" aria-label="More about Tasks"')
		expect(html).toContain('id="tip-0" popover')
		expect(html).toContain('>Only lists you can see.</div>')
		expect(html).not.toContain('tip-1')
	})

	it('shows the limits line only when it is configured', async () => {
		const without = await render({ server: { permissions: PERMISSIONS } })
		const with_ = await render({
			server: { permissions: PERMISSIONS, limits: "It can't delete anything." },
		})

		expect(without).not.toContain('class="limits"')
		expect(with_).toContain('<p>It can&#039;t delete anything.</p>')
	})

	it('names the client in the limits line, and an unnamed one as this app', async () => {
		const server = { permissions: PERMISSIONS, limits: "{client} can't delete anything." }

		expect(await render({ clientName: 'Claude <3', server })).toContain(
			'<p><strong>Claude &lt;3</strong> can&#039;t delete anything.</p>',
		)
		expect(await render({ server })).toContain('<p>This app can&#039;t delete anything.</p>')
		// A replacement string would read `$&` and its kin as patterns; the name goes in as written.
		expect(await render({ clientName: 'A$$B$&', server })).toContain(
			'<p><strong>A$$B$&amp;</strong> can&#039;t delete anything.</p>',
		)
	})

	// The page's script corrects this to whether the list overflows on the screen it is on.
	it('marks a list long enough to scroll on most screens to fade at the bottom', async () => {
		const row = { label: 'Area', access: 'See' }
		const short = await render({ server: { permissions: Array(8).fill(row) } })
		const long = await render({ server: { permissions: Array(9).fill(row) } })

		expect(short).toContain('class="perms"')
		expect(long).toContain('class="perms long"')
	})

	it('falls back to the description when there are no permissions to list', async () => {
		const html = await render({ server: { description: 'Reads your widgets.' } })

		expect(html).toContain('<p class="description">Reads your widgets.</p>')
		expect(html).not.toContain('class="perms')
	})
})

describe('consent page return line', () => {
	it.each([
		['the host of an https redirect', 'https://claude.ai/api/mcp/auth_callback', 'claude.ai'],
		[
			'a loopback redirect as this computer',
			'http://127.0.0.1:33418/callback',
			'an app on this computer',
		],
		[
			'localhost as this computer',
			'http://localhost:6274/oauth/callback',
			'an app on this computer',
		],
		// A name that only starts like a loopback address is somebody's host.
		[
			'a host that starts with 127. by its name',
			'https://127.example.com/callback',
			'127.example.com',
		],
		[
			'a custom scheme as this device',
			'cursor://anysphere.cursor-mcp/oauth/callback',
			'the app on this device',
		],
	])('names %s', async (_label, redirectUri, said) => {
		const html = await render({ clientName: 'Claude', redirectUri })

		expect(html).toContain(`you'll go back to <strong>${said}</strong>`)
	})

	it('says nothing when it was given no redirect URI', async () => {
		const html = await render({ clientName: 'Claude' })

		expect(html).not.toContain('class="return"')
	})
})

describe('consent page client icon', () => {
	const knownClients = [{ hosts: ['claude.ai'], icon: '/icons/claude.png' }]

	it("shows a known client's icon when the validated redirect is on its host", async () => {
		const html = await render({
			clientName: 'Claude',
			redirectUri: 'https://claude.ai/api/mcp/auth_callback',
			server: { knownClients },
		})

		expect(html).toContain('<img class="client-tile client-icon" src="/icons/claude.png" alt="">')
	})

	// The name is the client's claim and the host is what the provider checked, so a client that
	// calls itself Claude from somewhere else gets its initial, not Claude's icon.
	it.each([
		['another host', 'https://claude.ai.example.com/callback'],
		['plain http on the right host', 'http://claude.ai/callback'],
		['a URI that does not parse', 'not a url'],
	])('shows the initial instead for %s', async (_label, redirectUri) => {
		const html = await render({ clientName: 'Claude', redirectUri, server: { knownClients } })

		expect(html).not.toContain('/icons/claude.png')
		expect(html).toContain('<span class="client-tile initial">C</span>')
	})

	it('recognises Claude and ChatGPT by default', async () => {
		for (const redirectUri of [
			'https://claude.ai/api/mcp/auth_callback',
			'https://chatgpt.com/connector_platform_oauth_redirect',
		]) {
			const html = await render({ clientName: 'Claude', redirectUri })

			expect(html).toMatch(/<img class="client-tile client-icon" src="data:image\/webp;base64,/)
		}
	})

	it('shows every client by its initial when knownClients is empty', async () => {
		const html = await render({
			clientName: 'Claude',
			redirectUri: 'https://claude.ai/api/mcp/auth_callback',
			server: { knownClients: [] },
		})

		expect(html).not.toContain('<img class="client-tile client-icon"')
		expect(html).toContain('<span class="client-tile initial">C</span>')
	})

	it.each([
		['a PNG data URL', 'data:image/png;base64,iVBORw0KGgo='],
		['an SVG data URL', 'data:image/svg+xml;base64,PHN2Zz4='],
		['an https URL', 'https://example.com/logo.png'],
	])('shows a logo given as %s', async (_label, logo) => {
		const html = await render({ server: { name: 'widget', logo } })

		expect(html).toContain(`<img class="server-logo" src="${logo}"`)
	})

	it('escapes an unencoded SVG data URL logo for the attribute', async () => {
		const html = await render({
			server: {
				name: 'widget',
				logo: `data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>`,
			},
		})

		expect(html).toContain(
			'src="data:image/svg+xml,&lt;svg xmlns=&quot;http://www.w3.org/2000/svg&quot;/&gt;"',
		)
	})

	it('shows the app glyph for a client with no name', async () => {
		const html = await render()

		expect(html).toMatch(/<span class="client-tile"><svg/)
	})

	it.each([
		['a logo that is not a URL', { name: 'widget', logo: 'not a url' }, 'W'],
		['a data URL that is not an image', { name: 'widget', logo: 'data:text/html,<b>hi</b>' }, 'W'],
		['a javascript URL', { name: 'widget', logo: 'javascript:alert(1)' }, 'W'],
		['a blank name', { name: ' ' }, '?'],
	])("shows the server's initial for %s", async (_label, server, said) => {
		const html = await render({ server })

		expect(html).not.toContain('class="server-logo"')
		expect(html).toContain(`<span class="client-tile initial">${said}</span>`)
	})

	it("shows the server's initial when it has no logo", async () => {
		const html = await render({ server: { name: 'widget' } })

		expect(html).toContain('<span class="client-tile initial">W</span>')
	})
})

describe('consent page theme and chrome', () => {
	it('renders neutral colours for both schemes when unconfigured', async () => {
		const html = await render()

		expect(html).toContain('color-scheme:light dark')
		expect(html).toContain('--accent:light-dark(#18181B,#F4F4F5);')
	})

	it("lays a consumer's colours over the neutral ones, per scheme", async () => {
		const html = await render({
			server: { theme: { light: { accent: '#1A6272' }, dark: { page: '#082833' } } },
		})

		expect(html).toContain('--accent:light-dark(#1A6272,#F4F4F5);')
		expect(html).toContain('--page:light-dark(#F7F7F8,#082833);')
	})

	it('keeps a configured value from closing the style element', async () => {
		const html = await render({
			server: { theme: { light: { accent: 'red;}</style><script>alert(1)</script>' } } },
		})

		expect(html).not.toContain('<script>alert(1)')
		expect(html).toContain(
			'--accent:light-dark(red;}\\3c /style>\\3c script>alert(1)\\3c /script>,',
		)
	})

	// A data URL carries `;` and, unencoded, `<`, and dropping either would blank the image.
	it('keeps a data URL backdrop readable', async () => {
		const html = await render({
			server: {
				theme: {
					backdrop: {
						light: 'url("data:image/svg+xml;base64,PHN2Zz4=")',
						dark: `url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'/>")`,
					},
				},
			},
		})

		expect(html).toContain('background:url("data:image/svg+xml;base64,PHN2Zz4=");')
		expect(html).toContain(
			`background:url("data:image/svg+xml;utf8,\\3c svg xmlns='http://www.w3.org/2000/svg'/>")}`,
		)
	})

	it('puts a backdrop behind the page, with its own dark variant', async () => {
		const html = await render({
			server: { theme: { backdrop: { light: 'linear-gradient(white, mint)', dark: 'black' } } },
		})

		expect(html).toContain('html{background:var(--page)}')
		expect(html).toContain("body::before{content:'';background:linear-gradient(white, mint);")
		// A colour is valid only as the last layer, so the page colour is on `html`, not after it.
		expect(html).toContain('@media (prefers-color-scheme:dark){body::before{background:black}}')
	})

	// On `body` itself the backdrop would stop `body`'s background reaching the canvas, and a
	// decoration at z-index -1 would paint under it: drawn, and never seen.
	it('paints the backdrop on its own layer below a decoration', async () => {
		const html = await render({
			server: { theme: { backdrop: { light: 'black' } }, decoration: '<canvas></canvas>' },
		})

		expect(html).toContain('position:fixed;inset:0;z-index:-2;')
		expect(html).toMatch(/body\{[^}]*\}/)
		expect(html.match(/body\{[^}]*\}/)?.[0]).not.toContain('background')
	})

	it('gives a dark-only backdrop its layer, painted only in dark mode', async () => {
		const html = await render({ server: { theme: { backdrop: { dark: 'black' } } } })

		expect(html).toContain("body::before{content:'';position:fixed;inset:0;z-index:-2;")
		expect(html).toContain('@media (prefers-color-scheme:dark){body::before{background:black}}')
		expect(html).toMatch(/body\{[^}]*\}/)
		expect(html.match(/body\{[^}]*\}/)?.[0]).not.toContain('background')
	})

	it('shows the footer, brand mark and links only when links are configured', async () => {
		const bare = await render()
		const html = await render({
			server: {
				brandMark: '<svg id="mark"></svg>',
				links: [{ label: 'Privacy', href: 'https://example.com/privacy?a=1&b=2' }],
			},
		})

		expect(bare).not.toContain('<footer>')
		expect(await render({ server: { links: [{ label: 'Help', href: '/help' }] } })).toContain(
			'<span class="brand">Widget</span>',
		)
		expect(html).toContain('<span class="brand"><svg id="mark"></svg>Widget</span>')
		expect(html).toContain(
			'<a href="https://example.com/privacy?a=1&amp;b=2" target="_blank" rel="noopener noreferrer" aria-label="Privacy (opens in a new tab)">Privacy</a>',
		)
	})

	it('links the logo and the brand to the website in a new tab, without sending a referrer', async () => {
		const html = await render({
			server: {
				logo: 'https://example.com/logo.png',
				website: 'https://example.com/?a=1&b=2',
				links: [{ label: 'Help', href: '/help' }],
			},
		})
		const link = (className: string) =>
			`<a class="${className}" href="https://example.com/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer" aria-label="Widget website (opens in a new tab)">`

		expect(html).toContain(`${link('logo-link')}<img class="server-logo"`)
		expect(html).toContain(`${link('brand')}Widget</a>`)
	})

	it.each([
		['no website', undefined],
		['an empty website', ''],
		['a javascript: website', 'javascript:alert(1)'],
	])('leaves the logo and the brand unlinked with %s', async (_label, website) => {
		const html = await render({ server: { website, links: [{ label: 'Help', href: '/help' }] } })

		expect(html).not.toContain('Widget website')
		expect(html).toContain('<span class="brand">Widget</span>')
	})

	it('puts the decoration at the end of the body and the next step under the buttons', async () => {
		const html = await render({
			server: { decoration: '<canvas id="hills"></canvas>', nextStep: "Next, you'll sign in." },
		})

		expect(html).toMatch(/<canvas id="hills"><\/canvas>\n<\/body>/)
		expect(html).toContain('<p class="next">Next, you&#039;ll sign in.</p>')
	})
})

describe('consent page choices', () => {
	const CHOICES: ConsentServer['choices'] = [
		{ value: 'google', label: 'Continue with Google', icon: '<svg id="g"></svg>' },
		{ value: 'apple', label: 'Continue with <Apple>' },
	]

	// A choice posts `choice` and no `decision`, which the parse reads as an approval, so it can
	// never be read as a decline and Cancel stays the one way to decline.
	it('replaces Continue with one approving submit button per choice', async () => {
		const html = await render({ server: { choices: CHOICES } })

		expect(html).not.toContain('>Continue<')
		expect(html).toContain(
			'<button type="submit" name="choice" value="google" class="choice"><span class="choice-icon" aria-hidden="true"><svg id="g"></svg></span><span>Continue with Google</span></button>',
		)
		expect(html).toMatch(/<button type="submit" name="choice" value="apple" class="choice">/)
		expect(html).not.toMatch(/name="choice"[^>]*name="decision"/)
	})

	it('escapes a choice label', async () => {
		const html = await render({ server: { choices: CHOICES } })

		expect(html).toContain('<span>Continue with &lt;Apple&gt;</span>')
	})

	it('keeps Cancel posting a decline to the deny path, as a quieter button', async () => {
		const html = await render({ server: { choices: CHOICES } })

		expect(html).toContain(
			'<button type="submit" name="decision" value="deny" formaction="/authorize/deny" class="deny quiet">Cancel</button>',
		)
	})

	// With choices the line under the buttons guides which to pick, so it sits after the buttons
	// as a note, with its detail behind a tip.
	it('shows the next step as a note with its detail behind a tip', async () => {
		const html = await render({
			server: {
				choices: CHOICES,
				nextStep: 'Use the account with your email.',
				nextStepDetail: 'Hidden addresses <make> new accounts.',
			},
		})

		expect(html).toMatch(
			/<\/div>\n<p class="note">Use the account with your email\. <button type="button" class="info" popovertarget="tip-next"/,
		)
		expect(html).toContain(
			'<span class="tip" id="tip-next" popover style="position-anchor:--tip-next">Hidden addresses &lt;make&gt; new accounts.</span>',
		)
		expect(html).not.toContain('<p class="next">')
	})

	it('puts a next step detail behind a tip without choices too', async () => {
		const html = await render({ server: { nextStep: 'Next, sign in.', nextStepDetail: 'More.' } })

		expect(html).toMatch(/<p class="next">Next, sign in\. <button type="button" class="info"/)
	})

	// The browser builds the form data after the submit event and leaves out a disabled
	// submitter, so disabling the pressed button would drop the choice and the approval with it.
	it('marks a pressed choice busy without ever disabling a button', async () => {
		const html = await render({ server: { choices: CHOICES } })

		expect(html).toContain("pressed.setAttribute('aria-busy', 'true')")
		// Cancel is never held back, and the hold lifts by itself if the navigation never happens.
		expect(html).toContain("querySelectorAll('.actions > .choice')")
		expect(html).toContain('setTimeout(reset, 10000)')
		expect(html).not.toMatch(/\.disabled\s*=|setAttribute\('disabled'/)
	})
})

describe('consent page shown again after a failed sign-in', () => {
	it('shows the message as an alert at the top of the card', async () => {
		const html = await renderAgain({ error: 'That <didn’t> work.' })

		expect(html).toMatch(
			/class="card">\n<div class="caution" role="alert">.*<span>That &lt;didn’t&gt; work\.<\/span><\/div>/,
		)
	})

	it('posts where consent posts', async () => {
		const html = await renderAgain({ error: 'Try again.' })

		expect(html).toContain('<form method="post" action="/authorize" class="card">')
		expect(html).toContain('formaction="/authorize/deny"')
	})

	it('rewrites its history entry, with nothing in the URL able to close the script', async () => {
		const html = await renderAgain({
			error: 'Try again.',
			historyUrl: '/authorize?state=</script><script>alert(1)',
		})

		expect(html).toContain(
			`<script>history.replaceState(null, '', "/authorize?state=\\u003c/script>\\u003cscript>alert(1)")</script>`,
		)
		expect(html).not.toContain('</script><script>alert(1)')
	})

	it('leaves history alone and shows no alert by default', async () => {
		const html = await render()

		expect(html).not.toContain('history.replaceState')
		expect(html).not.toContain('role="alert"')
	})
})
