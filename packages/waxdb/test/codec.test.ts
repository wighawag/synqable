import {describe, expect, it} from 'vitest';
import {EncryptedDataError, type Serializer} from 'synqable';
import {
	createWaxdbPayloadCodec,
	deriveWaxdbPayloadKey,
	FLAG_AES_GCM,
	FLAG_GZIP,
} from '../src/index.js';
import {root, sample, type TestData} from './helpers.js';

const NAMESPACE = 'codec.test';

async function codec(options: {
	compressed?: boolean;
	encrypted?: boolean;
	namespace?: string;
	key?: number;
	serializer?: Serializer<TestData>;
}) {
	const encryptionKey =
		options.encrypted === false ? undefined : await deriveWaxdbPayloadKey(root(options.key ?? 1));
	return createWaxdbPayloadCodec<TestData>({
		namespace: options.namespace ?? NAMESPACE,
		compressed: options.compressed,
		serializer: options.serializer,
		encryptionKey,
	});
}

const data = sample('dark', {a: 'first', b: 'second'});
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe('the payload format', () => {
	it.each([
		{compressed: true, encrypted: true, flags: FLAG_GZIP | FLAG_AES_GCM},
		{compressed: false, encrypted: true, flags: FLAG_AES_GCM},
		{compressed: true, encrypted: false, flags: FLAG_GZIP},
		{compressed: false, encrypted: false, flags: 0},
	])(
		'round trips with compressed: $compressed, encrypted: $encrypted',
		async ({compressed, encrypted, flags}) => {
			const c = await codec({compressed, encrypted});
			const payload = await c.encode(data);
			expect(payload[0]).toBe(flags);
			expect(await c.decode(payload)).toEqual(data);
		},
	);

	it('compresses and encrypts by default', async () => {
		const c = createWaxdbPayloadCodec<TestData>({
			namespace: NAMESPACE,
			encryptionKey: await deriveWaxdbPayloadKey(root(1)),
		});
		expect((await c.encode(data))[0]).toBe(FLAG_GZIP | FLAG_AES_GCM);
	});

	it('is the JSON itself after the format byte when neither compressed nor encrypted', async () => {
		const c = await codec({compressed: false, encrypted: false});
		const payload = await c.encode(data);
		expect(text(payload.subarray(1))).toBe(JSON.stringify(data));
	});

	it('is bytes, with no base64 and no "enc:" marker', async () => {
		const c = await codec({});
		const payload = await c.encode(data);
		expect(payload).toBeInstanceOf(Uint8Array);
		expect(text(payload)).not.toContain('enc:');
		expect(text(payload)).not.toContain('dark');
		// 1 format byte, a 12-byte IV, a 16-byte tag: no encoding overhead beyond them
		const compressedOnly = await (await codec({encrypted: false})).encode(data);
		expect(payload.length).toBe(compressedOnly.length + 12 + 16);
	});

	it('compresses before it encrypts, so repetitive data shrinks', async () => {
		const items: Record<string, string> = {};
		for (let i = 0; i < 200; i++) items[`item-${i}`] = 'the same name again and again';
		const big = sample('dark', items);

		const encrypted = await (await codec({compressed: false})).encode(big);
		const both = await (await codec({compressed: true})).encode(big);

		expect(both.length).toBeLessThan(encrypted.length / 4);
		expect(await (await codec({})).decode(both)).toEqual(big);
	});

	it('uses a fresh IV for every payload', async () => {
		const c = await codec({});
		const one = await c.encode(data);
		const two = await c.encode(data);
		expect(Buffer.from(one).equals(Buffer.from(two))).toBe(false);
	});

	it('uses the serializer it is given', async () => {
		const serializer: Serializer<TestData> = {
			serialize: (value) => `custom:${JSON.stringify(value)}`,
			deserialize: (value) => JSON.parse(value.replace(/^custom:/, '')),
		};
		const c = await codec({compressed: false, encrypted: false, serializer});
		const payload = await c.encode(data);
		expect(text(payload.subarray(1))).toMatch(/^custom:\{/);
		expect(await c.decode(payload)).toEqual(data);
	});
});

describe('reading follows the payload, not the configuration', () => {
	it('reads an uncompressed payload when compression is on, and the reverse', async () => {
		const plain = await codec({compressed: false});
		const gzipped = await codec({compressed: true});
		expect(await gzipped.decode(await plain.encode(data))).toEqual(data);
		expect(await plain.decode(await gzipped.encode(data))).toEqual(data);
	});

	it('reads an unencrypted payload when encryption is on', async () => {
		const clear = await codec({encrypted: false});
		const encrypted = await codec({});
		expect(await encrypted.decode(await clear.encode(data))).toEqual(data);
	});

	it('refuses an encrypted payload without a key, as an EncryptedDataError', async () => {
		const clear = await codec({encrypted: false});
		const encrypted = await codec({});
		await expect(clear.decode(await encrypted.encode(data))).rejects.toBeInstanceOf(
			EncryptedDataError,
		);
	});
});

describe('what it refuses', () => {
	it('a payload encrypted with another key', async () => {
		const mine = await codec({key: 1});
		const theirs = await codec({key: 2});
		await expect(mine.decode(await theirs.encode(data))).rejects.toThrow();
	});

	it("another namespace's payload of the same account", async () => {
		const here = await codec({namespace: 'app.one'});
		const there = await codec({namespace: 'app.two'});
		await expect(here.decode(await there.encode(data))).rejects.toThrow();
	});

	it('a flipped compression flag', async () => {
		const c = await codec({compressed: true});
		const payload = await c.encode(data);
		payload[0] ^= FLAG_GZIP;
		// the flags are authenticated, so this fails at decryption, not as garbage JSON
		await expect(c.decode(payload)).rejects.toThrow();
	});

	it('a tampered ciphertext', async () => {
		const c = await codec({});
		const payload = await c.encode(data);
		payload[payload.length - 1] ^= 1;
		await expect(c.decode(payload)).rejects.toThrow();
	});

	it('flags it does not know', async () => {
		const c = await codec({});
		const payload = await c.encode(data);
		payload[0] |= 0b100;
		await expect(c.decode(payload)).rejects.toThrow('unknown waxdb payload format');
	});

	it('an empty payload, and a truncated one', async () => {
		const c = await codec({});
		await expect(c.decode(new Uint8Array(0))).rejects.toThrow('no format byte');
		await expect(c.decode(new Uint8Array([FLAG_AES_GCM, 1, 2, 3]))).rejects.toThrow('12-byte IV');
	});

	it('a payload its serializer cannot read', async () => {
		const serializer: Serializer<TestData> = {
			serialize: (value) => JSON.stringify(value),
			deserialize: async () => undefined,
		};
		const c = await codec({serializer});
		await expect(c.decode(await c.encode(data))).rejects.toThrow('could not read');
	});
});

describe('the encryption key', () => {
	it('is asked for once, on first use, and again after a failure', async () => {
		let calls = 0;
		let fail = true;
		const key = await deriveWaxdbPayloadKey(root(1));
		const c = createWaxdbPayloadCodec<TestData>({
			namespace: NAMESPACE,
			encryptionKey: async () => {
				calls++;
				if (fail) throw new Error('no key yet');
				return key;
			},
		});
		expect(calls).toBe(0);

		await expect(c.encode(data)).rejects.toThrow('no key yet');
		fail = false;
		const payload = await c.encode(data);
		expect(await c.decode(payload)).toEqual(data);
		expect(calls).toBe(2);
	});
});
