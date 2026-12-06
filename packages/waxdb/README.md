# @synqable/waxdb

A [synqable](https://github.com/wighawag/synqable) sync adapter for [waxdb](https://github.com/wighawag/waxdb): a key-value store where a record belongs to an Ed25519 public key, and only the holder of that key can read or write it.

It keeps an account's synqable data in one waxdb record: gzipped, encrypted, and signed with a key derived for waxdb alone. It is a separate package so that `synqable` itself stays free of its dependencies.

```bash
npm i synqable @synqable/waxdb
```

## Using it

```ts
import {createSyncableStore} from 'synqable';
import {createWaxdbAdapterFactory} from '@synqable/waxdb';

const store = createSyncableStore({
	schema,
	account: '0x1234...',
	privateKey: accountDataSecret, // 32 secret bytes as 0x-prefixed hex, see "The root secret"
	storage: {adapterFactory: storageFactory, key: 'my-app'},
	defaultData: () => ({settings: {}, tasks: {}}),
	sync: {
		adapterFactory: createWaxdbAdapterFactory({
			endpoint: 'https://waxdb.example.workers.dev',
			namespace: 'my.app',
		}),
		options: {debounceMs: 2000},
	},
});
```

With a multi-account store, pass the same factory to `createSyncableStoreFactory`: it is called once per account, with that account's secret.

Two things differ from synqable's secp256k1-db adapter and are easy to trip on:

- **The namespace is stricter.** 1 to 255 characters of `[a-z0-9._-]`, not starting with `.`. No uppercase and no `:`. The factory throws when it is created with anything else.
- **Set `debounceMs` comfortably above one second.** waxdb's public deployment takes one write per second per record. A refused write is retried, but a debounce of 1000 (synqable's default) will meet it regularly.

## The root secret

synqable hands every adapter factory the `privateKey` it was given for the account. This adapter uses it as a **root secret and nothing else**. Two keys are derived from it with HKDF-SHA256, each under a label of its own, so neither gives the other, nor the root:

| key | label | used for |
| --- | --- | --- |
| Ed25519 seed | `waxdb-ed25519-signing-key` | signing writes and read tokens. Its public key is the record's owner |
| AES-256 key | `waxdb-aes-gcm-payload-key` | encrypting the payload |

The derivation is deterministic, which is how every device of an account ends up with the same owner and so the same record.

What to pass:

- **A secret derived from the account's origin entropy, for its data, under a label of its own.** 32 bytes.
- **With `@etherplay/connect` 0.23.1 or later, that is `account.dataSecret`**, present on every signed-in account (hosted or wallet, the same value on both) and derived exactly that way (`deriveDataSecret`). It exists only once the user has signed in (`step: 'SignedIn'`): a connection that stops at a connected wallet has no secret, so no sync. Not 0.23.0: its sign-in popup logged the hosted account, secrets included, to the console.
- **Not a key that does something else.** Not an origin signer's private key: its public key is public, so anything derived from it falls with it. Not a key that signs or decrypts for another service: waxdb asks for a key derived for waxdb alone, and that only holds if the root is not shared either.

**The labels and the root are permanent.** A different root or label is a different owner, which starts from an empty record. The devices push again (the device is the source of truth, the server is a cache), but a fresh device that relied on the server copy finds nothing.

An app that already holds an Ed25519 key derived for waxdb can supply it instead:

```ts
createWaxdbAdapterFactory({
	endpoint,
	namespace,
	signer: (privateKey) => ({publicKey, sign: (message) => signature}),
});
```

`signer` receives the account's secret so that it can tell accounts apart. The record is addressed by the signer's public key and never by the account's address, so one signer shared by two accounts is one record for both.

## What is stored

```
data -> serializer (a JSON string) -> UTF-8 -> gzip -> AES-256-GCM -> payload

payload = flags (1 byte) || body
flags   = bit 0: gzip, bit 1: AES-256-GCM
body    = encrypted: iv (12 bytes) || ciphertext || tag (16 bytes). Otherwise the plaintext
```

waxdb's payload is bytes, so there is no base64 and no `enc:` prefix. Compression comes before encryption: ciphertext does not compress, and since the whole payload is uploaded on every change, compression is what keeps a sync cheap. Both are on by default (`compressed`, `encrypted`).

The encryption authenticates the flags and the namespace along with the data, so a server cannot hand back the record of another namespace or flip the compression bit.

A reader follows the flags, not its own configuration: a device that turns compression or encryption on still reads what an older setting wrote. The exception is an encrypted payload met by an adapter created with `encrypted: false`, which is an `EncryptedDataError`.

An app whose data holds what JSON cannot (bigints) passes its own `serializer`, the same `Serializer` synqable's storage adapters take.

## How a sync maps onto waxdb

synqable pulls, merges, and pushes when the merge says the server is behind.

- **Every push says what it believed.** The push after a pull that found nothing carries `Expected: none`, so two devices' first pushes cannot replace each other. Otherwise it carries the counter the pull saw, so a push on top of a stale pull is refused instead of silently overwriting.
- **A refused push is a conflict, not an error in the protocol.** It comes back as a failed push with `currentCounter`, and the store's retry pulls, merges and pushes again.
- **An unchanged record costs a `304`.** A pull names the counter it last saw (`If-None-Match`), so the periodic sync of an idle device transfers no payload.
- **A read that lags a write is recognised.** The store behind waxdb is eventually consistent: for up to a minute after a write, a read can still answer with the record before it, or with nothing. Counters only go up, so within that minute the adapter answers such a read from what it last saw instead.
- **A device whose clock is ahead still syncs.** waxdb refuses a counter more than 60 seconds ahead of its own clock, and synqable takes the counter from the device's clock. The adapter then writes with the stored counter plus one.
- **`rate_limited` is retried** with backoff (`retry`), and after that the store retries the sync.
- **Reads are authenticated**: a short-lived token is signed for each one. Against a deployment with `PUBLIC_READS`, pass `authenticatedReads: false` to skip the signature.

## Without WebCrypto

A browser outside a secure context (plain `http://` on anything but localhost, such as a LAN dev stack) has no `crypto.subtle`. The adapter then derives, signs, hashes and encrypts with `@noble`, and produces the same bytes: a device on `http://` and a device on `https://` share one record. It uses WebCrypto wherever it exists.

Compression uses `CompressionStream`, which does not need a secure context. On a runtime without it, pass `compressed: false`.

## Options

| option | default | |
| --- | --- | --- |
| `endpoint` | | base URL of the waxdb deployment |
| `namespace` | | see above |
| `encrypted` | `true` | AES-256-GCM |
| `compressed` | `true` | gzip, before encryption |
| `serializer` | JSON | data to a string and back |
| `signer` | derived | `(privateKey) => {publicKey, sign}` |
| `authenticatedReads` | `true` | sign a token per read |
| `fetch` | `globalThis.fetch` | |
| `timeoutMs` | `30000` | per request, body included |
| `retry` | `{attempts: 4, baseDelayMs: 1100}` | for `rate_limited` writes |

Also exported: `WaxdbSyncAdapter` (the adapter class, for a signer and a codec of your own), `createWaxdbPayloadCodec`, `createWaxdbSigner`, `deriveWaxdbSeed`, `deriveWaxdbPayloadKey` and `signerFromSeed`.

## Moving from secp256k1-db

waxdb is a new service, not a migration: an account that moves starts from an empty record, and each device pushes its data on its next sync. Nothing is copied from the old service, which keeps running for the apps that cannot be rebuilt.
