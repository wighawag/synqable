// The keys of an account's waxdb record, each from the account's root secret
// under a label of its own.
//
// waxdb's rule (its SPEC.md, "Keys"): the Ed25519 key is derived for waxdb
// alone, never reused from another service, and independent of the key that
// encrypts the payload. HKDF-SHA256 under two labels gives exactly that: neither
// key gives the other, nor the root.
//
// THE LABELS ARE PERMANENT. The signing key is the record's owner, so another
// label is another owner, which starts from an empty record; another payload
// label leaves every stored payload unreadable. `test/keys.test.ts` pins both.
import type {Signer} from '@waxdb/client';
import {ed25519PublicKey, ed25519Sign} from 'delegated-identity/ed25519';
import {hkdfSha256} from './crypto.js';

/**
 * An Ed25519 key, as `@waxdb/client` takes it: the raw 32-byte public key (the
 * record's owner) and pure Ed25519 (RFC 8032) over the bytes it is given.
 */
export type WaxdbSigner = Signer;

/**
 * The 32 secret bytes an account's waxdb keys derive from, as hex or as bytes.
 *
 * It is the `privateKey` synqable hands its adapter factories, and despite
 * that name nothing here uses it as a key: it is only ever HKDF input. It
 * should be a secret derived from the account's origin entropy for its data,
 * under a label of its own. It must not be a key that does something else: not
 * an origin signer's private key (its public key is public, so whatever is
 * derived from it falls with it), and not a key that signs or decrypts for
 * another service.
 */
export type WaxdbRoot = `0x${string}` | Uint8Array;

export const WAXDB_SIGNING_KEY_LABEL = 'waxdb-ed25519-signing-key';
export const WAXDB_PAYLOAD_KEY_LABEL = 'waxdb-aes-gcm-payload-key';

const ROOT_PATTERN = /^0x[0-9a-fA-F]{64}$/;

/** The root as 32 bytes. Throws on anything else, so a wrong input never silently becomes a key. */
export function rootBytes(root: WaxdbRoot): Uint8Array {
	if (typeof root !== 'string') {
		if (!(root instanceof Uint8Array) || root.length !== 32) {
			throw new Error('the waxdb root secret is 32 bytes');
		}
		return root;
	}
	if (!ROOT_PATTERN.test(root)) {
		throw new Error('the waxdb root secret is 32 bytes of 0x-prefixed hex');
	}
	const bytes = new Uint8Array(32);
	for (let i = 0; i < 32; i++) {
		bytes[i] = parseInt(root.slice(2 + i * 2, 4 + i * 2), 16);
	}
	return bytes;
}

/**
 * The Ed25519 private key (the 32-byte seed of RFC 8032) of an account's waxdb
 * record. Deterministic, so every device of the account derives the same
 * owner and so reaches the same record.
 */
export function deriveWaxdbSeed(root: WaxdbRoot): Promise<Uint8Array> {
	return hkdfSha256(rootBytes(root), WAXDB_SIGNING_KEY_LABEL, 32);
}

/** The AES-256-GCM key that encrypts an account's waxdb payload. */
export function deriveWaxdbPayloadKey(root: WaxdbRoot): Promise<Uint8Array> {
	return hkdfSha256(rootBytes(root), WAXDB_PAYLOAD_KEY_LABEL, 32);
}

/** A signer from an Ed25519 seed: WebCrypto where the runtime has Ed25519, `@noble/curves` otherwise. */
export function signerFromSeed(seed: Uint8Array): WaxdbSigner {
	if (seed.length !== 32) {
		throw new Error('an Ed25519 seed is 32 bytes');
	}
	return {
		publicKey: ed25519PublicKey(seed),
		sign: (message) => ed25519Sign(message, seed),
	};
}

/** The signer of an account's waxdb record, from its root secret. */
export async function createWaxdbSigner(root: WaxdbRoot): Promise<WaxdbSigner> {
	return signerFromSeed(await deriveWaxdbSeed(root));
}
