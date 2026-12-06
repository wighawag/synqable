/**
 * A real waxdb server, in this process.
 *
 * `@waxdb/server` is a devDependency, used only here: nothing in the published
 * package imports it. The adapter builds every request with `@waxdb/client` and
 * the server verifies with its own code, so a round trip passing here is two
 * implementations agreeing, with no port opened and nothing to stop.
 */
import {
	createServer,
	StorageRateLimitError,
	type Env,
	type Meta,
	type Storage,
} from '@waxdb/server';
import {defineSchema, map, value, type InternalStorage} from 'synqable';

export const schema = defineSchema({
	settings: value<{theme: string}>(),
	items: map<{name: string}>(),
});
export type TestSchema = typeof schema;
export type TestData = InternalStorage<TestSchema>;

/** Internal storage as the store would hold it, with one setting and a few items. */
export function sample(theme: string, items: Record<string, string> = {}, at = 1000): TestData {
	const ids = Object.keys(items);
	return {
		$version: 1,
		data: {
			settings: {theme},
			items: Object.fromEntries(ids.map((id) => [id, {name: items[id], deleteAt: at + 1e12}])),
		},
		$timestamps: {settings: at},
		$itemTimestamps: {items: Object.fromEntries(ids.map((id) => [id, at]))},
		$tombstones: {items: {}},
	} as unknown as TestData;
}

type Stored = {payload: Uint8Array; meta: Meta};

/**
 * The server's store, as a `Map`, with the two things Cloudflare KV does that
 * a `Map` does not: reads that lag writes, and a refused write rate.
 */
export class MemoryStorage implements Storage {
	readonly records = new Map<string, Stored>();
	/** When set, read requests (not a write's own check) answer from this older view */
	laggingReads: Map<string, Stored> | undefined;
	/** Whether the request being served is a read. Set by `stand`, one request at a time */
	servingRead = false;
	/** How many of the next writes to refuse as rate limited */
	refuseWrites = 0;
	puts = 0;

	/** From now on, reads see the store as it is at this moment. */
	freezeReads(): void {
		this.laggingReads = new Map(this.records);
	}

	catchUp(): void {
		this.laggingReads = undefined;
	}

	private view(): Map<string, Stored> {
		return (this.servingRead ? this.laggingReads : undefined) ?? this.records;
	}

	async head(key: string) {
		return this.view().get(key)?.meta ?? null;
	}

	async get(key: string) {
		const found = this.view().get(key);
		if (!found) return null;
		const payload = found.payload;
		return {
			...found.meta,
			payload: new ReadableStream({
				start(c) {
					c.enqueue(payload);
					c.close();
				},
			}),
		};
	}

	async put(key: string, payload: Uint8Array, meta: Meta) {
		if (this.refuseWrites > 0) {
			this.refuseWrites--;
			throw new StorageRateLimitError();
		}
		this.puts++;
		this.records.set(key, {payload: payload.slice(), meta: {...meta}});
	}

	async delete(key: string) {
		this.records.delete(key);
	}
}

export type Exchange = {
	method: string;
	headers: Headers;
	status: number;
};

export function stand(options: {publicReads?: boolean} = {}) {
	const storage = new MemoryStorage();
	const env: Env = options.publicReads ? {PUBLIC_READS: 'true'} : {};
	const app = createServer<Env>({getStorage: () => storage, getEnv: () => env});
	const exchanges: Exchange[] = [];

	const fetchImpl: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input as never, init as never);
		storage.servingRead = request.method === 'GET' || request.method === 'HEAD';
		const response = await app.fetch(request);
		exchanges.push({method: request.method, headers: request.headers, status: response.status});
		return response;
	};

	return {
		storage,
		fetch: fetchImpl,
		exchanges,
		/** The requests of one verb, oldest first */
		of(method: string): Exchange[] {
			return exchanges.filter((exchange) => exchange.method === method);
		},
		last(method: string): Exchange {
			const found = exchanges.filter((exchange) => exchange.method === method).at(-1);
			if (!found) throw new Error(`no ${method} request was made`);
			return found;
		},
	};
}

export const ENDPOINT = 'http://waxdb.test';
export const ACCOUNT = '0x1234567890123456789012345678901234567890' as const;
export const OTHER_ACCOUNT = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' as const;

/** A root secret: 32 bytes, each one `byte` */
export function root(byte: number): `0x${string}` {
	return `0x${byte.toString(16).padStart(2, '0').repeat(32)}`;
}

export function hex(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString('hex');
}

export function unhex(value: string): Uint8Array {
	return new Uint8Array(Buffer.from(value.replace(/^0x/, ''), 'hex'));
}
