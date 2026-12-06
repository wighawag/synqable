/**
 * waxdb sync adapter for synqable.
 *
 * waxdb (https://github.com/wighawag/waxdb) stores one record per
 * `(namespace, owner)`, where the owner is an Ed25519 public key and only its
 * holder can read or write the record. This adapter keeps an account's synqable
 * data in such a record: gzipped, encrypted, and signed with a key derived for
 * waxdb alone.
 */
import {WaxdbError, isValidNamespace} from '@waxdb/client';
import type {InternalStorage, Schema, Serializer, SyncAdapterFactory} from 'synqable';
import {WaxdbSyncAdapter} from './adapter.js';
import {createWaxdbPayloadCodec} from './codec.js';
import {createWaxdbSigner, deriveWaxdbPayloadKey, rootBytes, type WaxdbSigner} from './keys.js';

export {WaxdbSyncAdapter, STALE_READ_WINDOW_MS, type WaxdbSyncAdapterConfig} from './adapter.js';
export {
	createWaxdbPayloadCodec,
	FLAG_GZIP,
	FLAG_AES_GCM,
	type WaxdbPayloadCodec,
	type WaxdbPayloadCodecConfig,
} from './codec.js';
export {
	createWaxdbSigner,
	deriveWaxdbSeed,
	deriveWaxdbPayloadKey,
	signerFromSeed,
	WAXDB_SIGNING_KEY_LABEL,
	WAXDB_PAYLOAD_KEY_LABEL,
	type WaxdbRoot,
	type WaxdbSigner,
} from './keys.js';
export {WaxdbError, WaxdbRateLimitError} from '@waxdb/client';

/**
 * Configuration of {@link createWaxdbAdapterFactory}.
 */
export interface WaxdbAdapterFactoryConfig<S extends Schema> {
	/** Base URL of the waxdb deployment, e.g. `https://waxdb.example.workers.dev` */
	endpoint: string;

	/**
	 * waxdb namespace: 1 to 255 characters of `[a-z0-9._-]`, not starting with
	 * `.`. Stricter than secp256k1-db's: no uppercase and no `:`.
	 */
	namespace: string;

	/**
	 * Whether to encrypt the payload (AES-256-GCM, with a key derived from the
	 * account's root secret under its own label). Default: true.
	 */
	encrypted?: boolean;

	/**
	 * Whether to gzip the payload, before encrypting it. Default: true. The
	 * whole payload is uploaded on every change, so this is what keeps a sync
	 * cheap.
	 */
	compressed?: boolean;

	/**
	 * Data to a string and back, the first step of the payload. Defaults to
	 * JSON. An app whose data holds what JSON cannot (bigints) passes its own.
	 */
	serializer?: Serializer<InternalStorage<S>>;

	/**
	 * The Ed25519 key of an account's record, instead of the one derived from
	 * its root secret. For an app that holds a key derived for waxdb some other
	 * way. It receives the same secret the factory does, so it can tell accounts
	 * apart: a signer shared by two accounts is ONE record for both.
	 */
	signer?: (privateKey: `0x${string}`) => WaxdbSigner | Promise<WaxdbSigner>;

	/** Sign a token per read. Default: true. False only against a `PUBLIC_READS` deployment */
	authenticatedReads?: boolean;

	/** Custom fetch implementation */
	fetch?: typeof globalThis.fetch;

	/** Request timeout in milliseconds. Default: 30000 */
	timeoutMs?: number;

	/**
	 * Retries of a `rate_limited` write (the store takes one write per second
	 * per record), as `@waxdb/client` takes them. Default: 4 attempts, from 1100 ms.
	 */
	retry?: {attempts?: number; baseDelayMs?: number};
}

/**
 * Creates a sync adapter factory for waxdb.
 *
 * The factory receives the `privateKey` synqable was given for the account.
 * Despite the name it is used as a ROOT SECRET and nothing else: the record's
 * Ed25519 key and the payload's encryption key are each derived from it with
 * HKDF-SHA256 under a label of their own. Give synqable a secret derived from
 * the account's origin entropy for its data. Do not give it a key that does
 * something else, such as an origin signer's private key.
 *
 * waxdb takes one write per second per record, so set the sync `debounceMs`
 * comfortably above one second.
 *
 * @example
 * ```typescript
 * import {createSyncableStore} from 'synqable';
 * import {createWaxdbAdapterFactory} from '@synqable/waxdb';
 *
 * const store = createSyncableStore({
 *   // ...schema, account, storage, defaultData
 *   privateKey: accountDataSecret, // 32 secret bytes, as 0x-prefixed hex
 *   sync: {
 *     adapterFactory: createWaxdbAdapterFactory({
 *       endpoint: 'https://waxdb.example.workers.dev',
 *       namespace: 'my.app',
 *     }),
 *     options: {debounceMs: 2000},
 *   },
 * });
 * ```
 */
export function createWaxdbAdapterFactory<S extends Schema>(
	config: WaxdbAdapterFactoryConfig<S>,
): SyncAdapterFactory<S> {
	const {endpoint, namespace, encrypted = true, compressed = true, serializer} = config;

	// A bug in the caller, so it is reported where the mistake is rather than as
	// a failed first sync.
	if (!isValidNamespace(namespace)) {
		throw new WaxdbError(
			'invalid_namespace',
			0,
			`"${namespace}" is not a valid waxdb namespace: 1 to 255 characters of ` +
				`[a-z0-9._-], not "." or "..", not starting with "."`,
		);
	}

	return (privateKey?: `0x${string}`) => {
		if (!privateKey) {
			throw new Error(
				'the waxdb adapter requires privateKey: the secret its signing and encryption keys derive from',
			);
		}
		rootBytes(privateKey); // throws on anything but 32 bytes of hex

		const customSigner = config.signer;
		return new WaxdbSyncAdapter<S>({
			endpoint,
			namespace,
			// derived on first use: the factory is synchronous, the derivation is not
			signer: customSigner ? () => customSigner(privateKey) : () => createWaxdbSigner(privateKey),
			codec: createWaxdbPayloadCodec<InternalStorage<S>>({
				namespace,
				serializer,
				compressed,
				encryptionKey: encrypted ? () => deriveWaxdbPayloadKey(privateKey) : undefined,
			}),
			authenticatedReads: config.authenticatedReads,
			fetch: config.fetch,
			timeoutMs: config.timeoutMs,
			retry: config.retry,
		});
	};
}
