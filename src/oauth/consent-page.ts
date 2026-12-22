/**
 * The consent page: who is asking, what they will be able to do, and the form that approves or
 * declines. The shell owns its structure and every part a client can influence; a consumer brings
 * its identity and look through `ConsentServer`, and with none of it the page renders in neutral
 * greys.
 *
 * Everything a client supplies is escaped, and the client is named only by the name it gave
 * itself. The fields marked as markup (`icon`, `brandMark`, `decoration`) and the URLs a consumer
 * configures go in as written, so they must be the consumer's own constants and never anything a
 * request carried.
 *
 * The info tips are native popovers placed with CSS anchor positioning (a browser without it
 * centres the tip instead), and dark mode is `light-dark()` over each colour. The page's one
 * script times the tips on hover; without it a click still opens them.
 */
import { KNOWN_CLIENTS, type KnownClient } from './client-icons'
import { sanitizeHtml, sanitizeUrl } from './html'

/** One row of what the client will be able to do: an area of the product and its access there. */
export interface ConsentPermission {
	/** The area, such as "Tasks". */
	label: string
	/** What the client can do there, such as "See, add and mark done". */
	access: string
	/** Shown behind the row's info button. */
	detail?: string
	/**
	 * The inner markup of a 24×24 stroke icon, such as Lucide's `<path d="…"/>` elements. Inserted
	 * as markup, so it must be the consumer's own constant.
	 */
	icon?: string
}

/** The page's colours. Every one is a CSS colour. */
export interface ConsentColors {
	/** Behind everything, where `backdrop` doesn't cover. */
	page: string
	/** The card. */
	surface: string
	text: string
	/** Secondary text: the access column, the notes. */
	muted: string
	/** Section labels, the footer, the info buttons. */
	faint: string
	/** The primary button. */
	accent: string
	/** The primary button under the pointer: lit up from `accent`, keeping its hue. */
	accentHover: string
	/** Text on the primary button. */
	onAccent: string
	/** The Cancel button. */
	secondary: string
	/** The Cancel button under the pointer. */
	secondaryHover: string
	/** Behind each row's icon. */
	tile: string
	/** The row icons themselves. */
	tileText: string
	border: string
	link: string
	/** The info tip's background; its text is `page`. */
	tip: string
}

export interface ConsentTheme {
	light?: Partial<ConsentColors>
	dark?: Partial<ConsentColors>
	/**
	 * A CSS `background` value laid over `page`, one per scheme: gradients, an SVG data URL. It is
	 * painted on a fixed layer at `z-index: -2`, so a `decoration` at `-1` shows in front of it.
	 */
	backdrop?: { light?: string; dark?: string }
}

/**
 * One of the buttons that replace Continue when a server's sign-in starts with a choice, such as
 * which identity provider to use. Drawn outlined on the card, the outline mixing `faint` into
 * `surface` (60% light, 85% dark), which holds it at APCA Lc 45 or more in both schemes for the
 * neutral colours and for Momentum's; a theme whose `faint` sits much closer to its `surface`
 * should check its own.
 */
export interface ConsentChoice {
	/**
	 * Posted as `choice` and handed to the adapter's `begin`. Lowercase letters, digits and `-`, at
	 * most 32 characters, and unique among the choices; `createSignInHandler` refuses anything else.
	 */
	value: string
	/** The button's text, such as "Continue with Google". */
	label: string
	/**
	 * A whole `<svg>` shown before the label at 20×20, such as the provider's mark. Inserted as
	 * markup, so it must be the consumer's own constant.
	 */
	icon?: string
}

/** The server as its consent page shows it: its name, and optionally how the page looks. */
export interface ConsentServer {
	name: string
	/** Shown under the heading when there are no `permissions` to list. */
	description?: string
	/**
	 * An absolute http(s) URL, or a `data:image/…` URL to inline the logo so the page loads nothing
	 * from elsewhere. Anything else is dropped and the name's initial shows instead.
	 */
	logo?: string
	/**
	 * The server's website, an absolute http(s) URL; anything else is dropped. The logo beside the
	 * heading and the brand in the footer link to it, in a new tab.
	 */
	website?: string
	/** What the client will be able to do, one row per area. */
	permissions?: ConsentPermission[]
	/**
	 * One sentence on what it can't, under the rows. `{client}` in it becomes the client's name, or
	 * "This app" for a client that gave none, so put it first: "{client} can't delete anything."
	 */
	limits?: string
	/** One line under the buttons on what comes next, such as which sign-in follows. */
	nextStep?: string
	/** Shown behind an info button after `nextStep`, for what doesn't fit in one line. */
	nextStepDetail?: string
	/**
	 * Replaces Continue with one button per choice; the one pressed reaches the adapter's `begin`
	 * as `choice`. With choices set, the page shows on every authorization, an already-approved
	 * client included, because the choice is made here.
	 */
	choices?: ConsentChoice[]
	/**
	 * Footer links, such as Privacy and Terms, each opened in a new tab. The footer shows only when
	 * there are some.
	 */
	links?: { label: string; href: string }[]
	theme?: ConsentTheme
	/**
	 * Markup placed at the end of `<body>`, behind everything: a decorative canvas and the script
	 * that draws it, say. Inserted as is. Give a fixed element `z-index: -1` to sit in front of the
	 * `backdrop` and behind the page.
	 */
	decoration?: string
	/**
	 * Icons for clients this server recognises, matched on the host of the https redirect URI the
	 * provider validated rather than on the name a client gave itself, which anyone can claim.
	 * `icon` is an image URL, such as a path this Worker serves or a data URL. Defaults to
	 * `KNOWN_CLIENTS` (Claude and ChatGPT); spread it into your own list to keep them, or pass `[]`
	 * to show every client by its initial.
	 */
	knownClients?: KnownClient[]
	/**
	 * The brand mark beside the server's name in the footer: a whole `<svg>` drawn in
	 * `currentColor`. Without it the footer carries the name alone.
	 */
	brandMark?: string
}

const NEUTRAL: { light: ConsentColors; dark: ConsentColors } = {
	light: {
		page: '#F7F7F8',
		surface: '#FFFFFF',
		text: '#18181B',
		muted: '#52525B',
		faint: '#5F5F68',
		accent: '#18181B',
		accentHover: '#3A3A41',
		onAccent: '#FFFFFF',
		secondary: '#EEEEF0',
		secondaryHover: '#E4E4E8',
		tile: '#EEEEF0',
		tileText: '#27272A',
		border: '#E4E4E7',
		link: '#18181B',
		tip: '#18181B',
	},
	dark: {
		page: '#111113',
		surface: '#1B1B1F',
		text: '#F4F4F5',
		muted: '#C8C8CE',
		faint: '#B4B4BB',
		accent: '#F4F4F5',
		accentHover: '#FFFFFF',
		onAccent: '#111113',
		secondary: '#2A2A30',
		secondaryHover: '#35353D',
		tile: '#2A2A30',
		tileText: '#E4E4E7',
		border: '#2E2E35',
		link: '#F4F4F5',
		tip: '#F4F4F5',
	},
}

/**
 * The spacing and radius steps the page lays out on: Momentum's extension's scales
 * (source/css/style.css), so the first consumer's page spaces and rounds things the way its
 * product does. Only the steps the page uses, plus two radii of its own.
 */
const SCALE = [
	['1', '0.125rem'],
	['2', '0.25rem'],
	['3', '0.375rem'],
	['4', '0.5625rem'],
	['4a', '0.75rem'],
	['5', '0.9375rem'],
	['5a', '1.3125rem'],
	['6', '1.5rem'],
	['7', '2.375rem'],
	['7a', '3.3125rem'],
	['8', '3.875rem'],
	['8a', '5.375rem'],
	['9', '6.25rem'],
	['11', '16.375rem'],
	['12a', '36.5625rem'],
]
	.map(([step, size]) => `--spacing-${step}:${size};`)
	.concat(
		[
			['l', '0.625rem'],
			['xl', '0.9375rem'],
			['round', '1000rem'],
			// The card, and the app icons, whose corners keep a squircle's proportion at any size.
			['card', '2rem'],
			['app', 'calc(var(--spacing-8) * 2 / 7)'],
		].map(([step, size]) => `--radius-${step}:${size};`),
	)
	.join('')

/**
 * The page's one script. It fades the permission list's bottom edge only when the list scrolls,
 * and opens an info tip on hover as well as on click. A tip waits 200ms for the pointer to settle,
 * and once one has shown the next opens at once until 500ms after the last one closed, so running
 * down the rows reads each. A tip opened by hover closes when the pointer leaves; a click keeps it
 * open, as it would without this script. Touch and keyboard keep the native click toggle.
 */
const PAGE_SCRIPT = `<script>
(() => {
	// The list fades at its bottom edge only while it scrolls. The server marks a list long
	// enough to scroll anywhere; this corrects that to whether it does on this screen.
	const perms = document.querySelector('.perms')
	if (perms) {
		// Measured without the class, whose padding would otherwise count toward the overflow,
		// and with the scroll position kept, which the browser clamps while the padding is gone.
		const fade = () => {
			const top = perms.scrollTop
			perms.classList.remove('long')
			perms.classList.toggle('long', perms.scrollHeight > perms.clientHeight)
			perms.scrollTop = top
		}
		fade()
		addEventListener('resize', fade)
	}

	const DELAY = 200
	const WARM = 500
	let warmUntil = 0
	for (const button of document.querySelectorAll('.info[popovertarget]')) {
		const tip = document.getElementById(button.getAttribute('popovertarget'))
		if (!tip) continue
		let timer
		let pinned = false
		const open = () => tip.matches(':popover-open')
		const hovering = (event) => event.pointerType === 'mouse'
		button.addEventListener('pointerenter', (event) => {
			if (!hovering(event)) return
			clearTimeout(timer)
			timer = setTimeout(() => open() || tip.showPopover(), performance.now() < warmUntil ? 0 : DELAY)
		})
		button.addEventListener('pointerleave', (event) => {
			if (!hovering(event)) return
			clearTimeout(timer)
			if (open() && !pinned) tip.hidePopover()
		})
		button.addEventListener('click', (event) => {
			clearTimeout(timer)
			if (open() && !pinned) {
				event.preventDefault()
				pinned = true
			} else pinned = !open()
		})
		tip.addEventListener('toggle', (event) => {
			if (event.newState === 'open') return
			pinned = false
			warmUntil = performance.now() + WARM
		})
	}

	// A pressed choice shows it is working while the browser leaves for the provider, and a second
	// press is ignored rather than starting a second flow. The pressed button is never disabled:
	// the browser builds the form data after this event and leaves a disabled submitter out, which
	// would drop the choice. Back from the provider can restore this page from the cache as it was
	// left, so pageshow puts the buttons back.
	const form = document.querySelector('form.card')
	if (form) {
		let sent = false
		let timer
		const reset = () => {
			sent = false
			clearTimeout(timer)
			for (const button of form.querySelectorAll('.actions > button')) {
				button.removeAttribute('aria-busy')
				button.removeAttribute('aria-disabled')
			}
		}
		form.addEventListener('submit', (event) => {
			const pressed = event.submitter
			// Only a second choice is held back. Cancel always goes through: it is the way out of a
			// sign-in that stalls.
			if (!pressed || !pressed.classList.contains('choice')) return
			if (sent) return event.preventDefault()
			sent = true
			pressed.setAttribute('aria-busy', 'true')
			for (const other of form.querySelectorAll('.actions > .choice')) {
				if (other !== pressed) other.setAttribute('aria-disabled', 'true')
			}
			// A navigation that fails or is stopped leaves this page in place with no event to say
			// so, so the hold lifts by itself.
			timer = setTimeout(reset, 10000)
		})
		addEventListener('pageshow', (event) => {
			if (event.persisted) reset()
		})
	}
})()
</script>`

const TOKEN_NAMES: Record<keyof ConsentColors, string> = {
	page: '--page',
	surface: '--surface',
	text: '--text',
	muted: '--muted',
	faint: '--faint',
	accent: '--accent',
	accentHover: '--accent-hover',
	onAccent: '--on-accent',
	secondary: '--secondary',
	secondaryHover: '--secondary-hover',
	tile: '--tile',
	tileText: '--tile-text',
	border: '--border',
	link: '--link',
	tip: '--tip',
}

/**
 * Keeps a configured CSS value from closing the page's `<style>` element, which `</style` would.
 * `\3c ` is CSS's own escape for `<`, so a value that needs one, such as an unencoded SVG data
 * URL, still reads as written. Nothing else is touched: the values are the consumer's constants,
 * and a `;` or brace belongs in a data URL or a `url()` as much as anywhere.
 */
const cssValue = (value: string) => value.replace(/</g, '\\3c ')

const ICON_INFO = '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>'
const ICON_LOCK =
	'<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'
const ICON_APP =
	'<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/>'
const ICON_SHIELD =
	'<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>'
const ICON_ALERT = '<path d="M12 3 2 20h20L12 3Z"/><path d="M12 10v4"/><path d="M12 17.5v.01"/>'
const ICON_DOT = '<circle cx="12" cy="12" r="4"/>'

const svg = (inner: string, size: number) =>
	`<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`

/**
 * The logo's URL as it goes into `src`: a raster or SVG data URL kept whole, so a consumer can
 * inline its logo, and anything else through `sanitizeUrl`, which admits only http(s). An SVG in
 * an `<img>` runs no script, so the data URL needs escaping for the attribute and nothing more.
 */
export const imageUrl = (url: string) =>
	/^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml)[;,]/i.test(url)
		? sanitizeHtml(url)
		: sanitizeUrl(url)

const initial = (name: string) => sanitizeHtml([...name.trim()][0]?.toUpperCase() ?? '?')

/** The redirect URI's host when it is an https URL, which is all a known client can be matched on. */
const httpsHost = (redirectUri: string | undefined): string | undefined => {
	if (!redirectUri) return undefined
	try {
		const url = new URL(redirectUri)
		return url.protocol === 'https:' ? url.hostname : undefined
	} catch {
		return undefined
	}
}

/** Where the redirect goes, said the way a person would recognise it. */
const returnLabel = (redirectUri: string | undefined): string | undefined => {
	if (!redirectUri) return undefined
	try {
		const { hostname, protocol } = new URL(redirectUri)
		if (protocol !== 'http:' && protocol !== 'https:') return 'the app on this device'
		if (hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname)) {
			return 'an app on this computer'
		}
		return hostname
	} catch {
		return undefined
	}
}

export interface ConsentView {
	server: ConsentServer
	/** The client's own name for itself, unescaped, or undefined when it gave none. */
	clientName: string | undefined
	/** The redirect URI the provider validated for this request. */
	redirectUri: string | undefined
	/** Where Continue posts. */
	formPath: string
	/** Where Cancel posts; `renderApprovalDialog` has why it differs. */
	denyPath: string
	/** The form's state, already base64. */
	encodedState: string
	/** Why the user is seeing the page again, shown above everything in the card. Escaped. */
	error?: string
	/**
	 * A same-origin path and query the page replaces its own history entry with, for a page served
	 * at another URL than the one that would render it again on reload.
	 */
	historyUrl?: string
}

/** A value for an inline script: JSON, with `<` escaped so nothing in it can close the tag. */
const inlineJson = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c')

/**
 * An info button and the popover it opens, anchored to it. `tag` is `span` where the tip sits
 * inside a `<p>`, which a `<div>` would close early.
 */
const infoTip = (id: string, about: string, detail: string, tag: 'div' | 'span' = 'div') =>
	`<button type="button" class="info" popovertarget="${id}" aria-label="More about ${sanitizeHtml(about)}" style="anchor-name:--${id}">${svg(ICON_INFO, 18)}</button><${tag} class="tip" id="${id}" popover style="position-anchor:--${id}">${sanitizeHtml(detail)}</${tag}>`

/**
 * On every link, so following one doesn't lose the sign-in. `noreferrer`, because this page's URL
 * carries the authorization request.
 */
const NEW_TAB = 'target="_blank" rel="noopener noreferrer"'

export const consentPage = (view: ConsentView): string => {
	const { server: config } = view
	const server = sanitizeHtml(config.name)
	const clientName = view.clientName?.trim() || undefined
	const client = clientName ? sanitizeHtml(clientName) : undefined
	const who = client ?? 'This app'
	const destination = returnLabel(view.redirectUri)

	const light = { ...NEUTRAL.light, ...config.theme?.light }
	const dark = { ...NEUTRAL.dark, ...config.theme?.dark }
	const tokens = (Object.keys(TOKEN_NAMES) as (keyof ConsentColors)[])
		.map((key) => `${TOKEN_NAMES[key]}:light-dark(${cssValue(light[key])},${cssValue(dark[key])});`)
		.join('')
	const backdropLight = config.theme?.backdrop?.light
	const backdropDark = config.theme?.backdrop?.dark ?? backdropLight

	const permissions = config.permissions ?? []
	const rows = permissions
		.map((permission, index) => {
			const id = `tip-${index}`
			const detail = permission.detail ? infoTip(id, permission.label, permission.detail) : ''
			return `<li class="row"><span class="tile">${svg(permission.icon ?? ICON_DOT, 18)}</span><span class="area">${sanitizeHtml(permission.label)}</span><span class="access">${sanitizeHtml(permission.access)}</span>${detail}</li>`
		})
		.join('')

	const host = httpsHost(view.redirectUri)
	const knownIcon = host
		? (config.knownClients ?? KNOWN_CLIENTS).find((entry) => entry.hosts.includes(host))?.icon
		: undefined
	const clientTile = knownIcon
		? `<img class="client-tile client-icon" src="${sanitizeHtml(knownIcon)}" alt="">`
		: clientName
			? `<span class="client-tile initial">${initial(clientName)}</span>`
			: `<span class="client-tile">${svg(ICON_APP, 24)}</span>`
	const logoUrl = config.logo ? imageUrl(config.logo) : ''
	const website = config.website ? sanitizeUrl(config.website) : ''
	const websiteLink = (className: string, content: string) =>
		`<a class="${className}" href="${website}" ${NEW_TAB} aria-label="${server} website (opens in a new tab)">${content}</a>`
	const serverLogo = logoUrl
		? `<img class="server-logo" src="${logoUrl}" alt="${server}">`
		: `<span class="client-tile initial">${initial(config.name)}</span>`
	const serverTile = website ? websiteLink('logo-link', serverLogo) : serverLogo
	const brandContent = `${config.brandMark ?? ''}${server}`
	const brand = website
		? websiteLink('brand', brandContent)
		: `<span class="brand">${brandContent}</span>`

	const heading = client
		? `<h1>Connect ${client} to ${server}</h1>`
		: `<div class="heading"><h1>Connect an app to ${server}</h1><p class="sub">This app didn't give its name.</p></div><div class="caution" role="note">${svg(ICON_ALERT, 18)}<span>Only continue if you just started connecting an app yourself. If someone sent you this link, close this window.</span></div>`

	// Set apart, because the client picks its name: one like "Acme only reads and" would otherwise
	// read as part of the server's own statement.
	const limitsWho = client ? `<strong>${client}</strong>` : who
	const body = permissions.length
		? `<div class="perms${permissions.length > 8 ? ' long' : ''}" tabindex="0" role="region" aria-label="What ${who} can do"><h2>${who} can use your</h2><ul>${rows}</ul></div>${config.limits ? `<div class="limits"><span class="tile muted-tile">${svg(ICON_LOCK, 18)}</span><p>${sanitizeHtml(config.limits).replaceAll('{client}', () => limitsWho)}</p></div>` : ''}`
		: config.description
			? `<p class="description">${sanitizeHtml(config.description)}</p>`
			: ''

	const links = (config.links ?? [])
		.map(
			(link) =>
				`<a href="${sanitizeHtml(link.href)}" ${NEW_TAB} aria-label="${sanitizeHtml(link.label)} (opens in a new tab)">${sanitizeHtml(link.label)}</a>`,
		)
		.join('')

	const deny = (quiet: boolean) =>
		`<button type="submit" name="decision" value="deny" formaction="${sanitizeHtml(view.denyPath)}" class="deny${quiet ? ' quiet' : ''}">Cancel</button>`
	const choices = config.choices ?? []
	const hasChoices = choices.length > 0
	// A choice posts `choice` and no `decision`, which the parse reads as an approval, so a choice
	// is an approval by construction and Cancel stays the only way to decline.
	const actions = hasChoices
		? choices
				.map(
					(choice) =>
						`<button type="submit" name="choice" value="${sanitizeHtml(choice.value)}" class="choice"><span class="choice-icon" aria-hidden="true">${choice.icon ?? ''}</span><span>${sanitizeHtml(choice.label)}</span></button>`,
				)
				.join('') + deny(true)
		: `<button type="submit" name="decision" value="approve" class="approve">Continue</button>${deny(false)}`

	// With choices the line under the buttons is guidance on which to pick rather than a heads-up on
	// what comes next, so it reads as a note, lighter than `next`, with its detail behind a tip.
	const detail = config.nextStepDetail
		? ` ${infoTip('tip-next', 'signing in', config.nextStepDetail, 'span')}`
		: ''
	const nextStep = config.nextStep
		? `<p class="${hasChoices ? 'note' : 'next'}">${sanitizeHtml(config.nextStep)}${detail}</p>`
		: ''

	const error = view.error
		? `<div class="caution" role="alert">${svg(ICON_ALERT, 18)}<span>${sanitizeHtml(view.error)}</span></div>`
		: ''
	const history = view.historyUrl
		? `<script>history.replaceState(null, '', ${inlineJson(view.historyUrl)})</script>`
		: ''

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect ${client ?? 'an app'} to ${server}</title>
<style>
:root{color-scheme:light dark;${tokens}${SCALE}}
*{box-sizing:border-box}
html{background:var(--page)}
body{margin:0;min-height:100dvh;display:flex;flex-direction:column;color:var(--text);font:16px/1.5 -apple-system,BlinkMacSystemFont,Pretendard,'Helvetica Neue',Helvetica,Arial,sans-serif}
${backdropLight || backdropDark ? `body::before{content:'';${backdropLight ? `background:${cssValue(backdropLight)};` : ''}position:fixed;inset:0;z-index:-2;pointer-events:none}` : ''}
${backdropDark && backdropDark !== backdropLight ? `@media (prefers-color-scheme:dark){body::before{background:${cssValue(backdropDark)}}}` : ''}
main{box-sizing:border-box;width:100%;max-width:var(--spacing-12a);margin:0 auto;padding:var(--spacing-7a) var(--spacing-5a) 0;display:flex;flex-direction:column;align-items:center;gap:var(--spacing-6)}
.pair{display:flex;align-items:center;gap:var(--spacing-4a)}
.link-line{width:var(--spacing-8);height:var(--spacing-1);background:radial-gradient(circle,var(--faint) 1px,transparent 1.5px) 0 50%/8px 100% repeat-x;opacity:.7}
.client-tile,.server-logo{width:var(--spacing-8);height:var(--spacing-8);border-radius:var(--radius-app);flex:none}
.client-tile{display:flex;align-items:center;justify-content:center;background:var(--surface);box-shadow:0 0 0 1px var(--border);color:var(--muted)}
.client-tile.initial{font-size:26px;font-weight:600}
.server-logo{object-fit:contain;border-radius:50%}
.logo-link{flex:none;display:flex;border-radius:50%}.logo-link:hover{text-decoration:none}.logo-link:has(.initial){border-radius:var(--radius-app)}
.client-icon{object-fit:cover;display:block;background:none;box-shadow:0 0 0 1px light-dark(var(--border),transparent)}
h1{margin:0;font-size:30px;line-height:1.2;font-weight:700;letter-spacing:-.02em;text-align:center;text-wrap:balance}
.heading{display:flex;flex-direction:column;gap:var(--spacing-3);text-align:center}.sub{margin:0;color:var(--muted)}
.caution{width:100%;display:flex;gap:var(--spacing-4);align-items:flex-start;padding:var(--spacing-4a) var(--spacing-5);border-radius:var(--radius-xl);background:light-dark(#FFF4E0,#3A2A0B);box-shadow:inset 0 0 0 1px light-dark(#F2D9A6,#6B4E17);color:light-dark(#5A3E00,#F6DDA8);font-size:14px}
.caution svg{flex:none;margin-top:var(--spacing-1);color:light-dark(#A86300,#F0B451)}
.card{width:100%;background:var(--surface);border-radius:var(--radius-card);box-shadow:0 0 0 1px var(--border),0 20px 25px -5px rgb(0 0 0/.06),0 8px 10px -6px rgb(0 0 0/.06);padding:calc(var(--spacing-6) + var(--spacing-2));display:flex;flex-direction:column;gap:var(--spacing-6);margin-block:var(--spacing-4)}
.perms{max-height:min(520px,55dvh);overflow-y:auto;margin:calc(-1 * var(--spacing-2)) calc(-1 * var(--spacing-4));padding:var(--spacing-2) var(--spacing-4);display:flex;flex-direction:column;gap:var(--spacing-5a)}
.perms.long{padding-bottom:var(--spacing-7a);mask-image:linear-gradient(#000 calc(100% - var(--spacing-7a)),transparent)}
.perms h2{margin:0;font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--faint)}
.perms ul{margin:calc(-1 * var(--spacing-4)) 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:var(--spacing-1)}
.row{display:flex;align-items:center;gap:var(--spacing-4a);min-height:44px}
.tile{flex:none;width:32px;height:32px;border-radius:var(--radius-l);background:var(--tile);color:var(--tile-text);display:flex;align-items:center;justify-content:center}
.muted-tile{background:transparent;box-shadow:inset 0 0 0 1px var(--border);color:var(--faint)}
.area{flex:none;font-weight:600}
.access{flex:1;min-width:0;font-size:14px;color:var(--muted);text-align:right}
.info{flex:none;width:var(--spacing-7);height:var(--spacing-7);margin-right:calc(-1 * var(--spacing-3));margin-left:calc(-1 * var(--spacing-4a));padding:0;border:0;border-radius:var(--radius-round);background:transparent;color:var(--faint);cursor:pointer;display:flex;align-items:center;justify-content:center}
.info{position:relative;isolation:isolate}.info svg{opacity:.75}.info:hover svg{opacity:1}
.info::before{content:'';position:absolute;inset:var(--spacing-3);z-index:-1;border-radius:inherit}.info:hover::before{background:var(--secondary)}
.tip{margin:0;inset:auto;position-area:bottom span-left;margin-top:var(--spacing-2);width:var(--spacing-11);padding:var(--spacing-4) var(--spacing-4a);border:0;border-radius:var(--spacing-4a);background:var(--tip);color:var(--page);font-size:14px;line-height:1.4;box-shadow:0 10px 24px rgb(0 0 0/.18)}
@supports not (position-area:bottom){.tip{inset:0;margin:auto;height:fit-content}}
.limits{display:flex;gap:var(--spacing-4a);align-items:flex-start;margin-block:calc(-1 * (var(--spacing-4a) + var(--spacing-2))) var(--spacing-4a)}.perms.long+.limits{margin-top:0}
.limits p{margin:calc((32px - 1lh) / 2) 0 0;font-size:15px;color:var(--muted);overflow-wrap:anywhere}.limits strong{color:var(--text);font-weight:600;unicode-bidi:isolate}
.description{margin:0;color:var(--muted)}
.actions{display:flex;flex-direction:column;gap:var(--spacing-4)}
.actions>button{position:relative;isolation:isolate;width:100%;height:calc(var(--spacing-6) + 2 * var(--spacing-4a));border:0;border-radius:var(--radius-round);font:inherit;font-size:16px;font-weight:500;cursor:pointer;transition:box-shadow .25s ease-out,scale .15s ease-out}
.actions>button::before{content:'';position:absolute;inset:0;z-index:-1;border-radius:inherit;opacity:0;transition:opacity .2s ease-out}
.actions>button:hover::before{opacity:1}
.approve{z-index:1;background:var(--accent);color:var(--on-accent);box-shadow:0 0 0 0 transparent}.approve::before{background:var(--accent-hover)}
.approve:hover{box-shadow:0 0 16px -2px color-mix(in srgb,var(--accent-hover) 45%,transparent)}
.deny{background:var(--secondary);color:var(--text)}.deny::before{background:var(--secondary-hover)}
.actions>button:active{scale:.98;transition-duration:.08s}
@media (prefers-reduced-motion:reduce){.actions>button,.actions>button::before{transition:none}.actions>button:active{scale:none}}
.next{margin:var(--spacing-3) 0 0;font-size:14px;font-weight:600;color:var(--muted);text-align:center}
.choice{display:flex;align-items:center;justify-content:center;gap:var(--spacing-4a);background:var(--surface);color:var(--text);box-shadow:inset 0 0 0 1px light-dark(color-mix(in srgb,var(--faint) 60%,var(--surface)),color-mix(in srgb,var(--faint) 85%,var(--surface)))}.choice::before{background:var(--secondary)}
.choice-icon{flex:none;display:inline-flex;width:20px;height:20px;box-sizing:border-box}.choice-icon>svg{width:100%;height:100%}.choice-icon:empty{display:none}
.choice[aria-busy=true] .choice-icon{display:inline-flex;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:spin .8s linear infinite}.choice[aria-busy=true] .choice-icon>*{visibility:hidden}
@keyframes spin{to{rotate:360deg}}
.actions>button[aria-disabled=true]{opacity:.45;cursor:default}.actions>button[aria-disabled=true]::before{opacity:0}
.deny.quiet{align-self:center;width:auto;height:auto;padding:var(--spacing-2) var(--spacing-5);background:transparent;color:var(--muted);font-size:16px}.deny.quiet:hover{color:var(--text)}
.note{margin:calc(-1 * var(--spacing-3)) 0 0;font-size:14px;color:var(--muted);text-align:center;text-wrap:balance}
:is(.note,.next) .info{display:inline-flex;vertical-align:middle;width:var(--spacing-6);height:var(--spacing-6);margin:calc(-1 * var(--spacing-1)) 0 0}:is(.note,.next) .info::before{inset:0}
:is(.note,.next) .tip{position-area:bottom;text-align:left;font-weight:400}
.return{margin:0;display:flex;align-items:flex-start;justify-content:center;gap:var(--spacing-4);font-size:14px;color:var(--muted);text-align:center}
.return svg{flex:none;margin-top:calc((1lh - 16px) / 2);color:var(--link)}.return strong{color:var(--text)}
footer{margin-top:auto;padding:var(--spacing-9) var(--spacing-5a) var(--spacing-6);display:flex;justify-content:center;align-items:center;gap:var(--spacing-5);font-size:13px;color:var(--faint)}
footer a:not(.brand){color:var(--muted);font-weight:500}footer a:hover{color:var(--text);text-decoration:none}
.brand{display:inline-flex;align-items:center;gap:var(--spacing-4);margin-right:var(--spacing-4);font-size:15px;font-weight:700;letter-spacing:-.01em;color:var(--text)}.brand svg{width:22px;height:22px;flex:none}
a{color:var(--link);font-weight:600;text-decoration:none}a:hover{text-decoration:underline}
:focus-visible{outline:2px solid var(--text);outline-offset:2px}
@media (max-width:480px){main{padding:var(--spacing-7) var(--spacing-5) 0}footer{padding-top:var(--spacing-8a)}h1{font-size:26px}.card{padding:var(--spacing-5a)}.perms{max-height:min(600px,60dvh)}}
</style>
</head>
<body>
<main>
<div class="pair">${clientTile}<span class="link-line" aria-hidden="true"></span>${serverTile}</div>
${heading}
<form method="post" action="${sanitizeHtml(view.formPath)}" class="card">
${error}
${body}
<input type="hidden" name="state" value="${view.encodedState}">
<div class="actions">
${actions}
${hasChoices ? '' : nextStep}
</div>
${hasChoices ? nextStep : ''}
</form>
${destination ? `<p class="return">${svg(ICON_SHIELD, 16)}<span>When you're done, you'll go back to <strong>${sanitizeHtml(destination)}</strong></span></p>` : ''}
</main>
${links ? `<footer>${brand}${links}</footer>` : ''}
${history}
${PAGE_SCRIPT}
${config.decoration ?? ''}
</body>
</html>`
}
