// The one crypto module of the adapter: HKDF-SHA256 and AES-256-GCM through
// WebCrypto when the runtime has `crypto.subtle` (current browsers, Node,
// Cloudflare Workers, Bun), `@noble/hashes` and `@noble/ciphers` otherwise
// (older browsers, and plain-http origins such as a LAN dev stack, which are
// not a secure context and so have no `crypto.subtle`). Both paths give the
// same bytes: the tests run every vector on both.
//
// Ed25519 and SHA-256 are `delegated-identity/ed25519`'s, which makes the same
// choice the same way and is what the waxdb server verifies with.
//
// `crypto.subtle` is looked up on every call rather than once, so a test can
// take it away and get the fallback path.
import {gcm} from '@noble/ciphers/aes';
import {hkdf} from '@noble/hashes/hkdf';
import {sha256} from '@noble/hashes/sha2';

function subtle(): SubtleCrypto | undefined {
	return (globalThis as {crypto?: Crypto}).crypto?.subtle;
}

/** A copy whose buffer is a plain ArrayBuffer, as WebCrypto's types want. */
function buffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	return new Uint8Array(bytes);
}

const encoder = new TextEncoder();

/** HKDF-SHA256 (RFC 5869) with an empty salt: `length` bytes of `ikm` for the label `info`. */
export async function hkdfSha256(
	ikm: Uint8Array,
	info: string,
	length: number,
): Promise<Uint8Array> {
	const label = encoder.encode(info);
	const webCrypto = subtle();
	if (webCrypto) {
		const key = await webCrypto.importKey('raw', buffer(ikm), 'HKDF', false, ['deriveBits']);
		return new Uint8Array(
			await webCrypto.deriveBits(
				{name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: label},
				key,
				length * 8,
			),
		);
	}
	return hkdf(sha256, ikm, new Uint8Array(0), label, length);
}

/** AES-256-GCM encryption with a 96-bit IV and a 128-bit tag: the ciphertext then the tag. */
export async function aesGcmEncrypt(
	key: Uint8Array,
	iv: Uint8Array,
	plaintext: Uint8Array,
	associatedData: Uint8Array,
): Promise<Uint8Array> {
	checkAesGcm(key, iv);
	const webCrypto = subtle();
	if (webCrypto) {
		const cryptoKey = await webCrypto.importKey('raw', buffer(key), 'AES-GCM', false, ['encrypt']);
		return new Uint8Array(
			await webCrypto.encrypt(
				{name: 'AES-GCM', iv: buffer(iv), additionalData: buffer(associatedData), tagLength: 128},
				cryptoKey,
				buffer(plaintext),
			),
		);
	}
	return gcm(key, iv, associatedData).encrypt(plaintext);
}

/** AES-256-GCM decryption of the ciphertext then the tag. Throws when the tag does not authenticate it. */
export async function aesGcmDecrypt(
	key: Uint8Array,
	iv: Uint8Array,
	sealed: Uint8Array,
	associatedData: Uint8Array,
): Promise<Uint8Array> {
	checkAesGcm(key, iv);
	if (sealed.length < 16) {
		throw new Error('an AES-GCM ciphertext ends with its 16-byte tag');
	}
	const webCrypto = subtle();
	if (webCrypto) {
		const cryptoKey = await webCrypto.importKey('raw', buffer(key), 'AES-GCM', false, ['decrypt']);
		return new Uint8Array(
			await webCrypto.decrypt(
				{name: 'AES-GCM', iv: buffer(iv), additionalData: buffer(associatedData), tagLength: 128},
				cryptoKey,
				buffer(sealed),
			),
		);
	}
	return gcm(key, iv, associatedData).decrypt(sealed);
}

function checkAesGcm(key: Uint8Array, iv: Uint8Array): void {
	if (key.length !== 32) {
		throw new Error('an AES-256 key is 32 bytes');
	}
	if (iv.length !== 12) {
		throw new Error('an AES-GCM IV is 96 bits');
	}
}

/** `length` random bytes: `crypto.getRandomValues` exists on plain-http origins too. */
export function randomBytes(length: number): Uint8Array {
	return (globalThis as {crypto: Crypto}).crypto.getRandomValues(new Uint8Array(length));
}
