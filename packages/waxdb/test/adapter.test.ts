import {beforeEach, describe, expect, it} from 'vitest';
import {type SyncAdapter} from 'synqable';
import {WaxdbClient} from '@waxdb/client';
import {
	createWaxdbAdapterFactory,
	createWaxdbPayloadCodec,
	createWaxdbSigner,
	deriveWaxdbPayloadKey,
	FLAG_AES_GCM,
	FLAG_GZIP,
	STALE_READ_WINDOW_MS,
	WaxdbSyncAdapter,
	type WaxdbAdapterFactoryConfig,
} from '../src/index.js';
import {
	ACCOUNT,
	ENDPOINT,
	OTHER_ACCOUNT,
	root,
	sample,
	stand,
	type TestData,
	type TestSchema,
} from './helpers.js';

const NAMESPACE = 'adapter.test';
const ROOT = root(1);

let server: ReturnType<typeof stand>;

beforeEach(() => {
	server = stand();
});

/** A device: one adapter, as a store would get it from the factory. */
function device(
	options: Partial<WaxdbAdapterFactoryConfig<TestSchema>> & {privateKey?: `0x${string}`} = {},
): SyncAdapter<TestSchema> {
	const {privateKey = ROOT, ...config} = options;
	const factory = createWaxdbAdapterFactory<TestSchema>({
		endpoint: ENDPOINT,
		namespace: NAMESPACE,
		fetch: server.fetch,
		// the in-process store has no write rate, so a retry need not wait
		retry: {attempts: 2, baseDelayMs: 1},
		...config,
	});
	return factory(privateKey);
}

/** A counter the server accepts: around now, and above the last one. */
let tick = 0;
const nextCounter = () => BigInt(Date.now() + ++tick);

async function pulled(adapter: SyncAdapter<TestSchema>) {
	const result = await adapter.pull(ACCOUNT);
	if (!result.success) throw new Error(`pull failed: ${result.error}`);
	return result;
}

async function pushed(adapter: SyncAdapter<TestSchema>, data: TestData, counter = nextCounter()) {
	const result = await adapter.push(ACCOUNT, data, counter);
	if (!result.success) throw new Error(`push failed: ${result.error}`);
	return {counter, result};
}

async function ownerOf(privateKey: `0x${string}`): Promise<string> {
	const signer = await createWaxdbSigner(privateKey);
	return `ed25519-${Buffer.from(signer.publicKey).toString('hex')}`;
}

describe('pull and push', () => {
	it('pulls nothing from an empty server', async () => {
		const result = await pulled(device());
		expect(result.data).toBeNull();
		expect(result.counter).toBe(0n);
	});

	it('round trips data between two devices of one account', async () => {
		const a = device();
		const b = device();
		const data = sample('dark', {one: 'first'});

		await pulled(a);
		const {counter} = await pushed(a, data);

		const result = await pulled(b);
		expect(result.data).toEqual(data);
		expect(result.counter).toBe(counter);
	});

	it("stores the record under the account's waxdb key, in its namespace", async () => {
		const a = device();
		await pulled(a);
		await pushed(a, sample('dark'));

		expect([...server.storage.records.keys()]).toEqual([`${NAMESPACE}/${await ownerOf(ROOT)}`]);
		expect(await (a as WaxdbSyncAdapter<TestSchema>).owner()).toBe(await ownerOf(ROOT));
	});

	it('stores compressed ciphertext: raw bytes, nothing readable', async () => {
		const a = device();
		await pulled(a);
		await pushed(a, sample('a-very-recognisable-theme'));

		const [stored] = [...server.storage.records.values()];
		expect(stored.payload[0]).toBe(FLAG_GZIP | FLAG_AES_GCM);
		const text = new TextDecoder().decode(stored.payload);
		expect(text).not.toContain('a-very-recognisable-theme');
		expect(text).not.toContain('enc:');
		expect(server.last('PUT').headers.get('content-type')).toBe('application/octet-stream');
	});

	it('writes what it is configured to write, and reads either', async () => {
		const clear = device({encrypted: false, compressed: false});
		const data = sample('light');
		await pulled(clear);
		await pushed(clear, data);

		const [stored] = [...server.storage.records.values()];
		expect(new TextDecoder().decode(stored.payload.subarray(1))).toBe(JSON.stringify(data));

		expect((await pulled(device())).data).toEqual(data);
	});

	it('fails the pull, and writes nothing, when the payload is encrypted and the adapter is not', async () => {
		const encrypted = device();
		await pulled(encrypted);
		await pushed(encrypted, sample('dark'));

		const result = await device({encrypted: false}).pull(ACCOUNT);
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toContain('encrypted');
		expect(server.storage.puts).toBe(1);
	});

	it('gives two accounts two records', async () => {
		const a = device({privateKey: root(1)});
		const b = device({privateKey: root(2)});
		await pulled(a);
		await pushed(a, sample('dark'));

		expect((await b.pull(OTHER_ACCOUNT)).success).toBe(true);
		const result = await b.pull(OTHER_ACCOUNT);
		expect(result.success && result.data).toBeNull();
	});
});

describe('authenticated reads', () => {
	it('signs a token for every read', async () => {
		await pulled(device());
		const read = server.last('GET');
		expect(read.headers.get('waxdb-read-signature')).toMatch(/^0x[0-9a-f]{128}$/);
		expect(read.headers.get('waxdb-read-expires')).toMatch(/^[1-9][0-9]*$/);
	});

	it('lets nobody else read the record', async () => {
		const a = device();
		await pulled(a);
		await pushed(a, sample('dark'));

		// another key, asking for this account's record by name
		const stranger = new WaxdbClient({
			endpoint: ENDPOINT,
			namespace: NAMESPACE,
			signer: await createWaxdbSigner(root(9)),
			owner: await ownerOf(ROOT),
			fetch: server.fetch,
		});
		expect(await stranger.get()).toEqual({found: false});
	});

	it('sends no token to a deployment with public reads when told so', async () => {
		server = stand({publicReads: true});
		const a = device({authenticatedReads: false});
		await pulled(a);
		await pushed(a, sample('dark'));
		expect((await pulled(device({authenticatedReads: false}))).data).toEqual(sample('dark'));
		expect(server.last('GET').headers.get('waxdb-read-signature')).toBeNull();
	});
});

describe('Expected: what a push believes', () => {
	it('is "none" for a first push', async () => {
		const a = device();
		await pulled(a);
		await pushed(a, sample('dark'));
		expect(server.last('PUT').headers.get('waxdb-expected')).toBe('none');
	});

	it('is the counter the pull saw', async () => {
		const a = device();
		await pulled(a);
		const {counter} = await pushed(a, sample('dark'));

		const b = device();
		await pulled(b);
		await pushed(b, sample('light'));
		expect(server.last('PUT').headers.get('waxdb-expected')).toBe(counter.toString());
	});

	it('is the counter of its own last push, without a pull in between', async () => {
		const a = device();
		await pulled(a);
		const {counter} = await pushed(a, sample('dark'));
		await pushed(a, sample('light'));
		expect(server.last('PUT').headers.get('waxdb-expected')).toBe(counter.toString());
	});

	it('is "any" only for a push that no pull preceded', async () => {
		await pushed(device(), sample('dark'));
		expect(server.last('PUT').headers.get('waxdb-expected')).toBe('any');
	});
});

describe('conflicts', () => {
	it("stops two devices' first pushes from replacing each other", async () => {
		const a = device();
		const b = device();
		await pulled(a);
		await pulled(b);

		const first = await pushed(a, sample('from-a'));
		const second = await b.push(ACCOUNT, sample('from-b'), nextCounter());

		expect(second.success).toBe(false);
		if (second.success) return;
		expect(second.error).toContain('precondition_failed');
		// `current` from the 409: what blocked the write
		expect(second.currentCounter).toBe(first.counter);
		expect((await pulled(device())).data).toEqual(sample('from-a'));
	});

	it('turns a push on top of a stale pull into a conflict, then converges', async () => {
		const a = device();
		const b = device();
		await pulled(a);
		await pushed(a, sample('one'));
		await pulled(b);

		// a writes again; b still believes the first write is current
		const newer = await pushed(a, sample('two'));
		const stale = await b.push(ACCOUNT, sample('from-b'), nextCounter());
		expect(stale.success).toBe(false);
		if (stale.success) return;
		expect(stale.currentCounter).toBe(newer.counter);
		expect(server.last('PUT').status).toBe(409);

		// what the store's retry does: pull (and merge), then push
		const again = await pulled(b);
		expect(again.data).toEqual(sample('two'));
		expect(again.counter).toBe(newer.counter);
		await pushed(b, sample('merged'));
		expect(server.last('PUT').headers.get('waxdb-expected')).toBe(newer.counter.toString());
		expect((await pulled(a)).data).toEqual(sample('merged'));
	});

	it('reports a counter that does not increase', async () => {
		const a = device();
		await pulled(a);
		const {counter} = await pushed(a, sample('one'));

		const result = await a.push(ACCOUNT, sample('two'), counter);
		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error).toContain('counter_not_increasing');
		expect(result.currentCounter).toBe(counter);
	});
});

describe('a tombstone', () => {
	it('is no data, with a counter the next push must exceed', async () => {
		const a = device();
		await pulled(a);
		await pushed(a, sample('dark'));

		// synqable never deletes; another client of the same key may
		const other = new WaxdbClient({
			endpoint: ENDPOINT,
			namespace: NAMESPACE,
			signer: await createWaxdbSigner(ROOT),
			fetch: server.fetch,
		});
		const tombstone = nextCounter();
		expect((await other.delete({counter: tombstone.toString()})).ok).toBe(true);

		const b = device();
		const result = await pulled(b);
		expect(result.data).toBeNull();
		expect(result.counter).toBe(tombstone);

		await pushed(b, sample('back'));
		expect(server.last('PUT').headers.get('waxdb-expected')).toBe(tombstone.toString());
		expect((await pulled(device())).data).toEqual(sample('back'));
	});

	it('treats an empty payload as a record with no data', async () => {
		const other = new WaxdbClient({
			endpoint: ENDPOINT,
			namespace: NAMESPACE,
			signer: await createWaxdbSigner(ROOT),
			fetch: server.fetch,
		});
		const counter = nextCounter();
		await other.put(new Uint8Array(0), {counter: counter.toString()});

		const result = await pulled(device());
		expect(result.data).toBeNull();
		expect(result.counter).toBe(counter);
	});
});

describe('polling an unchanged record', () => {
	it('names the counter it last saw, and a 304 transfers no payload', async () => {
		const a = device();
		await pulled(a);
		const {counter} = await pushed(a, sample('dark'));

		const result = await pulled(a);
		expect(result.data).toEqual(sample('dark'));
		expect(result.counter).toBe(counter);

		const read = server.last('GET');
		expect(read.headers.get('if-none-match')).toBe(`"${counter}"`);
		expect(read.status).toBe(304);
	});

	it('does the same for a record it pulled rather than pushed', async () => {
		const a = device();
		await pulled(a);
		await pushed(a, sample('dark'));

		const b = device();
		await pulled(b);
		expect(server.last('GET').status).toBe(200);
		expect((await pulled(b)).data).toEqual(sample('dark'));
		expect(server.last('GET').status).toBe(304);
	});

	it('hands out a fresh copy every time, since the store merges into what it is given', async () => {
		const a = device();
		await pulled(a);
		await pushed(a, sample('dark'));

		const first = await pulled(a);
		const second = await pulled(a);
		expect(first.data).toEqual(second.data);
		expect(first.data).not.toBe(second.data);
	});

	it("gets another device's write in full", async () => {
		const a = device();
		const b = device();
		await pulled(a);
		await pushed(a, sample('one'));
		await pulled(b);
		await pushed(b, sample('two'));

		const result = await pulled(a);
		expect(server.last('GET').status).toBe(200);
		expect(result.data).toEqual(sample('two'));
	});
});

describe('a read that lags a write (an eventually consistent store)', () => {
	/** An adapter with a clock the test moves. */
	async function withClock() {
		let now = 1_000_000;
		const adapter = new WaxdbSyncAdapter<TestSchema>({
			endpoint: ENDPOINT,
			namespace: NAMESPACE,
			fetch: server.fetch,
			signer: () => createWaxdbSigner(ROOT),
			codec: createWaxdbPayloadCodec<TestData>({
				namespace: NAMESPACE,
				encryptionKey: () => deriveWaxdbPayloadKey(ROOT),
			}),
			now: () => now,
		});
		return {adapter, advance: (ms: number) => (now += ms)};
	}

	it('answers from what it wrote when the server still says "nothing"', async () => {
		const {adapter} = await withClock();
		server.storage.freezeReads(); // reads will not see the first write
		await pulled(adapter);
		const {counter} = await pushed(adapter, sample('dark'));

		const result = await pulled(adapter);
		expect(server.last('GET').status).toBe(404);
		expect(result.data).toEqual(sample('dark'));
		expect(result.counter).toBe(counter);

		// so the next push asserts the state the server is really in
		await pushed(adapter, sample('light'));
		expect(server.last('PUT').status).toBe(200);
		expect(server.last('PUT').headers.get('waxdb-expected')).toBe(counter.toString());
	});

	it('answers from what it wrote when the server still serves the record before', async () => {
		const {adapter} = await withClock();
		await pulled(adapter);
		await pushed(adapter, sample('one'));
		server.storage.freezeReads(); // reads stay at 'one'
		await pulled(adapter);
		const {counter} = await pushed(adapter, sample('two'));

		const result = await pulled(adapter);
		expect(server.last('GET').status).toBe(200);
		expect(result.data).toEqual(sample('two'));
		expect(result.counter).toBe(counter);
	});

	it('takes the server at its word once it has caught up', async () => {
		const {adapter} = await withClock();
		const other = device();
		server.storage.freezeReads();
		await pulled(adapter);
		await pushed(adapter, sample('mine'));
		server.storage.catchUp();

		await pulled(other);
		const theirs = await pushed(other, sample('theirs'));

		const result = await pulled(adapter);
		expect(result.data).toEqual(sample('theirs'));
		expect(result.counter).toBe(theirs.counter);
	});

	it('believes the server after the window: a record that is really gone is pushed again', async () => {
		const {adapter, advance} = await withClock();
		await pulled(adapter);
		await pushed(adapter, sample('dark'));

		// an operator clears the store
		server.storage.records.clear();

		// inside the window this is indistinguishable from a late read
		expect((await pulled(adapter)).data).toEqual(sample('dark'));

		advance(STALE_READ_WINDOW_MS + 1);
		const result = await pulled(adapter);
		expect(result.data).toBeNull();
		expect(result.counter).toBe(0n);

		await pushed(adapter, sample('dark'));
		expect(server.last('PUT').headers.get('waxdb-expected')).toBe('none');
		expect(server.storage.records.size).toBe(1);
	});

	it('drops what it kept on a conflict, so it cannot keep asserting a state that is gone', async () => {
		const {adapter} = await withClock();
		await pulled(adapter);
		await pushed(adapter, sample('dark'));
		server.storage.records.clear();

		// the late-read answer leads to a push that expects the old counter
		await pulled(adapter);
		const conflict = await adapter.push(ACCOUNT, sample('light'), nextCounter());
		expect(conflict.success).toBe(false);
		if (conflict.success) return;
		expect(conflict.error).toContain('precondition_failed');
		expect(conflict.currentCounter).toBeUndefined();

		// the retry sees the server as it is, and the write lands
		expect((await pulled(adapter)).data).toBeNull();
		await pushed(adapter, sample('light'));
		expect(server.storage.records.size).toBe(1);
	});
});

describe('a device whose clock is ahead', () => {
	const AHEAD = 10 * 60 * 1000; // waxdb accepts a counter up to 60 seconds ahead

	it('falls back to the stored counter plus one', async () => {
		const a = device();
		await pulled(a);
		const {counter} = await pushed(a, sample('one'));

		const result = await a.push(ACCOUNT, sample('two'), BigInt(Date.now() + AHEAD));
		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.currentCounter).toBe(counter + 1n);

		const [refused, accepted] = server.of('PUT').slice(-2);
		expect(refused.status).toBe(400);
		expect(accepted.status).toBe(200);
		expect((await pulled(device())).data).toEqual(sample('two'));
	});

	it('falls back to zero for a first write', async () => {
		const a = device();
		await pulled(a);
		const result = await a.push(ACCOUNT, sample('one'), BigInt(Date.now() + AHEAD));
		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.currentCounter).toBe(0n);

		// and a device with a correct clock writes after it without trouble
		const b = device();
		await pulled(b);
		await pushed(b, sample('two'));
		expect((await pulled(a)).data).toEqual(sample('two'));
	});
});

describe('a refused write rate', () => {
	it('is retried', async () => {
		const a = device();
		await pulled(a);
		server.storage.refuseWrites = 2;
		await pushed(a, sample('dark'));
		expect(server.of('PUT').map((put) => put.status)).toEqual([429, 429, 200]);
	});

	it('is a failed push once the retries run out, and the next sync succeeds', async () => {
		const a = device({retry: {attempts: 1, baseDelayMs: 1}});
		await pulled(a);
		server.storage.refuseWrites = 2;

		const result = await a.push(ACCOUNT, sample('dark'), nextCounter());
		expect(result.success).toBe(false);
		expect(server.storage.puts).toBe(0);

		await pulled(a);
		await pushed(a, sample('dark'));
		expect((await pulled(device())).data).toEqual(sample('dark'));
	});
});

describe('failures', () => {
	it('reports a network error as a failed pull and a failed push', async () => {
		const a = device({
			fetch: async () => {
				throw new Error('network down');
			},
		});
		const pull = await a.pull(ACCOUNT);
		expect(pull).toEqual({success: false, error: 'network down'});
		const push = await a.push(ACCOUNT, sample('dark'), nextCounter());
		expect(push).toEqual({success: false, error: 'network down'});
	});

	it('gives up on a request that outlives the timeout', async () => {
		const a = device({
			timeoutMs: 20,
			fetch: (_input, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
				}),
		});
		const result = await a.pull(ACCOUNT);
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toMatch(/timeout|timed out|aborted/i);
	});

	it('refuses to serve a second account: an adapter holds one record', async () => {
		const a = device();
		await pulled(a);
		await pushed(a, sample('dark'));

		const pull = await a.pull(OTHER_ACCOUNT);
		expect(pull.success).toBe(false);
		if (!pull.success) expect(pull.error).toContain('one record');

		const push = await a.push(OTHER_ACCOUNT, sample('theirs'), nextCounter());
		expect(push.success).toBe(false);
		expect((await pulled(device())).data).toEqual(sample('dark'));

		// the same account, written differently, is the same account
		expect((await a.pull(ACCOUNT.toUpperCase().replace('0X', '0x') as `0x${string}`)).success).toBe(
			true,
		);
	});
});

describe('createWaxdbAdapterFactory', () => {
	it('requires the root secret, and 32 bytes of it', () => {
		const factory = createWaxdbAdapterFactory<TestSchema>({
			endpoint: ENDPOINT,
			namespace: NAMESPACE,
		});
		expect(() => factory()).toThrow('requires privateKey');
		expect(() => factory('0x1234')).toThrow('32 bytes');
	});

	it('refuses a namespace waxdb would refuse, when it is created', () => {
		for (const namespace of ['My.App', 'app:0xabc', '.hidden', '']) {
			expect(() => createWaxdbAdapterFactory<TestSchema>({endpoint: ENDPOINT, namespace})).toThrow(
				'not a valid waxdb namespace',
			);
		}
	});

	it('returns a new adapter for every account', () => {
		const factory = createWaxdbAdapterFactory<TestSchema>({
			endpoint: ENDPOINT,
			namespace: NAMESPACE,
		});
		const one = factory(root(1));
		expect(one).toBeInstanceOf(WaxdbSyncAdapter);
		expect(factory(root(1))).not.toBe(one);
	});

	it('uses the signer it is given, from the secret of the account it is created for', async () => {
		const seen: string[] = [];
		const a = device({
			signer: (privateKey) => {
				seen.push(privateKey);
				return createWaxdbSigner(root(7));
			},
		});
		await pulled(a);
		await pushed(a, sample('dark'));

		expect(seen).toEqual([ROOT]);
		expect([...server.storage.records.keys()]).toEqual([`${NAMESPACE}/${await ownerOf(root(7))}`]);
	});

	it('asks for the signer again after it failed', async () => {
		let fail = true;
		const a = device({
			signer: (privateKey) => {
				if (fail) throw new Error('key not ready');
				return createWaxdbSigner(privateKey);
			},
		});
		expect(await a.pull(ACCOUNT)).toEqual({success: false, error: 'key not ready'});
		fail = false;
		expect((await a.pull(ACCOUNT)).success).toBe(true);
	});
});
