import { describe, expect, it, vi } from 'vitest'
import { consentLogo, faviconResponder } from './server-icons'

/** A data URL whose decoded bytes are `bytes`, so a test can tell which icon was served. */
const dataUrl = (type: string, ...bytes: number[]) =>
	`data:${type};base64,${btoa(String.fromCharCode(...bytes))}`

const served = async (respond: (() => Response) | undefined) => {
	const response = respond!()
	return {
		bytes: [...new Uint8Array(await response.arrayBuffer())],
		type: response.headers.get('Content-Type'),
	}
}

describe('choosing the icon', () => {
	it('prefers a PNG over a larger WebP or JPEG', async () => {
		const respond = faviconResponder([
			{ src: dataUrl('image/webp', 1), sizes: ['512x512'] },
			{ src: dataUrl('image/jpeg', 2), sizes: ['512x512'] },
			{ src: dataUrl('image/png', 3), sizes: ['16x16'] },
		])

		await expect(served(respond)).resolves.toEqual({ bytes: [3], type: 'image/png' })
	})

	it('takes the largest by sizes, reading every size an icon lists', async () => {
		const respond = faviconResponder([
			{ src: dataUrl('image/png', 1), sizes: ['48x48'] },
			{ src: dataUrl('image/png', 2), sizes: ['16x16', '256x256'] },
			{ src: dataUrl('image/png', 3), sizes: ['any'] },
			{ src: dataUrl('image/png', 4) },
		])

		await expect(served(respond)).resolves.toEqual({ bytes: [2], type: 'image/png' })
	})

	it('prefers an icon not drawn for a dark background over a larger one that is', async () => {
		const respond = faviconResponder([
			{ src: dataUrl('image/png', 1), sizes: ['512x512'], theme: 'dark' },
			{ src: dataUrl('image/png', 2), sizes: ['16x16'], theme: 'light' },
			{ src: dataUrl('image/png', 3), sizes: ['32x32'] },
		])

		await expect(served(respond)).resolves.toMatchObject({ bytes: [3] })
	})

	it('still serves a dark-theme icon when it is the only one', async () => {
		const respond = faviconResponder([{ src: dataUrl('image/png', 1), theme: 'dark' }])

		await expect(served(respond)).resolves.toMatchObject({ bytes: [1] })
	})

	it('keeps the listed order between equals', async () => {
		const respond = faviconResponder([
			{ src: dataUrl('image/png', 1) },
			{ src: dataUrl('image/png', 2) },
		])

		await expect(served(respond)).resolves.toMatchObject({ bytes: [1] })
	})

	it('falls back to a WebP or JPEG when there is no PNG', async () => {
		const respond = faviconResponder([
			{ src: dataUrl('image/svg+xml', 1), sizes: ['512x512'] },
			{ src: dataUrl('image/jpeg', 2), sizes: ['64x64'] },
		])

		await expect(served(respond)).resolves.toEqual({ bytes: [2], type: 'image/jpeg' })
	})

	it('reads the type case-insensitively and past other parameters', async () => {
		const respond = faviconResponder([
			{ src: `data:IMAGE/PNG;name=icon.png;BASE64,${btoa('\x07')}` },
		])

		await expect(served(respond)).resolves.toEqual({ bytes: [7], type: 'image/png' })
	})

	it.each([
		['no icons', undefined],
		['an empty list', []],
		['only SVG', [{ src: dataUrl('image/svg+xml', 1) }]],
		['only remote URLs', [{ src: 'https://example.com/icon.png', sizes: ['512x512'] }]],
		['a raster data URL that is not base64', [{ src: 'data:image/png,%89PNG' }]],
		['an empty payload', [{ src: 'data:image/png;base64,' }]],
		[
			'malformed base64',
			[{ src: 'data:image/png;base64,a' }, { src: 'data:image/png;base64,!!!!' }],
		],
	])('serves nothing for %s', (_, icons) => {
		expect(faviconResponder(icons)).toBeUndefined()
	})

	it('passes over a malformed icon for the next one', async () => {
		const respond = faviconResponder([
			{ src: 'data:image/png;base64,!!!!', sizes: ['512x512'] },
			{ src: dataUrl('image/png', 5), sizes: ['16x16'] },
		])

		await expect(served(respond)).resolves.toMatchObject({ bytes: [5] })
	})
})

describe('the response', () => {
	it('carries a long Cache-Control and refuses sniffing', () => {
		const response = faviconResponder([{ src: dataUrl('image/png', 1) }])!()

		expect(response.headers.get('Cache-Control')).toBe('public, max-age=604800')
		expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
	})

	it('decodes on the first request, not when built, and only once', async () => {
		const atob = vi.spyOn(globalThis, 'atob')
		const respond = faviconResponder([{ src: dataUrl('image/png', 1, 2) }])!
		expect(atob).not.toHaveBeenCalled()

		const first = respond()
		const second = respond()

		expect(atob).toHaveBeenCalledOnce()
		await expect(first.arrayBuffer()).resolves.toEqual(new Uint8Array([1, 2]).buffer)
		await expect(second.arrayBuffer()).resolves.toEqual(new Uint8Array([1, 2]).buffer)
	})
})

describe('the consent logo', () => {
	it('takes one not drawn for a dark background, then the largest', () => {
		expect(
			consentLogo([
				{ src: 'https://example.com/dark.png', sizes: ['512x512'], theme: 'dark' },
				{ src: 'https://example.com/small.png', sizes: ['32x32'] },
				{ src: 'https://example.com/large.png', sizes: ['128x128'], theme: 'light' },
			]),
		).toBe('https://example.com/large.png')
	})

	it('takes what the page can show, SVG and remote URLs included, and passes over the rest', () => {
		expect(consentLogo([{ src: '/icon.png' }, { src: 'data:image/svg+xml,<svg/>' }])).toBe(
			'data:image/svg+xml,<svg/>',
		)
		expect(
			consentLogo([{ src: 'javascript:alert(1)' }, { src: 'https://example.com/i.png' }]),
		).toBe('https://example.com/i.png')
	})

	it.each([
		['no icons', undefined],
		['nothing showable', [{ src: '/icon.png' }, { src: 'data:text/html,<p>' }]],
	])('is undefined with %s', (_, icons) => {
		expect(consentLogo(icons)).toBeUndefined()
	})
})
