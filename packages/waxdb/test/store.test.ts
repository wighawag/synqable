/**
 * The adapter where it is used: under `createSyncableStore`, which owns the
 * merge and decides when to pull and push.
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
	createSyncableStore,
	type AsyncStorage,
	type SyncableStore,
	type SyncStatus,
} from 'synqable';
import {createWaxdbAdapterFactory} from '../src/index.js';
import {ACCOUNT, ENDPOINT, root, schema, stand, type TestData, type TestSchema} from './helpers.js';

const NAMESPACE = 'store.test';

function memoryStorage(): AsyncStorage<TestData> {
	const data = new Map<string, TestData>();
	return {
		load: async (key) => data.get(key),
		save: async (key, value) => void data.set(key, value),
		remove: async (key) => void data.delete(key),
		exists: async (key) => data.has(key),
	};
}

let server: ReturnType<typeof stand>;
let stores: SyncableStore<TestSchema>[];

beforeEach(() => {
	server = stand();
	stores = [];
});

afterEach(() => {
	for (const store of stores) store.stop();
});

/** A device of the account: its own local storage, the same root secret. */
async function device(privateKey = root(1)) {
	const store = createSyncableStore({
		schema,
		account: ACCOUNT,
		privateKey,
		storage: {adapterFactory: () => memoryStorage(), key: 'store.test'},
		defaultData: () => ({settings: {theme: 'default'}, items: {}}),
		sync: {
			adapterFactory: createWaxdbAdapterFactory<TestSchema>({
				endpoint: ENDPOINT,
				namespace: NAMESPACE,
				fetch: server.fetch,
				retry: {attempts: 2, baseDelayMs: 1},
			}),
			// no timers of its own: the test says when to sync
			options: {
				debounceMs: 60_000,
				intervalMs: 0,
				syncOnVisible: false,
				syncOnReconnect: false,
				retryBackoffMs: 5,
			},
		},
	});
	stores.push(store);
	await store.load();
	const writer = await store.ready();
	return {store, writer};
}

function dataOf(store: SyncableStore<TestSchema>) {
	const state = store.get();
	if (state.status !== 'ready') throw new Error('the store is not ready');
	return state.data;
}

/**
 * Sync and wait for the outcome. `syncNow()` alone returns at once when a sync
 * is already running (the one a store starts when it loads), and before the
 * retry of a sync that failed.
 */
async function sync(store: SyncableStore<TestSchema>): Promise<void> {
	await store.syncNow();
	await vi.waitFor(() => {
		let status: SyncStatus | undefined;
		store.syncStatus$.subscribe((current) => (status = current))();
		expect(status?.isSyncing).toBe(false);
		expect(status?.hasPendingSync).toBe(false);
		expect(status?.syncError).toBeNull();
	});
}

const itemNames = (store: SyncableStore<TestSchema>) =>
	Object.fromEntries(Object.entries(dataOf(store).items).map(([id, item]) => [id, item.name]));

const FAR = Date.now() + 365 * 24 * 60 * 60 * 1000;

describe('two devices of one account', () => {
	it('carry a write from one to the other', async () => {
		const a = await device();
		a.writer.set('settings', {theme: 'dark'});
		await sync(a.store);
		expect(server.storage.records.size).toBe(1);

		// a fresh device has nothing but the root secret, and syncs once loaded
		const b = await device();
		await vi.waitFor(() => expect(dataOf(b.store).settings.theme).toBe('dark'));
	});

	it('converge when both write at once: one push conflicts, is merged and pushed again', async () => {
		const a = await device();
		const b = await device();
		a.writer.set('settings', {theme: 'dark'});
		await sync(a.store);
		await sync(b.store);

		a.writer.addItem('items', 'from-a', {name: 'written on a'}, {deleteAt: FAR});
		b.writer.addItem('items', 'from-b', {name: 'written on b'}, {deleteAt: FAR});

		// both pull the same record, then both push on top of it
		await Promise.all([sync(a.store), sync(b.store)]);

		const both = {'from-a': 'written on a', 'from-b': 'written on b'};
		// whichever pushed first has yet to see the other's write
		await sync(a.store);
		await sync(b.store);
		expect(itemNames(a.store)).toEqual(both);
		expect(itemNames(b.store)).toEqual(both);

		// the second push was refused rather than replacing the first
		expect(server.of('PUT').map((put) => put.status)).toContain(409);

		// and what is on the server is the merge
		const c = await device();
		await vi.waitFor(() => expect(itemNames(c.store)).toEqual(both));
		expect(dataOf(c.store).settings.theme).toBe('dark');
	});

	it('leave the server alone when there is nothing new: a 304 and no write', async () => {
		const a = await device();
		a.writer.set('settings', {theme: 'dark'});
		await sync(a.store);
		const writes = server.storage.puts;

		await sync(a.store);
		await sync(a.store);

		expect(server.storage.puts).toBe(writes);
		expect(server.last('GET').status).toBe(304);
	});
});

describe('two accounts', () => {
	it('do not see each other', async () => {
		const a = await device(root(1));
		a.writer.set('settings', {theme: 'dark'});
		await sync(a.store);

		const other = await device(root(2));
		await sync(other.store);
		expect(dataOf(other.store).settings.theme).toBe('default');

		other.writer.set('settings', {theme: 'light'});
		await sync(other.store);
		expect(server.storage.records.size).toBe(2);

		await sync(a.store);
		expect(dataOf(a.store).settings.theme).toBe('dark');
	});
});
