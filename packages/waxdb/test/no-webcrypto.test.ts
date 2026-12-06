/**
 * The adapter where there is no `crypto.subtle`: a browser outside a secure
 * context (plain `http://` on anything but localhost, a LAN dev stack), where
 * only `crypto.getRandomValues` is left.
 *
 * `crypto` is replaced for this whole file, before anything derives or signs,
 * so every path below is the `@noble` one. The values they must reproduce were
 * all made with WebCrypto (the pinned ones in `keys.test.ts`, and a payload
 * pinned here), which is what shows the two paths give the same bytes.
 */
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';
import {
	createWaxdbAdapterFactory,
	createWaxdbPayloadCodec,
	createWaxdbSigner,
	deriveWaxdbPayloadKey,
	deriveWaxdbSeed,
	FLAG_AES_GCM,
	FLAG_GZIP,
	signerFromSeed,
} from '../src/index.js';
import {
	ACCOUNT,
	ENDPOINT,
	hex,
	root,
	sample,
	stand,
	unhex,
	type TestData,
	type TestSchema,
} from './helpers.js';

const webCrypto = globalThis.crypto;
const insecure = {
	getRandomValues: webCrypto.getRandomValues.bind(webCrypto),
} as unknown as Crypto;

beforeAll(() => {
	vi.stubGlobal('crypto', insecure);
});

afterAll(() => {
	vi.unstubAllGlobals();
});

const NAMESPACE = 'insecure.test';

it('really has no crypto.subtle', () => {
	expect(globalThis.crypto.subtle).toBeUndefined();
});

describe('without crypto.subtle: keys', () => {
	// the same vector as keys.test.ts, there derived and signed through WebCrypto
	const ROOT = '0x000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f' as const;

	it('derives the same keys', async () => {
		expect(hex(await deriveWaxdbSeed(ROOT))).toBe(
			'5d0c5273ae5a5566d4edc26a53387479b3ec402ca51728048849006f4c4c9c04',
		);
		expect(hex(await deriveWaxdbPayloadKey(ROOT))).toBe(
			'63ea9e3f2d50cf88a2a61c0c45d6fe6c733cc6680b43fff923036cbd8f3b4087',
		);
		expect(hex((await createWaxdbSigner(ROOT)).publicKey)).toBe(
			'ece10f2d41fad98605903bb720a3e74e0ce05432cf83829080a7acc252f932fb',
		);
	});

	it("signs waxdb's vector to the same signature", async () => {
		const signer = signerFromSeed(
			unhex('4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'),
		);
		const message =
			'waxdb store\n' +
			'Namespace: my.app-name_v2\n' +
			'Owner: ed25519-80c8c02fd8526709aff4b62492d9725940ee512c9ad36d49f2df8e6e0526875d\n' +
			'Counter: 1756290000000\n' +
			'Expected: any\n' +
			'Data: 0xb5b61e26984a9753cd53161750bd8a5b3fe72a360ce90d61c5c2e54fe53cac8e';
		expect(hex(await signer.sign(new TextEncoder().encode(message)))).toBe(
			'53d3b903fc85d09f619da907fddd30c57322db82b747ad840ca23bcf2a5b0228' +
				'7bd457f506cc7b137bf827164a833caebf21c294dff7ebf74cd0cb70d08c640b',
		);
	});
});

describe('without crypto.subtle: the payload', () => {
	// `sample('pinned', {a: 'first'})` for root(1) in this namespace, gzipped and
	// encrypted through WebCrypto
	const WEBCRYPTO_PAYLOAD =
		'036ff377243195b2528a2d52e34b90cd00cb8f0608cb9c8dd5da74a970d0b3d5f71b4e9f0141f69aa19c6f5de253ea35' +
		'1b36a911621b6a3e5f54388cdd8bf417b6b748568f9d82861448bf9c7389d362d3f3e9eebf242d1b1a66d31651d1df37' +
		'8a8bddca6425b9f317f167bb33b7384c167e1ca8b79b6737faf9b4e95892a4f16c2fad4e7b70a1f8ad53d38a9c54ebf3' +
		'e9946ded0c191aa1a6c6d8bb5d1b79077d575fbeb793';

	async function codec() {
		return createWaxdbPayloadCodec<TestData>({
			namespace: NAMESPACE,
			encryptionKey: await deriveWaxdbPayloadKey(root(1)),
		});
	}

	it('reads a payload a secure context wrote', async () => {
		const data = await (await codec()).decode(unhex(WEBCRYPTO_PAYLOAD));
		expect(data).toEqual(sample('pinned', {a: 'first'}));
	});

	it('writes a payload a secure context reads', async () => {
		const data = sample('written over http', {a: 'first'});
		const payload = await (await codec()).encode(data);
		expect(payload[0]).toBe(FLAG_GZIP | FLAG_AES_GCM);

		// opened with WebCrypto itself, and nothing of the adapter
		const aesKey = await webCrypto.subtle.importKey(
			'raw',
			new Uint8Array(await hkdfWithWebCrypto(unhex(root(1)), 'waxdb-aes-gcm-payload-key')),
			'AES-GCM',
			false,
			['decrypt'],
		);
		const namespace = new TextEncoder().encode(NAMESPACE);
		const additionalData = new Uint8Array([payload[0], ...namespace]);
		const gzipped = await webCrypto.subtle.decrypt(
			{name: 'AES-GCM', iv: payload.slice(1, 13), additionalData},
			aesKey,
			payload.slice(13),
		);
		const json = await new Response(
			new Blob([gzipped]).stream().pipeThrough(new DecompressionStream('gzip')),
		).text();
		expect(JSON.parse(json)).toEqual(data);
	});

	async function hkdfWithWebCrypto(ikm: Uint8Array, info: string): Promise<ArrayBuffer> {
		const material = await webCrypto.subtle.importKey('raw', new Uint8Array(ikm), 'HKDF', false, [
			'deriveBits',
		]);
		return webCrypto.subtle.deriveBits(
			{
				name: 'HKDF',
				hash: 'SHA-256',
				salt: new Uint8Array(0),
				info: new TextEncoder().encode(info),
			},
			material,
			256,
		);
	}
});

describe('without crypto.subtle: against a server', () => {
	it('pushes and pulls', async () => {
		const server = stand();
		// The server is not the one in an insecure context: it gets WebCrypto back
		// for as long as it handles a request.
		const fetchImpl: typeof globalThis.fetch = async (input, init) => {
			vi.stubGlobal('crypto', webCrypto);
			try {
				return await server.fetch(input, init);
			} finally {
				vi.stubGlobal('crypto', insecure);
			}
		};
		const factory = createWaxdbAdapterFactory<TestSchema>({
			endpoint: ENDPOINT,
			namespace: NAMESPACE,
			fetch: fetchImpl,
		});

		const a = factory(root(1));
		expect(await a.pull(ACCOUNT)).toEqual({success: true, data: null, counter: 0n});
		const counter = BigInt(Date.now());
		expect(await a.push(ACCOUNT, sample('over http'), counter)).toEqual({
			success: true,
			currentCounter: counter,
		});
		expect(globalThis.crypto.subtle).toBeUndefined();

		const b = factory(root(1));
		expect(await b.pull(ACCOUNT)).toEqual({success: true, data: sample('over http'), counter});
	});
});
