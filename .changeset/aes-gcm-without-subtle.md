---
'synqable': minor
---

`createAesGcmProvider` works without `crypto.subtle` (a plain `http://` page that is not localhost, such as a LAN dev stack): HKDF and AES-GCM then come from `@noble/hashes` and `@noble/ciphers`, with the same bytes as WebCrypto. It takes an optional `{info}`, the HKDF label of the AES key (`aes-gcm-key` when omitted, as before), so an app derives its local storage key under a label of its own. Records of several hundred kilobytes no longer overflow the stack when encoded.
