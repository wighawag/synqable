/**
 * `createAesGcmProvider` on both of its paths: WebCrypto where the runtime has
 * `crypto.subtle`, `@noble` where it has not (a browser outside a secure
 * context: plain `http://` on anything but localhost, a LAN dev stack). The two
 * give the same bytes, so data written on one reads on the other, and data
 * written by synqable 0.3.1 (WebCrypto only) still reads.
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createAesGcmProvider} from '../src/index.js';

const KEY = '0x000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f' as const;

// Made by synqable 0.3.1 through WebCrypto, with the default label.
const PINNED_PLAINTEXT = '{"pinned":"made by synqable 0.3.1 through WebCrypto"}';
const PINNED_CIPHERTEXT =
	'agR7W3lW0KOx2dGmEum9BkvEaTDgHiOmOxgHQufbI+fuVOk08nsWwgrTOTXTYreAWQwNLulTC5V3mjk1fQj7H11I4PjUoHi4nFKxfXHPWSmT';

const webCrypto = globalThis.crypto;

function withoutSubtle() {
	vi.stubGlobal('crypto', {
		getRandomValues: webCrypto.getRandomValues.bind(webCrypto),
	} as unknown as Crypto);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('createAesGcmProvider without crypto.subtle', () => {
	it('really has no crypto.subtle', () => {
		withoutSubtle();
		expect(globalThis.crypto.subtle).toBeUndefined();
	});

	it('reads what 0.3.1 wrote through WebCrypto', async () => {
		withoutSubtle();
		expect(await createAesGcmProvider(KEY).decrypt(PINNED_CIPHERTEXT)).toBe(PINNED_PLAINTEXT);
	});

	it('writes what WebCrypto reads, and reads what WebCrypto writes', async () => {
		const fromWebCrypto = await createAesGcmProvider(KEY).encrypt('one way');
		withoutSubtle();
		const provider = createAesGcmProvider(KEY);
		expect(await provider.decrypt(fromWebCrypto)).toBe('one way');
		const fromNoble = await provider.encrypt('the other');
		vi.unstubAllGlobals();
		expect(await createAesGcmProvider(KEY).decrypt(fromNoble)).toBe('the other');
	});

	it('refuses a tampered ciphertext', async () => {
		withoutSubtle();
		const sealed = await createAesGcmProvider(KEY).encrypt('intact');
		const bytes = Uint8Array.from(atob(sealed), (c) => c.charCodeAt(0));
		bytes[bytes.length - 1] ^= 1;
		const tampered = btoa(String.fromCharCode(...bytes));
		await expect(createAesGcmProvider(KEY).decrypt(tampered)).rejects.toThrow();
	});
});

describe('createAesGcmProvider with WebCrypto', () => {
	it('still reads what 0.3.1 wrote', async () => {
		expect(await createAesGcmProvider(KEY).decrypt(PINNED_CIPHERTEXT)).toBe(PINNED_PLAINTEXT);
	});
});

describe('the label', () => {
	it('is "aes-gcm-key" when omitted, as before', async () => {
		const sealed = await createAesGcmProvider(KEY, {info: 'aes-gcm-key'}).encrypt('same key');
		expect(await createAesGcmProvider(KEY).decrypt(sealed)).toBe('same key');
	});

	it('gives another key: one label cannot read another', async () => {
		const sealed = await createAesGcmProvider(KEY, {info: 'my app: local storage'}).encrypt('x');
		await expect(createAesGcmProvider(KEY).decrypt(sealed)).rejects.toThrow();
		expect(await createAesGcmProvider(KEY, {info: 'my app: local storage'}).decrypt(sealed)).toBe(
			'x',
		);
	});

	it('gives the same key on both paths', async () => {
		const sealed = await createAesGcmProvider(KEY, {info: 'my app: local storage'}).encrypt('both');
		withoutSubtle();
		expect(await createAesGcmProvider(KEY, {info: 'my app: local storage'}).decrypt(sealed)).toBe(
			'both',
		);
	});
});

describe('large data', () => {
	// A spread of every byte into String.fromCharCode overflows the stack past a
	// few hundred kilobytes: an account's data can be that large.
	const large = 'x'.repeat(2_000_000);

	it('round-trips through WebCrypto', async () => {
		const provider = createAesGcmProvider(KEY);
		expect(await provider.decrypt(await provider.encrypt(large))).toBe(large);
	});

	it('round-trips without crypto.subtle', async () => {
		withoutSubtle();
		const provider = createAesGcmProvider(KEY);
		expect(await provider.decrypt(await provider.encrypt(large))).toBe(large);
	});
});
