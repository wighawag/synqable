import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {
	createSyncableStore,
	defineSchema,
	value,
	type AsyncStorage,
	type InternalStorage,
	type SyncAdapter,
	type SyncOptions,
} from '../src/index.js';

/** When the browser is made to ask before the page is left, and what is sent as it goes. */

const schema = defineSchema({a: value<number>(), b: value<number>()});
type TestSchema = typeof schema;
type Stored = InternalStorage<TestSchema>;
const A = '0x1111111111111111111111111111111111111111' as const;

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** A window and a document that only carry events. */
class Page extends EventTarget {
	visibilityState = 'visible';
}
let page: Page;
const saved: Record<string, PropertyDescriptor | undefined> = {};

beforeEach(() => {
	page = new Page();
	for (const name of ['window', 'document']) {
		saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
		Object.defineProperty(globalThis, name, {value: page, configurable: true, writable: true});
	}
});
afterEach(() => {
	for (const name of ['window', 'document']) {
		const before = saved[name];
		if (before) Object.defineProperty(globalThis, name, before);
		else delete (globalThis as Record<string, unknown>)[name];
	}
});

function asks(): boolean {
	const event = new Event('beforeunload', {cancelable: true});
	page.dispatchEvent(event);
	return event.defaultPrevented;
}

function hide(): void {
	page.visibilityState = 'hidden';
	page.dispatchEvent(new Event('visibilitychange'));
}

/** A call that is held when `hold` is on, until `release`. */
function gate() {
	const waiting: (() => void)[] = [];
	return {
		hold: false,
		calls: 0,
		async pass() {
			this.calls++;
			if (this.hold) await new Promise<void>((resolve) => waiting.push(resolve));
		},
		release() {
			this.hold = false;
			waiting.splice(0).forEach((resolve) => resolve());
		},
	};
}

async function setup(options: SyncOptions = {}, storageDebounceMs = 1) {
	const saves = gate();
	const pushes = gate();
	const server: {data: Stored | null; counter: bigint} = {data: null, counter: 0n};
	const storage: AsyncStorage<Stored> = {
		load: async () => undefined,
		save: () => saves.pass(),
		remove: async () => {},
		exists: async () => false,
	};
	const adapter: SyncAdapter<TestSchema> = {
		pull: async () => ({
			success: true,
			data: structuredClone(server.data),
			counter: server.counter,
		}),
		async push(_account, data, counter) {
			const copy = structuredClone(data);
			await pushes.pass();
			server.data = copy;
			server.counter = counter;
			return {success: true};
		},
	};
	const store = createSyncableStore({
		schema,
		account: A,
		storage: {adapterFactory: () => storage, key: 'k', options: {debounceMs: storageDebounceMs}},
		defaultData: () => ({a: 0, b: 0}),
		sync: {adapterFactory: () => adapter, options: {debounceMs: 60_000, intervalMs: 0, ...options}},
	});
	await store.load();
	await tick(5);
	let pending = false;
	store.syncStatus$.subscribe((status) => (pending = status.hasPendingSync));
	return {store, saves, pushes, server, pending: () => pending};
}

describe('leaving the page', () => {
	it('asks while a change is not sent, unless told not to', async () => {
		const asking = await setup();
		expect(asks()).toBe(false);
		(await asking.store.ready()).set('a', 1);
		await tick(5);
		expect(asks()).toBe(true);
		await asking.store.syncNow();
		expect(asks()).toBe(false);
		asking.store.stop();

		const quiet = await setup({askBeforeLeaving: false});
		(await quiet.store.ready()).set('a', 1);
		await tick(5);
		expect(quiet.pending()).toBe(true);
		expect(asks()).toBe(false);
		quiet.store.stop();
	});

	it('always asks while a change is not on storage, debounce included', async () => {
		const {store, saves} = await setup({askBeforeLeaving: false}, 60_000);
		saves.hold = true;
		(await store.ready()).set('a', 1);
		const before = saves.calls;
		expect(asks()).toBe(true);
		expect(saves.calls, 'and the save starts at once').toBe(before + 1);
		expect(asks()).toBe(true);
		saves.release();
		await tick(5);
		expect(asks()).toBe(false);
		store.stop();
	});

	it("never asks for another device's changes, while they are saved", async () => {
		const other = await setup();
		(await other.store.ready()).set('b', 7);
		await other.store.syncNow();
		other.store.stop();

		const {store, saves, server} = await setup();
		Object.assign(server, other.server);
		saves.hold = true;
		const before = saves.calls;
		await store.syncNow();
		expect((await store.ready()).read().b).toBe(7);
		expect(saves.calls, 'they are being saved').toBe(before + 1);
		expect(asks()).toBe(false);
		saves.release();
		store.stop();
	});

	it('keeps a change made during a push pending until it is sent itself', async () => {
		const {store, pushes, server, pending} = await setup();
		const writer = await store.ready();
		writer.set('a', 1);
		pushes.hold = true;
		const first = store.syncNow();
		await tick(5);
		writer.set('b', 2);
		pushes.release();
		await first;
		expect(server.data?.data.b).toBe(0);
		expect(pending()).toBe(true);
		await store.syncNow();
		expect(server.data?.data.b).toBe(2);
		expect(pending()).toBe(false);
		store.stop();
	});

	it('saves and sends what waits when the tab is hidden, and nothing otherwise', async () => {
		const {store, saves, pushes, server} = await setup({}, 60_000);
		const idle = pushes.calls;
		hide();
		await tick(5);
		expect(pushes.calls).toBe(idle);
		(await store.ready()).set('a', 3);
		const before = saves.calls;
		hide();
		await tick(5);
		expect(saves.calls).toBeGreaterThan(before);
		expect(server.data?.data.a).toBe(3);
		store.stop();

		const off = await setup({syncOnHidden: false});
		(await off.store.ready()).set('a', 3);
		const sent = off.pushes.calls;
		hide();
		await tick(5);
		expect(off.pushes.calls).toBe(sent);
		off.store.stop();
	});
});
