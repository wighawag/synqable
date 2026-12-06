import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vitest/config';

export default defineConfig({
	resolve: {
		alias: {
			// synqable's source, so the tests need no build of it and the adapter and
			// the tests share one copy (one `EncryptedDataError` class)
			synqable: fileURLToPath(new URL('../synqable/src/index.ts', import.meta.url)),
		},
	},
});
