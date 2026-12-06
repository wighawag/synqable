import {ed25519} from '@noble/curves/ed25519';
import {describe, expect, it} from 'vitest';
import {
	createWaxdbSigner,
	deriveWaxdbPayloadKey,
	deriveWaxdbSeed,
	signerFromSeed,
	WAXDB_PAYLOAD_KEY_LABEL,
	WAXDB_SIGNING_KEY_LABEL,
} from '../src/index.js';
import {hex, root, unhex} from './helpers.js';

// The bytes 00 01 02 ... 1f
const ROOT = '0x000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f' as const;

// HKDF-SHA256 with an empty salt, computed with node:crypto's hkdfSync, which
// shares no code with the adapter:
//
//   hkdfSync('sha256', root, Buffer.alloc(0), label, 32)
//
// IF ONE OF THESE CHANGES, EVERY ACCOUNT'S RECORD IS GONE. A different seed is
// a different owner, which starts from an empty record; a different payload
// key leaves every stored payload unreadable. Changing a label is a migration
// (waxdb SPEC.md, "Keys"), never an edit to this file.
const PINNED_SEED = '5d0c5273ae5a5566d4edc26a53387479b3ec402ca51728048849006f4c4c9c04';
const PINNED_PAYLOAD_KEY = '63ea9e3f2d50cf88a2a61c0c45d6fe6c733cc6680b43fff923036cbd8f3b4087';
const PINNED_PUBLIC_KEY = 'ece10f2d41fad98605903bb720a3e74e0ce05432cf83829080a7acc252f932fb';

describe('key derivation', () => {
	it('is pinned: the labels and the derivation never change', async () => {
		expect(WAXDB_SIGNING_KEY_LABEL).toBe('waxdb-ed25519-signing-key');
		expect(WAXDB_PAYLOAD_KEY_LABEL).toBe('waxdb-aes-gcm-payload-key');

		expect(hex(await deriveWaxdbSeed(ROOT))).toBe(PINNED_SEED);
		expect(hex(await deriveWaxdbPayloadKey(ROOT))).toBe(PINNED_PAYLOAD_KEY);
		expect(hex((await createWaxdbSigner(ROOT)).publicKey)).toBe(PINNED_PUBLIC_KEY);
	});

	it('gives every device of an account the same keys', async () => {
		expect(hex(await deriveWaxdbSeed(ROOT))).toBe(hex(await deriveWaxdbSeed(ROOT)));
		expect(hex(await deriveWaxdbSeed(unhex(ROOT)))).toBe(PINNED_SEED);
		expect(
			hex(await deriveWaxdbSeed(ROOT.toUpperCase().replace('0X', '0x') as `0x${string}`)),
		).toBe(PINNED_SEED);
	});

	it('keeps the signing key, the encryption key and the root apart', async () => {
		const seed = hex(await deriveWaxdbSeed(ROOT));
		const payloadKey = hex(await deriveWaxdbPayloadKey(ROOT));
		expect(seed).not.toBe(payloadKey);
		expect(seed).not.toBe(ROOT.slice(2));
		expect(payloadKey).not.toBe(ROOT.slice(2));
	});

	it('gives two accounts two owners', async () => {
		const a = await createWaxdbSigner(root(1));
		const b = await createWaxdbSigner(root(2));
		expect(hex(a.publicKey)).not.toBe(hex(b.publicKey));
	});

	it('refuses a root that is not 32 bytes', async () => {
		expect(() => deriveWaxdbSeed('0x1234')).toThrow('32 bytes');
		expect(() => deriveWaxdbSeed(new Uint8Array(31))).toThrow('32 bytes');
		expect(() => deriveWaxdbPayloadKey('not hex' as `0x${string}`)).toThrow('32 bytes');
		await expect(createWaxdbSigner(`0x${'zz'.repeat(32)}`)).rejects.toThrow('32 bytes');
	});
});

describe('the signer', () => {
	// waxdb's vectors.json: its fixed private key, the owner it gives, and the
	// vector "store, millisecond counter". Ed25519 is deterministic, so a
	// conforming signer produces exactly this signature.
	const VECTOR_SEED = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
	const VECTOR_PUBLIC_KEY = '80c8c02fd8526709aff4b62492d9725940ee512c9ad36d49f2df8e6e0526875d';
	const VECTOR_MESSAGE =
		'waxdb store\n' +
		'Namespace: my.app-name_v2\n' +
		'Owner: ed25519-80c8c02fd8526709aff4b62492d9725940ee512c9ad36d49f2df8e6e0526875d\n' +
		'Counter: 1756290000000\n' +
		'Expected: any\n' +
		'Data: 0xb5b61e26984a9753cd53161750bd8a5b3fe72a360ce90d61c5c2e54fe53cac8e';
	const VECTOR_SIGNATURE =
		'53d3b903fc85d09f619da907fddd30c57322db82b747ad840ca23bcf2a5b0228' +
		'7bd457f506cc7b137bf827164a833caebf21c294dff7ebf74cd0cb70d08c640b';

	it("reproduces waxdb's vector", async () => {
		const signer = signerFromSeed(unhex(VECTOR_SEED));
		expect(hex(signer.publicKey)).toBe(VECTOR_PUBLIC_KEY);
		const signature = await signer.sign(new TextEncoder().encode(VECTOR_MESSAGE));
		expect(hex(signature)).toBe(VECTOR_SIGNATURE);
	});

	it('agrees with @noble/curves on the derived key', async () => {
		const seed = await deriveWaxdbSeed(ROOT);
		const signer = await createWaxdbSigner(ROOT);
		const message = new TextEncoder().encode('any bytes at all');

		expect(hex(signer.publicKey)).toBe(hex(ed25519.getPublicKey(seed)));
		expect(hex(await signer.sign(message))).toBe(hex(ed25519.sign(message, seed)));
	});

	it('refuses a seed that is not 32 bytes', () => {
		expect(() => signerFromSeed(new Uint8Array(16))).toThrow('32 bytes');
	});
});
