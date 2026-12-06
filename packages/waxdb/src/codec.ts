// What an account's data looks like as a waxdb payload.
//
//   data -> serializer (a JSON string) -> UTF-8 -> gzip -> AES-256-GCM -> payload
//
//   payload = flags (1 byte) || body
//   flags   = bit 0: the plaintext is gzip. bit 1: the body is AES-256-GCM
//   body    = encrypted: iv (12 bytes) || ciphertext || tag (16 bytes)
//             otherwise: the plaintext
//
// waxdb's payload is bytes, so nothing here is base64 and nothing is a string
// after the first step. Compression comes BEFORE encryption, never after:
// ciphertext does not compress, and with one encrypted payload there is no
// delta, so every change uploads everything (waxdb DECISIONS.md #13).
//
// A reader follows the flags, not its own configuration, so a device that turns
// compression or encryption on still reads what an older setting wrote.
import {EncryptedDataError, createJsonSerializer, type Serializer} from 'synqable';
import {aesGcmDecrypt, aesGcmEncrypt, randomBytes} from './crypto.js';

export const FLAG_GZIP = 0b01;
export const FLAG_AES_GCM = 0b10;
const KNOWN_FLAGS = FLAG_GZIP | FLAG_AES_GCM;

const IV_LENGTH = 12;

/** Data to a waxdb payload and back. */
export type WaxdbPayloadCodec<T> = {
	encode(data: T): Promise<Uint8Array>;
	/** Throws on a payload it cannot read: it never returns a guess. */
	decode(payload: Uint8Array): Promise<T>;
};

export type WaxdbPayloadCodecConfig<T> = {
	/**
	 * The record's namespace. It is authenticated with the ciphertext, so the
	 * record of one namespace does not open as the record of another.
	 */
	namespace: string;
	/** Data to a string and back. Defaults to JSON. */
	serializer?: Serializer<T>;
	/** Whether to gzip what is written. Default: true. */
	compressed?: boolean;
	/**
	 * The AES-256 key, or how to get it (called once, on first use). Without one,
	 * payloads are written in the clear and an encrypted payload is refused
	 * with an `EncryptedDataError`.
	 */
	encryptionKey?: Uint8Array | (() => Uint8Array | Promise<Uint8Array>);
};

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});

async function throughStream(
	bytes: Uint8Array,
	transform: ReadableWritablePair<Uint8Array, Uint8Array>,
): Promise<Uint8Array> {
	const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(transform);
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

function compressionStreams(): {
	CompressionStream: typeof CompressionStream;
	DecompressionStream: typeof DecompressionStream;
} {
	const streams = globalThis as {
		CompressionStream?: typeof CompressionStream;
		DecompressionStream?: typeof DecompressionStream;
	};
	if (!streams.CompressionStream || !streams.DecompressionStream) {
		throw new Error(
			'this runtime has no CompressionStream, which a compressed waxdb payload needs. ' +
				'Create the adapter with `compressed: false` to write without it.',
		);
	}
	return {
		CompressionStream: streams.CompressionStream,
		DecompressionStream: streams.DecompressionStream,
	};
}

function gzip(bytes: Uint8Array): Promise<Uint8Array> {
	const {CompressionStream} = compressionStreams();
	return throughStream(
		bytes,
		new CompressionStream('gzip') as ReadableWritablePair<Uint8Array, Uint8Array>,
	);
}

function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
	const {DecompressionStream} = compressionStreams();
	return throughStream(
		bytes,
		new DecompressionStream('gzip') as ReadableWritablePair<Uint8Array, Uint8Array>,
	);
}

/** What AES-GCM authenticates beside the ciphertext: the flags byte, then the namespace. */
function associatedData(flags: number, namespace: string): Uint8Array {
	const name = encoder.encode(namespace);
	const data = new Uint8Array(1 + name.length);
	data[0] = flags;
	data.set(name, 1);
	return data;
}

export function createWaxdbPayloadCodec<T>(
	config: WaxdbPayloadCodecConfig<T>,
): WaxdbPayloadCodec<T> {
	const serializer = config.serializer ?? createJsonSerializer<T>();
	const compressed = config.compressed ?? true;
	const {namespace, encryptionKey} = config;

	let key: Promise<Uint8Array> | undefined;
	function getKey(): Promise<Uint8Array> | undefined {
		if (encryptionKey === undefined) return undefined;
		if (!key) {
			const pending = Promise.resolve().then(() =>
				typeof encryptionKey === 'function' ? encryptionKey() : encryptionKey,
			);
			// a failure is not kept: the next use asks again
			pending.catch(() => {
				if (key === pending) key = undefined;
			});
			key = pending;
		}
		return key;
	}

	return {
		async encode(data) {
			const aesKey = await getKey();
			const flags = (compressed ? FLAG_GZIP : 0) | (aesKey ? FLAG_AES_GCM : 0);

			let body: Uint8Array = encoder.encode(await serializer.serialize(data));
			if (compressed) {
				body = await gzip(body);
			}
			if (aesKey) {
				const iv = randomBytes(IV_LENGTH);
				const sealed = await aesGcmEncrypt(aesKey, iv, body, associatedData(flags, namespace));
				body = new Uint8Array(IV_LENGTH + sealed.length);
				body.set(iv);
				body.set(sealed, IV_LENGTH);
			}

			const payload = new Uint8Array(1 + body.length);
			payload[0] = flags;
			payload.set(body, 1);
			return payload;
		},

		async decode(payload) {
			if (payload.length === 0) {
				throw new Error('an empty waxdb payload has no format byte');
			}
			const flags = payload[0];
			if ((flags & ~KNOWN_FLAGS) !== 0) {
				throw new Error(
					`unknown waxdb payload format (flags 0x${flags.toString(16).padStart(2, '0')}): ` +
						'not written by this adapter, or by a newer version of it',
				);
			}

			let body = payload.subarray(1);
			if (flags & FLAG_AES_GCM) {
				const aesKey = await getKey();
				if (!aesKey) {
					throw new EncryptedDataError();
				}
				if (body.length < IV_LENGTH) {
					throw new Error('an encrypted waxdb payload starts with its 12-byte IV');
				}
				body = await aesGcmDecrypt(
					aesKey,
					body.subarray(0, IV_LENGTH),
					body.subarray(IV_LENGTH),
					associatedData(flags, namespace),
				);
			}
			if (flags & FLAG_GZIP) {
				body = await gunzip(body);
			}

			const data = await serializer.deserialize(decoder.decode(body));
			if (data === undefined) {
				throw new Error('the serializer could not read the waxdb payload');
			}
			return data;
		},
	};
}
