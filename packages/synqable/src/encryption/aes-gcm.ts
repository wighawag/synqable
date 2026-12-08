// AES-256-GCM over a key derived from the private key with HKDF-SHA256, through
// WebCrypto when the runtime has `crypto.subtle` (current browsers, Node,
// Cloudflare Workers, Bun), `@noble/hashes` and `@noble/ciphers` otherwise (a
// browser outside a secure context: plain `http://` on anything but localhost,
// such as a LAN dev stack, has only `crypto.getRandomValues`). Both paths give
// the same bytes, so data written on one reads on the other; the tests run both.
//
// `crypto.subtle` is looked up on every call rather than once, so a test can
// take it away and get the fallback path.
import {gcm} from '@noble/ciphers/aes';
import {hkdf} from '@noble/hashes/hkdf';
import {sha256} from '@noble/hashes/sha2';
import type {EncryptionProvider} from './types.js';

const SALT = 'synqable-v1';
const DEFAULT_INFO = 'aes-gcm-key';
const IV_LENGTH = 12;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function subtle(): SubtleCrypto | undefined {
	return (globalThis as {crypto?: Crypto}).crypto?.subtle;
}

function hexToBytes(hex: `0x${string}`): Uint8Array<ArrayBuffer> {
	const hexString = hex.slice(2);
	const bytes = new Uint8Array(hexString.length / 2);
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = parseInt(hexString.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

// In chunks: a spread of every byte into one `String.fromCharCode` call
// overflows the stack past a few hundred kilobytes.
const CHUNK = 0x8000;

function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i += CHUNK) {
		binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
	}
	return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

type Key = {webCrypto: CryptoKey} | {raw: Uint8Array};

async function deriveKey(privateKey: `0x${string}`, info: string): Promise<Key> {
	const ikm = hexToBytes(privateKey);
	const salt = encoder.encode(SALT);
	const label = encoder.encode(info);
	const webCrypto = subtle();
	if (webCrypto) {
		const keyMaterial = await webCrypto.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
		return {
			webCrypto: await webCrypto.deriveKey(
				{name: 'HKDF', hash: 'SHA-256', salt, info: label},
				keyMaterial,
				{name: 'AES-GCM', length: 256},
				false,
				['encrypt', 'decrypt'],
			),
		};
	}
	return {raw: hkdf(sha256, ikm, salt, label, 32)};
}

/**
 * An {@link EncryptionProvider} for `privateKey`: AES-256-GCM, a random 96-bit
 * IV, the IV then the ciphertext and its tag, as base64.
 *
 * `options.info` is the HKDF label the AES key is derived under (default
 * `aes-gcm-key`, what every earlier version used). An app that derives several
 * keys from one secret passes a label of its own for each use, so that one key
 * gives no other. It fits {@link EncryptionProviderFactory} as
 * `(privateKey) => createAesGcmProvider(privateKey, {info})`.
 */
export function createAesGcmProvider(
	privateKey: `0x${string}`,
	options?: {info?: string},
): EncryptionProvider {
	const info = options?.info ?? DEFAULT_INFO;
	// Per path: a key derived through WebCrypto cannot serve the fallback, and a
	// test (or a runtime) may switch between them.
	let cached: {path: 'webcrypto' | 'noble'; key: Promise<Key>} | undefined;

	function getKey(): Promise<Key> {
		const path = subtle() ? 'webcrypto' : 'noble';
		if (!cached || cached.path !== path) {
			cached = {path, key: deriveKey(privateKey, info)};
		}
		return cached.key;
	}

	return {
		async encrypt(data) {
			const key = await getKey();
			const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
			const plaintext = encoder.encode(data);
			const webCrypto = subtle();
			const sealed =
				'webCrypto' in key && webCrypto
					? new Uint8Array(await webCrypto.encrypt({name: 'AES-GCM', iv}, key.webCrypto, plaintext))
					: gcm((key as {raw: Uint8Array}).raw, iv).encrypt(plaintext);
			const combined = new Uint8Array(iv.length + sealed.length);
			combined.set(iv);
			combined.set(sealed, iv.length);
			return bytesToBase64(combined);
		},
		async decrypt(encryptedData) {
			const key = await getKey();
			const combined = base64ToBytes(encryptedData);
			const iv = combined.slice(0, IV_LENGTH);
			const sealed = combined.slice(IV_LENGTH);
			const webCrypto = subtle();
			const plaintext =
				'webCrypto' in key && webCrypto
					? new Uint8Array(await webCrypto.decrypt({name: 'AES-GCM', iv}, key.webCrypto, sealed))
					: gcm((key as {raw: Uint8Array}).raw, iv).decrypt(sealed);
			return decoder.decode(plaintext);
		},
	};
}
