# @synqable/waxdb

## 0.1.0

### Minor Changes

- 971e8a8: New package: a sync adapter for [waxdb](https://github.com/wighawag/waxdb), the successor of secp256k1-db. `createWaxdbAdapterFactory({endpoint, namespace})` returns a `SyncAdapterFactory` for `createSyncableStore`. `synqable` itself is unchanged, and its secp256k1-db adapter stays for the apps on that service.
  - **Keys.** The `privateKey` synqable hands the factory is used as a root secret only: an Ed25519 signing key (the record's owner) and an AES-256 payload key are each derived from it with HKDF-SHA256 under their own label (`waxdb-ed25519-signing-key`, `waxdb-aes-gcm-payload-key`). Pass a secret derived from the account's origin entropy for its data, not a key that does something else. A `signer` option replaces the derived signing key.
  - **Payload.** JSON, gzipped, then encrypted (AES-256-GCM), as raw bytes with a one-byte format header: no base64. Both steps are on by default and a reader follows the header, not its configuration.
  - **Sync.** Every push states what the pull before it saw (`Expected: none` or the counter), so a first push cannot replace another device's and a push on top of a stale pull is a conflict the store's retry merges. An unchanged record answers `304`, a read that lags a write is answered from what the adapter last saw, a device whose clock is ahead still writes, and `rate_limited` is retried.
  - **Without WebCrypto** (plain `http://`, older browsers) it falls back to `@noble` and produces the same bytes.

  waxdb takes one write per second per record: set the sync `debounceMs` comfortably above 1000.
