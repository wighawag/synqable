# ADR: A waxdb sync adapter, as its own package

**Status:** accepted

## Context

synqable ships one sync adapter, `sync/adapters/secp256k1-db`, for the service of the same name: JSON-RPC, an ethereum address as the record's owner, an EIP-191 signature from a secp256k1 key, and the payload as a JSON string (so ciphertext is base64 inside an `enc:` string). That service is frozen (worker `secp256k1-kv-db`) and still serves games that cannot be rebuilt, so the adapter stays exactly as it is.

Its successor is [waxdb](https://github.com/wighawag/waxdb), with a different protocol on every point that matters to an adapter:

- the owner is an Ed25519 public key (`ed25519-<64 hex>`), and the signer is `{publicKey: Uint8Array, sign(message: Uint8Array)}` (waxdb decision 21)
- the payload is raw bytes (decision 12), and waxdb asks its clients to compress before encrypting (decision 13)
- reads are authenticated by default with a per-read token signed by the same key (decision 16)
- a rejected write is a `409` carrying the `current` record, a write can state what it believed with `Expected` (decision 8), and the store takes one write per second per key (`rate_limited`)
- the device is the source of truth and the server is a cache (decision 2), which is already how synqable syncs: a pull is input to a merge

`@waxdb/client` 0.2.0 (MIT, no runtime dependencies) implements the wire format and is held to waxdb's `vectors.json`.

How synqable gets its keys today: the store is handed one `privateKey` (32 bytes of hex), and every adapter factory receives it. The localStorage factory and the secp256k1-db factory both use it as HKDF-SHA256 input for the AES-GCM key; the secp256k1-db factory also uses it directly as the secp256k1 signing key.

## Decision

### Its own package: `@synqable/waxdb`

The adapter lives in `packages/waxdb` and is published as `@synqable/waxdb`. `synqable` is its peer dependency and gets no code change, not even an export: an app that does not sync to waxdb installs none of this.

It is a separate package because it has dependencies and `synqable` should not: `@waxdb/client`, and the JavaScript crypto a browser needs when WebCrypto is missing (below). The secp256k1-db adapter stays inside `synqable`, where its users already find it.

### Public API

One factory:

```ts
import {createWaxdbAdapterFactory} from '@synqable/waxdb';

const syncAdapterFactory = createWaxdbAdapterFactory<S>({
	endpoint: 'https://waxdb.rim.workers.dev',
	namespace: 'my.app', // waxdb's charset: [a-z0-9._-], no ':' (checked when the factory is created)
	// all optional:
	encrypted: true, // default
	compressed: true, // default
	serializer, // Serializer<InternalStorage<S>>, default JSON (an app with bigints passes its own)
	signer: (privateKey) => mySigner, // replaces the derived signing key
	authenticatedReads: true, // false only against a PUBLIC_READS deployment
	fetch,
	timeoutMs: 30000,
	retry: {attempts, baseDelayMs}, // rate_limited retries, passed to @waxdb/client
});
```

It returns a `SyncAdapterFactory<S>`: `(privateKey) => WaxdbSyncAdapter<S>`, and throws without a `privateKey`, as the secp256k1-db one does. Also exported: the `WaxdbSyncAdapter` class, `createWaxdbPayloadCodec`, `createWaxdbSigner`, `deriveWaxdbSeed`, `deriveWaxdbPayloadKey`, `signerFromSeed`, the two labels, and `WaxdbError`.

There is deliberately no variant with one fixed signer for the whole factory (the shape of `createSecp256k1DBSyncAdapterFactory`). There the record is addressed by the account passed to `pull` and `push`; in waxdb it is addressed by the signer's public key alone, so one signer shared by a multi-account store would make every account read and write the same record. `signer` is therefore a function of the account's secret, and an adapter refuses a second account.

### The keys come from a root secret, and the root comes from the origin entropy

waxdb's rule (SPEC.md, Keys): the Ed25519 key is derived for waxdb alone, under its own label, never reused from another service, and independent of the encryption key. The pattern is `delegated-identity`'s `deriveKeySet`: HKDF-SHA256 of 32 secret bytes, one label per key.

- **Input.** The `privateKey` the factory receives, treated as 32 opaque secret bytes: a root. Nothing in the adapter uses it as a key.
- **Derivation.** HKDF-SHA256 with an empty salt (as `delegated-identity` does):

  | key | `info` |
  | --- | --- |
  | Ed25519 seed (RFC 8032 private key) | `waxdb-ed25519-signing-key` |
  | AES-256 payload key | `waxdb-aes-gcm-payload-key` |

  Deterministic, so every device of an account derives the same owner. Two labels, so neither key gives the other, nor the root, and the payload key is not the local-storage key either.
- **Permanent once shipped.** A different label or root is a different owner, which starts from an empty record (the devices re-push, by decision 2), and a different payload key leaves stored payloads unreadable. `test/keys.test.ts` pins both to values computed with `node:crypto`.
- **What the app must pass.** A secret derived from the account's origin entropy for its data, under a label of its own. Not `signer.privateKey` (the origin signer): `@etherplay/connect`'s `deriveOriginKeys` documents why (that key's public key is public, so once it is recoverable from it, so is everything derived from it). Not a `keySet` key: those sign and decrypt for other services.

**The matching change in `@etherplay/connect` is not part of this work, and has shipped since** (2026-12-06, `@etherplay/connect` 0.23.0 and `@etherplay/connect-core` 0.10.0, its `plans/origin-data-secret.md`): `account.dataSecret` is `HKDF-SHA256(originEntropy, "etherplay-connect origin data secret")`, stored beside `keySet`, the same on the hosted and the wallet path, and it is what an app passes as synqable's `privateKey`. It follows the origin entropy, so a future key rotation or a Safe operator takeover changes it, and with it the waxdb owner. The rest of this paragraph is what was written before that release. Today an origin account holds `signer.privateKey` and `keySet`, and the origin entropy is not kept, so there is nothing right to pass yet. `deriveOriginKeys` should also return a data secret, `HKDF-SHA256(originEntropy, <its own label>)`, persisted beside `keySet`, with a stored account that lacks it treated as outdated the way an account without a `keySet` is. The app then passes it as synqable's `privateKey`, and the waxdb key, the payload key and the local-storage key all hang off the origin entropy. Until then, an app that ships with another root will change owner (and local-storage key) when it moves to the right one.

An app that instead holds an Ed25519 key derived for waxdb directly supplies `signer`.

### Crypto: WebCrypto where it exists, `@noble` where it does not

A browser outside a secure context (plain `http://` on anything but localhost, a LAN dev stack) has no `crypto.subtle`, and older browsers have no Ed25519 in it. The adapter follows the pattern of missiv's `cipher.ts` and `delegated-identity`'s `crypto.ts`:

- **Ed25519 and SHA-256** are `delegated-identity/ed25519`'s: WebCrypto when it signs RFC 8032's test vector correctly (the seed is imported as PKCS#8), `@noble/curves` otherwise. It is the code the waxdb server verifies with.
- **HKDF-SHA256 and AES-256-GCM** go through WebCrypto when `crypto.subtle` exists, `@noble/hashes` and `@noble/ciphers` otherwise (`src/crypto.ts`).
- **gzip** is the native `CompressionStream`, which is not gated on a secure context.

Both paths give the same bytes, so a device on `http://` and a device on `https://` share a record. `test/no-webcrypto.test.ts` removes `crypto.subtle` for a whole file and reproduces values made with WebCrypto.

Dependencies of the package: `@waxdb/client`, `delegated-identity`, `@noble/hashes`, `@noble/ciphers` (the `@noble` majors match `delegated-identity`'s, so an app gets one copy). Dev only: `@waxdb/server` and `@noble/curves`. `@waxdb/server` is AGPL; as a devDependency it stands a server up in the test process and nothing published imports it, which is the arrangement `@waxdb/client` itself uses.

### Payload: serialize, compress, encrypt

The payload is bytes, so the pipeline is a byte pipeline and base64 never appears:

```
InternalStorage -> serializer (JSON string) -> UTF-8 -> gzip -> AES-256-GCM -> payload
payload = flags (1 byte) || body
flags   = bit 0: gzip, bit 1: AES-256-GCM. Any other bit set is an error
body    = encrypted: iv (12 bytes) || ciphertext || tag (16 bytes). Otherwise the (compressed) bytes
```

- **Compression** before encryption, never after (waxdb decision 13). On by default.
- **Encryption** is AES-256-GCM with a random 96-bit IV. On by default. The additional authenticated data is the flags byte followed by the namespace, so a server cannot flip the compression bit or hand back another namespace's record of the same account.
- **Reading** follows the flags, not the configuration, so a device that turns compression or encryption on reads what an older setting wrote. One exception: a payload that is encrypted when the adapter was created with `encrypted: false` is an `EncryptedDataError`, as elsewhere in synqable.

### Mapping onto synqable's sync model

A sync is `pull`, merge, then `push` when the merge says the server is behind. The store picks the counter: `max(clock, pulled + 1)`, which satisfies waxdb's counter rules for a device whose clock is right.

| waxdb | adapter |
| --- | --- |
| `GET` answers `404` | `pull`: `data: null`, `counter: 0n`. The next push carries `Expected: none`, which is what stops two devices' first pushes from clobbering each other |
| a tombstone | `pull`: `data: null` with the tombstone's counter. synqable never deletes, but another client may have |
| a record | `pull`: the decoded payload and its counter. The next push carries `Expected: <that counter>`, so a push on top of a stale pull is a conflict, not a silent overwrite |
| `304` | `pull` sends `If-None-Match` with the counter of the payload it last saw (pulled or pushed) and decodes its kept copy again, so the periodic sync of an idle device transfers no payload |
| a read behind a write | the store is eventually consistent, so for up to a minute after a write a read can answer with the record before it, or with nothing. Counters only go up: within 60 seconds of seeing a counter, `pull` answers a read that is behind it from the kept copy. After that the server is believed, so a record that is really gone is pushed again |
| `409` (`counter_not_increasing`, `precondition_failed`) | `push`: `{success: false, currentCounter: current.counter, error}`, and the kept copy is dropped. The store's retry then pulls, merges and pushes again, which is the convergence. Its backoff starts at one second, which is also what the store's write rate needs |
| `429 rate_limited` | retried by `@waxdb/client` with backoff; once exhausted, a failed push, and the store retries the sync |
| `400 counter_in_future` | the device's clock is more than 60 seconds ahead. `push` retries once with `stored + 1` (or `0` when there is no record), which is always acceptable, instead of failing every sync until the clock is fixed |
| anything else, a timeout, a payload that does not decode | `{success: false, error}`, never an overwrite |

The account address passed to `pull` and `push` does not address anything in waxdb. The adapter checks that it stays the same.

`debounceMs` defaults to 1000 in synqable and waxdb wants it comfortably above one second. The adapter cannot set a store option, so the README says to use 2000 or more.

### Tests

All against a real `@waxdb/server` standing in the test process (its `createServer` over a `Map` storage, reached through the `fetch` option, so no port and nothing to stop). The storage fake adds the two things Cloudflare KV does that a `Map` does not: reads that lag writes, and a refused write rate.

- `test/adapter.test.ts`: `Expected` for a first push, after a pull, after its own push; two devices converging through a `409`; a tombstone; `304` reuse; late reads and the window; `counter_in_future`; `rate_limited`; authenticated reads (another key reads nothing); the account guard; the factory.
- `test/store.test.ts`: `createSyncableStore` instances syncing through it, including two devices writing at once.
- `test/keys.test.ts`: derivation pinned to fixed vectors; the signer agrees with `@noble/curves` and reproduces a signature from waxdb's `vectors.json`.
- `test/codec.test.ts`: every flag combination, no `enc:` or base64, another namespace and another key refused, unknown flags refused.
- `test/no-webcrypto.test.ts`: the same keys, the same signature, payloads readable both ways and a round trip, without `crypto.subtle`.
- synqable's own tests are untouched.

## Rejected

- **Inside `synqable`, exported from its root.** It would put `@waxdb/client` and the `@noble` fallbacks in every synqable install.
- **Deriving from `signer.privateKey`.** It is what an `@etherplay/connect` app has today, and what synqable's own encryption has been given so far, but it is the wrong root (above), and the root cannot be changed later without changing the owner.
- **WebCrypto only, with an injected Ed25519 for old runtimes.** It leaves plain `http://` without HKDF, AES-GCM and SHA-256 as well.
- **A second HKDF salt or the existing `synqable-v1` salt.** The label is what separates keys; an empty salt is what the sibling libraries use.
- **A core change to retry a conflict at once.** After a conflict another device has just written, and the store's one-write-per-second rule would refuse an immediate write anyway; the store's existing one-second backoff fits.

## Consequences

- A new package to publish. The first publish of a new name is a manual step.
- `.changeset/config.json` sets `onlyUpdatePeerDependentsWhenOutOfRange`: without it a minor release of `synqable` would force a major of `@synqable/waxdb`, because changesets bumps peer dependents to a major by default.
- Moving an app from secp256k1-db to waxdb starts from an empty record (waxdb decision 1); each device re-pushes on its next sync.

## Left open

- **The data secret in `@etherplay/connect`**: no longer open, shipped 2026-12-06 as `account.dataSecret` (connect 0.23.0, above). Nothing should adopt the adapter with another root.
- **synqable's local-storage encryption on plain `http://`.** `encryption/aes-gcm.ts` uses `crypto.subtle` only. The waxdb adapter works there; an encrypted localStorage adapter does not.
- **Verifying a read.** The adapter does not check the stored signature of what it pulls. With encryption on, AES-GCM already authenticates the payload; with `encrypted: false` a server could hand back anything, a gzip bomb included. A rollback to an older, validly signed record is not detectable either way.
- **`subscribe`.** waxdb has no push channel; polling with `If-None-Match` is the periodic sync.
- **Moving between keys.** waxdb's SPEC.md describes the client-side migration (read with the old key, write under the new one with `Expected: none`, tombstone the old). Nothing derives a second key yet, so nothing implements it.
