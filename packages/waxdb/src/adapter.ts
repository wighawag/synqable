// synqable's sync model on waxdb's protocol.
//
// A synqable sync is: pull, merge, then push when the merge says the server is
// behind. The store owns the merge and picks the counter; this adapter owns
// what waxdb adds to that: who the record belongs to (an Ed25519 key, not the
// account's address), what the write believed (`Expected`), and what to make
// of a store that is eventually consistent and takes one write per second.
import {WaxdbClient, WaxdbError, toHex, type Expected} from '@waxdb/client';
import {sha256} from 'delegated-identity/ed25519';
import type {InternalStorage, PullResponse, PushResponse, Schema, SyncAdapter} from 'synqable';
import type {WaxdbPayloadCodec} from './codec.js';
import type {WaxdbSigner} from './keys.js';

/**
 * How long a read may lag a write. Cloudflare KV, which waxdb's public
 * deployment stores in, documents up to 60 seconds for a write to be visible
 * everywhere.
 */
export const STALE_READ_WINDOW_MS = 60_000;

const DEFAULT_TIMEOUT_MS = 30_000;

export type WaxdbSyncAdapterConfig<S extends Schema> = {
	/** Base URL of the waxdb deployment, e.g. `https://waxdb.example.workers.dev` */
	endpoint: string;
	/** waxdb namespace: 1 to 255 characters of `[a-z0-9._-]`, not starting with `.` */
	namespace: string;
	/**
	 * The Ed25519 key the record belongs to, or how to get it (called on first
	 * use, and again after a failure). Its public key is the record's owner: an
	 * adapter reads and writes ONE record, whatever account it is called with.
	 */
	signer: WaxdbSigner | (() => WaxdbSigner | Promise<WaxdbSigner>);
	/** Data to payload bytes and back */
	codec: WaxdbPayloadCodec<InternalStorage<S>>;
	/** Sign a token per read. Default: true. False only against a `PUBLIC_READS` deployment */
	authenticatedReads?: boolean;
	/** Custom fetch implementation */
	fetch?: typeof globalThis.fetch;
	/** Request timeout in milliseconds. Default: 30000 */
	timeoutMs?: number;
	/** Retries of a `rate_limited` write, as `@waxdb/client` takes them */
	retry?: {attempts?: number; baseDelayMs?: number};
	/** The clock that ages what the adapter last saw. Default: `Date.now` */
	now?: () => number;
};

/** What the server was last known to hold: nothing, or a record (or tombstone) at a counter. */
type Known = {found: false} | {found: true; counter: string};

/** The last payload this adapter read or wrote, and when. */
type Kept = {counter: string; payload: Uint8Array; at: number};

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class WaxdbSyncAdapter<S extends Schema> implements SyncAdapter<S> {
	private readonly config: WaxdbSyncAdapterConfig<S>;
	private readonly codec: WaxdbPayloadCodec<InternalStorage<S>>;
	private readonly now: () => number;

	private clientPromise: Promise<WaxdbClient> | undefined;
	private account: string | undefined;
	private known: Known | undefined;
	private kept: Kept | undefined;

	constructor(config: WaxdbSyncAdapterConfig<S>) {
		this.config = config;
		this.codec = config.codec;
		this.now = config.now ?? Date.now;
	}

	/** The record's owner: `ed25519-` followed by the signer's public key in lowercase hex. */
	async owner(): Promise<string> {
		return (await this.client()).owner();
	}

	private client(): Promise<WaxdbClient> {
		if (!this.clientPromise) {
			const pending = this.createClient();
			// a failure is not kept: the next sync tries again
			pending.catch(() => {
				if (this.clientPromise === pending) this.clientPromise = undefined;
			});
			this.clientPromise = pending;
		}
		return this.clientPromise;
	}

	private async createClient(): Promise<WaxdbClient> {
		const {signer, endpoint, namespace, authenticatedReads, retry} = this.config;
		const doFetch = this.config.fetch ?? globalThis.fetch.bind(globalThis);
		const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

		return new WaxdbClient({
			endpoint,
			namespace,
			signer: typeof signer === 'function' ? await signer() : signer,
			authenticatedReads,
			retry,
			// one deadline for the request and its body
			fetch: (input, init) => doFetch(input, {...init, signal: AbortSignal.timeout(timeoutMs)}),
			// `delegated-identity`'s, which also works without `crypto.subtle` (plain http)
			sha256: async (payload) => toHex(await sha256(payload)),
		});
	}

	/**
	 * The record is addressed by the signer's key, never by the account, so an
	 * adapter that served two accounts would hand each the other's data.
	 */
	private bind(account: `0x${string}`): void {
		const normalized = account.toLowerCase();
		if (this.account === undefined) {
			this.account = normalized;
		} else if (this.account !== normalized) {
			throw new Error(
				`this waxdb adapter belongs to account ${this.account} and was called for ${normalized}: ` +
					'an adapter holds one record, so every account needs its own',
			);
		}
	}

	async pull(account: `0x${string}`): Promise<PullResponse<S>> {
		try {
			this.bind(account);
			const client = await this.client();

			const kept = this.kept;
			// with the counter last seen, an unchanged record answers 304 and no payload
			const read = await client.get(kept ? {ifNoneMatch: kept.counter} : undefined);

			let record: {counter: string; payload: Uint8Array};
			if (read.found && read.notModified) {
				if (!kept) {
					throw new Error('waxdb answered "not modified" to a read that named no counter');
				}
				kept.at = this.now();
				record = kept;
			} else if (kept && this.isStale(read, kept)) {
				// The store is eventually consistent: a read shortly after a write can
				// still answer with what was there before, or with nothing. Counters
				// only go up, so a read behind what this adapter saw is a late read,
				// not news, and merging it would have the next push assert a state
				// the server has already left.
				record = kept;
			} else if (!read.found) {
				this.known = {found: false};
				this.kept = undefined;
				return {success: true, data: null, counter: 0n};
			} else if (read.deleted) {
				// A tombstone is a record: it has a counter the next write must exceed.
				this.known = {found: true, counter: read.counter};
				this.kept = undefined;
				return {success: true, data: null, counter: BigInt(read.counter)};
			} else {
				record = {counter: read.counter, payload: read.payload};
			}

			this.known = {found: true, counter: record.counter};
			if (record.payload.length === 0) {
				// stored by something else: a record, with nothing in it
				this.kept = undefined;
				return {success: true, data: null, counter: BigInt(record.counter)};
			}

			const data = await this.codec.decode(record.payload);
			if (record !== kept) {
				this.kept = {counter: record.counter, payload: record.payload, at: this.now()};
			}
			return {success: true, data, counter: BigInt(record.counter)};
		} catch (error) {
			return {success: false, error: messageOf(error)};
		}
	}

	private isStale(read: {found: false} | {found: true; counter: string}, kept: Kept): boolean {
		if (this.now() - kept.at > STALE_READ_WINDOW_MS) {
			// Past the window the server is believed: a record that is really gone
			// (an operator cleared it) is pushed again, as the source of truth should.
			return false;
		}
		return !read.found || BigInt(read.counter) < BigInt(kept.counter);
	}

	async push(
		account: `0x${string}`,
		data: InternalStorage<S>,
		counter: bigint,
	): Promise<PushResponse> {
		try {
			this.bind(account);
			const client = await this.client();
			const payload = await this.codec.encode(data);

			// What the preceding pull saw is what this write believes. `none` stops
			// two devices' first pushes from replacing each other; a counter turns a
			// push on top of a stale pull into a conflict instead of an overwrite.
			const known = this.known;
			const expected: Expected = known === undefined ? 'any' : known.found ? known.counter : 'none';

			let result;
			try {
				result = await client.put(payload, {counter: counter.toString(), expected});
			} catch (error) {
				if (!(error instanceof WaxdbError) || error.code !== 'counter_in_future') {
					throw error;
				}
				// This device's clock is more than a minute ahead of the server's, and
				// the store took its counter from it. The stored counter plus one (or
				// zero for a first write) is acceptable whatever the clocks say, so
				// the device still syncs instead of failing until its clock is fixed.
				const fallback = known?.found ? BigInt(known.counter) + 1n : 0n;
				result = await client.put(payload, {counter: fallback.toString(), expected});
			}

			if (result.ok) {
				this.known = {found: true, counter: result.counter};
				this.kept = {counter: result.counter, payload, at: this.now()};
				return {success: true, currentCounter: BigInt(result.counter)};
			}

			// A conflict: another device wrote first, or the pull this push follows
			// was a late read. Not a failure of the protocol, but the store has to
			// pull and merge before it can write, which is what its retry does.
			const current = result.current;
			this.known = current.found ? {found: true, counter: current.counter} : {found: false};
			this.kept = undefined;
			return {
				success: false,
				currentCounter: current.found ? BigInt(current.counter) : undefined,
				error: `waxdb rejected the push (${result.error.code}): ${result.error.message}`,
			};
		} catch (error) {
			return {success: false, error: messageOf(error)};
		}
	}

	// No `subscribe`: waxdb has no push channel. The store's periodic sync is the
	// poll, and an unchanged record costs it a 304.
}
