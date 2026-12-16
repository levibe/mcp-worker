/**
 * The seal is what keeps a flow record honest between steps: a record that comes back must be
 * one this deployment sealed, unchanged. These pin the refusals, because each of them is a way
 * a record an attacker shaped could otherwise reach a step.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	flowCookie,
	flowExpiry,
	flowSecondsLeft,
	openFlow,
	sealFlow,
	type FlowRecord,
} from './flow-cookie'

const SECRET = 'test-cookie-secret'

const record: FlowRecord = {
	nonce: 'nonce-1',
	request: { clientId: 'client-a', state: 'Āé😀' },
	data: { step: 2 },
	expiresAt: flowExpiry(),
}

describe('sealFlow and openFlow', () => {
	it('round-trips a record, text beyond Latin-1 included', async () => {
		await expect(openFlow(await sealFlow(record, SECRET), SECRET)).resolves.toEqual(record)
	})

	// A fresh IV per seal, so two flows carrying the same record are not linkable by cookie value.
	it('seals the same record differently each time', async () => {
		expect(await sealFlow(record, SECRET)).not.toBe(await sealFlow(record, SECRET))
	})

	it('produces a value that needs no escaping in a cookie', async () => {
		expect(await sealFlow(record, SECRET)).toMatch(/^[A-Za-z0-9_-]+$/)
	})

	it('refuses a record sealed under another key', async () => {
		await expect(openFlow(await sealFlow(record, 'another-secret'), SECRET)).rejects.toThrow()
	})

	it('refuses a record with one byte changed', async () => {
		const sealed = await sealFlow(record, SECRET)
		const index = 20
		const tampered = `${sealed.slice(0, index)}${sealed[index] === 'A' ? 'B' : 'A'}${sealed.slice(index + 1)}`

		await expect(openFlow(tampered, SECRET)).rejects.toThrow()
	})

	it.each([
		['an empty value', ''],
		['a value shorter than an IV', 'AAAA'],
		['a value that is not base64', '!!!'],
	])('refuses %s', async (_label, value) => {
		await expect(openFlow(value, SECRET)).rejects.toThrow()
	})

	// A sealed payload that decrypts but is not a record: only reachable by sealing it ourselves,
	// which is the point — the shape check is a backstop behind the seal, not instead of it.
	it.each([
		['no nonce', { request: {}, data: {}, expiresAt: flowExpiry() }],
		['an empty nonce', { nonce: '', request: {}, data: {}, expiresAt: flowExpiry() }],
		['no request', { nonce: 'n', data: {}, expiresAt: flowExpiry() }],
		['no data', { nonce: 'n', request: {}, expiresAt: flowExpiry() }],
		['no expiry', { nonce: 'n', request: {}, data: {} }],
	])('refuses a sealed payload with %s', async (_label, payload) => {
		const sealed = await sealFlow(payload as unknown as FlowRecord, SECRET)

		await expect(openFlow(sealed, SECRET)).rejects.toThrow('missing a field')
	})

	it('refuses to seal without a secret', async () => {
		await expect(sealFlow(record, '')).rejects.toThrow('COOKIE_ENCRYPTION_KEY')
	})

	// Browsers drop an oversized cookie silently, so the flow would fail later as a nonce mismatch.
	it('refuses to seal a record too large for a cookie', async () => {
		const big = { ...record, data: { blob: 'x'.repeat(4_000) } }

		await expect(sealFlow(big, SECRET)).rejects.toThrow("past a cookie's limit")
	})
})

// Max-Age binds only the browser, so the record carries its own window and the open checks it.
describe('the flow window', () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	it('refuses a record past its expiry', async () => {
		vi.useFakeTimers({ now: new Date('2026-12-15T12:00:00Z') })
		const sealed = await sealFlow({ ...record, expiresAt: flowExpiry() }, SECRET)

		vi.setSystemTime(new Date('2026-12-15T12:30:00Z'))

		await expect(openFlow(sealed, SECRET)).rejects.toThrow('has expired')
	})

	it('gives the cookie only what is left of the window', () => {
		vi.useFakeTimers({ now: new Date('2026-12-15T12:00:00Z') })
		const started = { ...record, expiresAt: flowExpiry() }

		vi.setSystemTime(new Date('2026-12-15T12:20:00Z'))

		expect(flowSecondsLeft(started)).toBe(600)
	})
})

describe('flowCookie', () => {
	it('carries the attributes the binding depends on', () => {
		const cookie = flowCookie('value', 1_800)

		expect(cookie).toBe(
			'__Host-mcp-auth-flow=value; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=1800',
		)
	})
})
