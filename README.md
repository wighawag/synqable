<div align="center">
<a href="https://github.com/wighawag/synqable"><img alt="synqable - Local-first stores that converge on your terms." src="https://raw.githubusercontent.com/wighawag/synqable/main/media/preview.png" width="640" /></a>
</div>

# synqable

A TypeScript library for building **syncable local-first stores** with multi-account support, offline-first operations, and CRDT-style conflict resolution.

## Features

- 🔄 **Local-first**: Data is stored locally and syncs to server when available
- 🔀 **CRDT Merge**: Last-Writer-Wins (LWW) conflict resolution with deterministic tiebreaker
- 🎚️ **Merge granularity you choose**: per value, per property, or per collection item
- 👥 **Multi-account**: Seamless account switching with lazy lifecycle management
- 📦 **Type-safe Schema**: Define your data shape with full TypeScript inference
- ⚡ **Svelte Compatible**: Follows the Svelte store contract out of the box
- 🔌 **Pluggable Storage**: Built-in localStorage adapter, easily extend for IndexedDB, etc.
- 🌐 **Pluggable Sync**: Bring your own server sync adapter

## Installation

```bash
npm install synqable
# or
pnpm add synqable
```

## Quick Start

### 1. Define Your Schema

```typescript
import { defineSchema, value, record, map } from 'synqable';

const schema = defineSchema({
  // Value fields: merged as a single unit, never deleted
  activeWorkspaceId: value<string>(),

  // Record fields: fixed set of properties, each merged independently
  settings: record<{
    theme: 'light' | 'dark';
    notifications: boolean;
  }>(),

  // Map fields: key-value collections with per-item timestamps and TTL
  tasks: map<{
    title: string;
    completed: boolean;
  }>(),
});
```

The choice between them is about **merge granularity**, which decides whether a
concurrent edit survives. See [Schema Design](#schema-design) before picking one.

### 2. Create a Store

```typescript
import { createSyncableStore, createLocalStorageAdapter } from 'synqable';

const store = createSyncableStore({
  schema,
  account: '0x1234...', // Ethereum-style address
  storage: {
    adapterFactory: () => createLocalStorageAdapter(),
    key: 'my-app-data',
  },
  defaultData: () => ({
    activeWorkspaceId: 'default',
    settings: { theme: 'light', notifications: true },
    tasks: {},
  }),
});

// Initialize the store
await store.load();
```

### 3. Use the Store

```typescript
// Get current state synchronously
const state = store.get();
if (state.status === 'ready') {
  console.log('Settings:', state.data.settings);
  console.log('Tasks:', state.data.tasks);
}

// Writes go through the write handle, which only a loaded store hands out
// (see Writing below). `ready()` waits for the load; `writer()` does not.
const writer = await store.ready();

// Set a value field
writer.set('activeWorkspaceId', 'workspace-2');

// Set a record field (full replacement - stamps every property)
writer.set('settings', { theme: 'dark', notifications: false });

// Update a record field with partial updates (stamps only `theme`, so a
// concurrent edit to `notifications` on another device still survives)
writer.update('settings', { theme: 'light' });

// Add a map item (with required deleteAt timestamp)
writer.addItem('tasks', 'task-1', { title: 'Buy milk', completed: false }, {
  deleteAt: Date.now() + 7 * 24 * 60 * 60 * 1000, // 7 days
});

// Set a map item (full replacement, preserves deleteAt)
writer.setItem('tasks', 'task-1', { title: 'Buy milk', completed: true });

// Update a map item with partial updates (deep merge, preserves deleteAt)
writer.updateItem('tasks', 'task-1', { completed: true });

// Remove a map item
writer.removeItem('tasks', 'task-1');

// Subscribe to lifecycle state changes
const unsubscribe = store.state$.subscribe((state) => {
  console.log('Status:', state.status); // 'idle' | 'loading' | 'ready' | 'error'
  console.log('Account:', state.account);
  console.log('Is loading:', state.isLoading);
  console.log('Load error:', state.loadError); // an Error only when status is 'error'
});
```

## Writing

Loading is asynchronous for every adapter (encryption is asynchronous: `crypto.subtle` has no synchronous form), per account, and repeats on every account switch. So "not loaded yet" is an ordinary state, and the types make you handle it: the mutators (`set`, `update`, `patch`, `addItem`, `setItem`, `updateItem`, `patchItem`, `removeItem`) are not on the store, they are on a write handle, `StoreWriter<S>`, that only a loaded store gives out. Writing before the load does not compile.

Two ways to get it:

```typescript
import { StoreUnavailableError } from 'synqable';

// Synchronous: the handle if loaded now, undefined otherwise.
// For a writer that has its own fallback.
const writer = store.writer();
if (writer) {
  writer.addItem('tasks', id, task, { deleteAt });
} else {
  keepInMyOwnLedger(task);
}

// Asynchronous: waits for the load, for a writer that must not proceed without it.
try {
  const writer = await store.ready();
  writer.set('activeWorkspaceId', id, { immediate: true });
} catch (error) {
  if (error instanceof StoreUnavailableError) {
    // error.reason: 'load-failed' (error.cause is the load error), 'stopped',
    // and on a multi-account store 'account-switched' or 'no-account'
  }
}
```

`ready()` does not start the load (call `load()`, or let the multi-account store do it). It rejects rather than hangs: on a load error, and when the store is stopped before it loads.

The handle is the same object for the store's lifetime, so it can be kept. It also has `account` (which account it writes to) and `read()` (the current data, deeply readonly), for a read-modify-write without narrowing `get()` again. `stop()` revokes it (a write accepted before `stop()` is still saved): every method then throws a `StoreUnavailableError` with `reason: 'stopped'`, rather than writing into a store nobody reads any more (which, before 0.2.0, was saved and pushed anyway, and then overwritten by the next store for that account).

No write is queued while the store loads. A queued write would make "written" mean "will be written", which is not good enough for data that must be stored before something else happens.

### Knowing a write is on storage

A write returns at once; the save happens after the debounce (or at once with `{ immediate: true }`), and a save can fail. To wait until your writes are actually on storage, await `persisted()`, on the store or on the handle (they are the same):

```typescript
const writer = await store.ready();
writer.set('secret', secret, { immediate: true });
await writer.persisted(); // resolves once the write is on storage, rejects with the storage error otherwise
sendTransactionThatDependsOnTheSecret();
```

It covers every write the store accepted before the call, so calling it right after your write covers exactly that write (and what came before it). It resolves on the first successful save that includes them, whatever saves for later writes do, and it does not poll. When the save that included them fails, it rejects with that save's error, unless another save is already queued (that one includes the same writes, so it waits for it). It never waits for a recovery that may not come: call it again to retry, and it starts a new save when nothing is queued. A write held by the debounce is saved at once.

`persisted()` is the one handle method `stop()` does not revoke: a write accepted before `stop()` (an account switch, say) is still saved, and `persisted()` still waits for that save. A stopped store never starts another save, though, since it would race the next store for the account, so if that save fails the rejection is final and the data has to be written again through the new store.

`flush()` is not a substitute: it resolves even when the save failed, and `storageStatus$`'s `storageError` reports the last save of any write, so reading it after `flush()` can blame your write for another's failure, or report an old failure when nothing is pending.

## Multi-Account Support

For apps that support multiple accounts (e.g., wallet-connected dApps):

```typescript
import {
  createMultiAccountStore,
  createSyncableStoreFactory,
  createLocalStorageAdapterFactory,
} from 'synqable';

// Create a factory that generates stores per account
const factory = createSyncableStoreFactory({
  schema,
  storage: {
    adapterFactory: createLocalStorageAdapterFactory(),
    key: (account) => `my-app-${account}`,
  },
  defaultData: () => ({
    settings: { theme: 'light', notifications: true },
    tasks: {},
  }),
});

// Create the multi-account manager
const multiStore = createMultiAccountStore({
  accountStore, // Your wallet connection's account store
  factory,
});

// Subscribe - automatically handles account switches
multiStore.subscribe((store) => {
  if (store) {
    // the current account's store (it may still be loading)
  } else {
    // No account connected
  }
});

// Write to the current account, the same two ways as a single store
multiStore.writer()?.update('settings', { theme: 'dark' });
const writer = await multiStore.ready();
// rejects with reason 'account-switched' if the account changes or disconnects
// before its store loads, 'no-account' at once if there is none, 'stopped' if
// the last subscriber leaves first. A handle held across a switch throws.
writer.update('settings', { notifications: false });
// The handle names the account written to, so this waits on that account's
// save even if the account switches before it lands.
await writer.persisted();

// Use reactive state directly (works across account switches)
multiStore.state$.subscribe((state) => {
  console.log('Status:', state.status);
  console.log('Account:', state.account);
});
```

### Multi-Account with Encryption

When using encryption with multi-account, provide an `AccountWithSigner` store instead of a plain address store:

```typescript
import {
  createMultiAccountStore,
  createSyncableStoreFactory,
  createLocalStorageAdapterFactory,
  createAesGcmProvider,
  type AccountWithSigner,
} from 'synqable';

// Account store that provides both address and privateKey
const accountStore: Readable<AccountWithSigner | undefined> = // from wallet

// Factory with encryption support
const factory = createSyncableStoreFactory({
  schema,
  storage: {
    adapterFactory: createLocalStorageAdapterFactory(createAesGcmProvider),
    key: (account) => `my-app-${account}`,
  },
  defaultData: () => ({ settings: {}, tasks: {} }),
});

// Multi-account manager - automatically passes privateKey for encryption
const multiStore = createMultiAccountStore({
  accountStore, // Emits { owner: '0x...', privateKey: '0x...' }
  factory,
});
```

### Multi-Account Watch Methods

Watch fields and items directly on the multi-account store - they automatically update when the account changes:

```typescript
// Watch a record field across account switches
const settings$ = multiStore.watchField('settings');
settings$.subscribe((settings) => {
  console.log('Settings:', settings); // undefined when no account connected
});

// Watch a specific map item
const task$ = multiStore.watchItem('tasks', 'task-1');
task$.subscribe((task) => {
  console.log('Task:', task);
});

// Watch map item IDs (only notifies on additions/removals)
const taskIds$ = multiStore.watchItemIds('tasks');
taskIds$.subscribe((ids) => {
  console.log('Task IDs:', ids); // [] when no account connected
});

// Watch sync and storage status
multiStore.syncStatus$.subscribe((status) => {
  console.log('Sync status:', status.displayState);
});

multiStore.storageStatus$.subscribe((status) => {
  console.log('Storage status:', status.displayState);
});
```

## Server Sync

Add server synchronization by providing a sync adapter:

```typescript
import { createSyncableStore, type SyncAdapter } from 'synqable';

const syncAdapter: SyncAdapter<typeof schema> = {
  async pull(account) {
    const response = await fetch(`/api/sync/${account}`);
    const data = await response.json();
    return { success: true, data, counter: BigInt(data.counter) };
  },

  async push(account, data, counter) {
    const response = await fetch(`/api/sync/${account}`, {
      method: 'POST',
      body: JSON.stringify({ data, counter: counter.toString() }),
    });
    return { success: response.ok };
  },
};

const store = createSyncableStore({
  schema,
  account: '0x1234...',
  storage: { adapterFactory: () => createLocalStorageAdapter(), key: 'my-app' },
  defaultData: () => ({ settings: {}, tasks: {} }),
  sync: {
    adapterFactory: () => syncAdapter,
    options: {
      debounceMs: 1000,      // Debounce pushes
      intervalMs: 30000,     // Periodic sync
      syncOnVisible: true,   // Sync when tab becomes visible
      syncOnHidden: true,    // Send pending changes when the tab is hidden or closed
      askBeforeLeaving: true, // Browser asks before leaving with changes not sent yet
      syncOnReconnect: true, // Sync when coming back online
      maxRetries: 3,         // Retry failed syncs
    },
  },
});
```

### Leaving the page

A change is saved on the device first and sent after `debounceMs`. If the page is left in between, the change is sent the next time the app opens on that device, so other devices only get it later. By default the browser asks before leaving in that case. Pass `askBeforeLeaving: false` if your app does not need the question.

A change that is not on the device's storage yet would be lost, so the browser always asks then. Updates pulled from other devices never cause a question. The dialog and its text are the browser's: a page cannot customize them.

## Encryption

Encrypt local storage data using AES-GCM encryption derived from a private key:

```typescript
import {
  createLocalStorageAdapterFactory,
  createAesGcmProvider,
} from 'synqable';

// Create a factory that supports encryption
const storageFactory = createLocalStorageAdapterFactory(createAesGcmProvider);

const store = createSyncableStore({
  schema,
  account: '0x1234...',
  privateKey: '0xabc123...', // When provided, data is encrypted
  storage: {
    adapterFactory: storageFactory,
    key: 'my-app-data',
  },
  defaultData: () => ({ settings: {}, tasks: {} }),
});
```

When `privateKey` is provided and the storage adapter factory supports encryption:
- All data is encrypted before saving to localStorage
- Data is decrypted when loading
- Encrypted data uses the `enc:` prefix for detection
- Plain data can still be read (migration-friendly)
- It works without `crypto.subtle` too (a plain `http://` page that is not localhost, such as a LAN dev stack): HKDF and AES-GCM then come from `@noble/hashes` and `@noble/ciphers`, with the same bytes, so data written on one reads on the other

The AES key is derived from `privateKey` with HKDF-SHA256 under the label `aes-gcm-key`. An app that derives several keys from one secret gives each use a label of its own, so that one key gives no other:

```typescript
const storageFactory = createLocalStorageAdapterFactory((privateKey) =>
  createAesGcmProvider(privateKey, { info: 'my-app: local storage' }),
);
```

## Built-in Sync Adapter: secp256k1-db

For Ethereum wallet-based apps, use the built-in secp256k1-db sync adapter. This adapter works with [secp256k1-db](https://github.com/wighawag/secp256k1-db), a Cloudflare Workers service that allows Ethereum wallets to store and retrieve signed data.

```typescript
import {
  createSyncableStore,
  createSecp256k1DBAdapterFactory,
} from 'synqable';

const syncAdapterFactory = createSecp256k1DBAdapterFactory({
  endpoint: 'https://your-secp256k1-db.workers.dev',
  namespace: 'my-app',
  encrypted: true, // Enable end-to-end encryption (default)
});

const store = createSyncableStore({
  schema,
  account: '0x1234...',
  privateKey: '0xabc123...', // Used for both signing and encryption
  storage: { adapterFactory: storageFactory, key: 'my-app' },
  defaultData: () => ({ settings: {}, tasks: {} }),
  sync: {
    adapterFactory: syncAdapterFactory,
    options: { debounceMs: 1000 },
  },
});
```

The `privateKey` is used for:
1. **Signing** - Creating signatures for authenticated writes to secp256k1-db
2. **Encryption** - Encrypting data before sending to server (when `encrypted: true`)

### Using with Wallet Libraries

You can also create signers from existing wallet libraries:

```typescript
import {
  fromViemWalletClient,
  fromEthersSigner,
  fromPrivateKey,
  createSecp256k1DBSyncAdapterFactory,
} from 'synqable';

// Using viem
const signer = fromViemWalletClient(walletClient, account);

// Using ethers.js
const signer = fromEthersSigner(ethersSigner);

// Using raw private key
const signer = fromPrivateKey('0x...');

const syncAdapterFactory = createSecp256k1DBSyncAdapterFactory({
  endpoint: 'https://your-secp256k1-db.workers.dev',
  namespace: 'my-app',
  signer,
});
```

## Sync Adapter: waxdb

[waxdb](https://github.com/wighawag/waxdb) is the successor of secp256k1-db: a record belongs to an Ed25519 public key, the payload is raw bytes, and reads are authenticated. Its adapter is a separate package, [`@synqable/waxdb`](packages/waxdb/README.md), so that `synqable` stays free of its dependencies:

```typescript
import { createSyncableStore } from 'synqable';
import { createWaxdbAdapterFactory } from '@synqable/waxdb';

const store = createSyncableStore({
  schema,
  account: '0x1234...',
  privateKey: accountDataSecret, // a root secret: the adapter derives its own keys from it
  storage: { adapterFactory: storageFactory, key: 'my-app' },
  defaultData: () => ({ settings: {}, tasks: {} }),
  sync: {
    adapterFactory: createWaxdbAdapterFactory({
      endpoint: 'https://your-waxdb.workers.dev',
      namespace: 'my.app',
    }),
    options: { debounceMs: 2000 }, // waxdb takes one write per second per record
  },
});
```

The data is gzipped, then encrypted, and signed with a key derived for waxdb alone. See the [package README](packages/waxdb/README.md) for what to pass as `privateKey`, the payload format and how a sync maps onto waxdb. The secp256k1-db adapter above remains for apps on that service.

## Reactive Status

Monitor sync and storage status for UI feedback:

```typescript
// Subscribe to sync status
store.syncStatus$.subscribe((status) => {
  console.log('Is syncing:', status.isSyncing);
  console.log('Is online:', status.isOnline);
  console.log('Has pending:', status.hasPendingSync);
  console.log('Display state:', status.displayState); // 'syncing' | 'offline' | 'error' | 'idle'
});

// Subscribe to storage status
store.storageStatus$.subscribe((status) => {
  console.log('Is saving:', status.isSaving);
  console.log('Display state:', status.displayState); // 'saving' | 'error' | 'idle'
});

// Combined status for simple UI indicators
import { combineStatus } from 'synqable';

const combined = combineStatus(syncStatus, storageStatus);
// { hasError, hasUnsavedChanges, isBusy }
```

## Watch Specific Fields

Create reactive stores for individual fields or items:

```typescript
// Watch a record field
const settings$ = store.watchField('settings');
settings$.subscribe((settings) => {
  console.log('Settings changed:', settings);
});

// Watch a specific map item
const task$ = store.watchItem('tasks', 'task-1');
task$.subscribe((task) => {
  console.log('Task updated:', task);
});

// Watch map item IDs (only notifies on additions/removals, not updates)
const taskIds$ = store.watchItemIds('tasks');
taskIds$.subscribe((ids) => {
  console.log('Task IDs:', ids);
});
```

## Event System

Subscribe to granular change events:

```typescript
// Value and record field changes
store.on('settings:changed', (settings) => {
  console.log('Settings changed:', settings);
});

// Map item events
store.on('tasks:added', ({ key, item }) => {
  console.log(`Task ${key} added:`, item);
});

store.on('tasks:updated', ({ key, item }) => {
  console.log(`Task ${key} updated:`, item);
});

store.on('tasks:removed', ({ key, item }) => {
  console.log(`Task ${key} removed:`, item);
});

// Store lifecycle events
store.on('$store:state', (event) => {
  // { type: 'idle' } | { type: 'loading' } | { type: 'ready' } | { type: 'error'; error: Error }
});

store.on('$store:sync', (event) => {
  // { type: 'pending' | 'started' | 'completed' | 'failed' | 'offline' | 'online' }
});

store.on('$store:storage', (event) => {
  // { type: 'saving' | 'saved' | 'failed' }
});
```

### A listener that throws

A listener's exception never leaves the store half done. The store commits its own state (the data, the save, the sync, its status flags) before it notifies, and every listener runs even when an earlier one throws. Where the error goes depends on what triggered the event:

- A write (`set`, `addItem` and the other mutators) or `load()`: the first listener error is thrown to that caller, after every listener ran, and any further ones are reported (below). The write is still saved and synced; `load()` still finishes, and the store ends in the state the load reached (`ready`, say) before `load()` rejects.
- Everything with no caller to throw to: the `$store:storage` and `$store:sync` status events (and so `storageStatus$` and `syncStatus$` subscribers), and the data events of a sync merge or of a change from another tab. The store's save or sync carries on, and the error is reported.

Reported means through `reportError` where the runtime has it (browsers, Deno, Bun), the same path as an uncaught error (in Deno and Bun an unhandled one can end the process), and `console.error` otherwise (Node). A multi-account store, which starts each account's load itself, reports a listener error from that load the same way rather than swallowing it.

## API Reference

### Store Methods

| Method | Description |
|--------|-------------|
| `load()` | Initialize the store by loading from storage (rejects after `stop()`) |
| `get()` | Get current async state synchronously |
| `writer()` | The write handle if loaded now, `undefined` otherwise |
| `ready()` | Promise of the write handle once loaded; rejects with `StoreUnavailableError` on a load error or `stop()` |
| `on(event, callback)` | Subscribe to type-safe events |
| `off(event, callback)` | Unsubscribe from events |
| `watchField(field)` | Create a reactive store for a field |
| `watchItem(field, key)` | Create a reactive store for a map item |
| `watchItemIds(field)` | Create a reactive store for map item IDs |
| `syncNow()` | Force immediate sync |
| `retryLoad()` | Retry loading after a failed load (status `error`) |
| `persisted()` | Resolves once every write made before the call is on storage; rejects with the storage error otherwise |
| `flush(timeoutMs?)` | Save pending writes now and wait for saving to stop; resolves even when the save failed (use `persisted()` to know) |
| `stop()` | Cleanup and stop all listeners; revokes the write handle |

### Write Handle (`StoreWriter`) Methods

| Method | Description |
|--------|-------------|
| `account` | The account this handle writes to |
| `read()` | Current data (deeply readonly) |
| `persisted()` | Same as the store's `persisted()`; still works after `stop()` |
| `set(field, value)` | Replace a value or record field (on a record, stamps every property) |
| `update(field, partial)` | Update a **record** field with partial updates (stamps only the supplied properties) |
| `patch(field, fn)` | Patch a value or record field with a function (on a record, stamps only what changed) |
| `addItem(field, key, value, options)` | Add an item to a map field (requires `deleteAt`) |
| `setItem(field, key, value)` | Set a map item (full replacement, preserves `deleteAt`) |
| `updateItem(field, key, partial)` | Update a map item with partial updates (deep merge) |
| `patchItem(field, key, fn)` | Patch a map item with a function (preserves `deleteAt`) |
| `removeItem(field, key)` | Remove an item from a map field |

Every method (`read()` included, `account` and `persisted()` excepted) throws a `StoreUnavailableError` with `reason: 'stopped'` once the store is stopped.

### Store Properties

| Property | Description |
|----------|-------------|
| `account` | The account this store is bound to |
| `state$` | Reactive store lifecycle state |
| `syncStatus$` | Reactive sync status store |
| `storageStatus$` | Reactive storage status store |

### MultiAccountStore Methods

| Method | Description |
|--------|-------------|
| `subscribe(callback)` | Subscribe to current store changes |
| `get()` | Get current store synchronously (null if no account) |
| `writer()` | The current account's write handle if loaded now, `undefined` otherwise |
| `ready()` | Promise of the current account's write handle; rejects on a load error, an account switch, no account, or the last subscriber leaving |
| `watchField(field)` | Watch a field across account switches |
| `watchItem(field, key)` | Watch a map item across account switches |
| `watchItemIds(field)` | Watch map item IDs across account switches |

### MultiAccountStore Properties

| Property | Description |
|----------|-------------|
| `state$` | Reactive lifecycle state (from current store) |
| `syncStatus$` | Reactive sync status (from current store) |
| `storageStatus$` | Reactive storage status (from current store) |

### Type Utilities

```typescript
import type {
  FieldReadable,    // Readable type for watchField
  ItemReadable,     // Readable type for watchItem
  ItemIdsReadable,  // Readable type for watchItemIds
  ReadableValue,    // Extract value type from Readable
  FieldReadables,   // All field readable types for a schema
  ItemReadables,    // All item readable types for map fields
  ItemIdsReadables, // All item IDs readable types for map fields
} from 'synqable';

// Example usage
const settingsStore: FieldReadable<typeof schema, 'settings'> = store.watchField('settings');
const taskStore: ItemReadable<typeof schema, 'tasks'> = store.watchItem('tasks', 'task-1');
const taskIdsStore: ItemIdsReadable<typeof schema, 'tasks'> = store.watchItemIds('tasks');

// Extract value type from any readable
type SettingsValue = ReadableValue<typeof settingsStore>;
```

## Schema Design

The three field types differ in **merge granularity**: the unit at which a
conflict is resolved, and therefore the unit at which a concurrent edit can be
lost. Pick the type by asking what two devices might edit at the same time.

| Field type | Merge granularity | Key set | Deletion |
|------------|-------------------|---------|----------|
| `value<T>()` | the whole value | single value | never deleted |
| `record<T>()` | per property | fixed, heterogeneous | never deleted |
| `map<T>()` | per key | open, homogeneous | `deleteAt` + TTL |

### Value Fields

Use for data that is genuinely atomic, where replacing it wholesale is the
intent:

```typescript
activeWorkspaceId: value<string>()
```

A value field is resolved as one unit. If two devices write it concurrently, the
later write wins **entirely**. That is the correct behaviour for an atomic value
and the wrong behaviour for a struct whose properties are edited independently -
use `record` for that.

Value fields also hold anything a record cannot: arrays, primitives, `Date`s,
class instances, and **structs whose properties carry a joint invariant**:

```typescript
dateRange: value<{start: number; end: number}>()   // start <= end
```

Merging `start` and `end` independently could converge on `start > end`, a range
that existed on no device. When properties must move together, they must merge
together.

`update()` is deliberately **not available** on value fields: a partial update
cannot merge independently there, so offering it would claim a granularity the
merge does not provide. Use `set()` or `patch()`.

### Record Fields

Use for a fixed set of named properties that may be edited independently, which
is what most settings and preferences objects are:

```typescript
settings: record<{
  theme: 'light' | 'dark';
  language: string;
}>()
```

Each property carries its own timestamp, so device A changing `theme` and
device B changing `language` converge with **both** edits intact. Modelling the
same struct as a `value` field would discard one of them.

- `set(field, whole)` asserts every property, so every property is stamped.
- `update(field, partial)` stamps only the properties you supply.
- `patch(field, fn)` stamps only the properties whose value actually changed.

Record granularity is **one level deep** by design. In
`record<{layout: {columns: number}}>()`, `layout` is stamped as a unit;
per-path timestamps at arbitrary depth is a different data structure and
deliberately out of scope.

Record fields have a fixed key set and no tombstones. If entries come and go,
use a map field.

`record<T>()` rejects arrays and primitives at the schema, and `mergeRecord`
rejects exotic objects (`Date`, `Map`, class instances) at runtime, because none
of them have independently mergeable properties. All of them belong in a `value`
field.

### `value` or `record`? They accept the same `T`

Both can hold `{theme, fontSize}`, and the type does not tell them apart. The
question is not what the data looks like, it is whether the properties can be
**observed independently**, which only you know:

| Modelling mistake | Result | How you find out |
|---|---|---|
| mergeable struct as `value` | an edit is lost | visible: a setting reverts, and the surviving state did exist on some device |
| atomic struct as `record` | torn write | silent: converges to a combination that existed nowhere, possibly breaking an invariant |

The second failure is worse, so **prefer `value` when unsure** and move to
`record` once you know the properties are genuinely independent. Converting that
direction needs no migration (see below); the reverse loses per-property
history.

### Map Fields

Use for collections where items have individual lifecycles:

```typescript
tasks: map<{
  title: string;
  completed: boolean;
}>()
```

Map items automatically include a `deleteAt` timestamp for TTL-based cleanup.

### Choosing

- Properties edited independently on different devices? **`record`**
- Entries that come and go, or need a TTL? **`map`**
- A single indivisible value replaced wholesale? **`value`**

A homogeneous, open-ended collection (`Record<string, Task>`) belongs in a `map`,
not a `value` or `record`: those merge a fixed key set and cannot express
deletion.

## How Merge Works

When syncing with the server, synqable uses a **Last-Writer-Wins (LWW)** strategy:

1. **Timestamps**: every merge unit carries its own timestamp - one per value
   field, one per record property, one per map item
2. **Higher wins**: the version with the higher timestamp wins
3. **Deterministic tiebreaker**: if timestamps match, a deterministic hash
   comparison breaks the tie the same way on every device
4. **Tombstones**: deleted map items are tracked as tombstones until their TTL expires

This ensures:
- Deterministic merge results across all clients
- Eventual consistency: every device converges on the same state
- No **divergence** between devices

It does **not** mean every edit survives. LWW resolves a conflict by discarding
the loser, and the merge unit is what decides whether two edits even conflict.
Two devices editing different properties of a `record` do not conflict and both
edits survive; the same two edits against a `value` field are one conflict, and
one of them is discarded. Choosing the right field type is how you control that.

### Converting a field from `value` to `record`

Data written while a field was a `value` has a single field-level timestamp and
no per-property timestamps. `mergeRecord` uses the field-level timestamp as the
**floor** for any property that lacks its own, so previously written data merges
correctly without a migration or a `$version` bump.

## License

MIT
