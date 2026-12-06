#!/usr/bin/env node
/**
 * Publish-time invariants for every publishable package.
 *
 * npm provenance verifies that `repository.url` in the published package.json
 * matches the repository the OIDC token came from, and rejects the publish if
 * it does not:
 *
 *   E422 Error verifying sigstore provenance bundle: Failed to validate
 *   repository information: package.json: "repository.url" is ""
 *
 * Nothing in the build, the tests or the type checker has an opinion about
 * that field, so without this the first thing to notice is npm, after the
 * version bump has already landed on main. (waxdb lost a release to it.)
 *
 * So it is checked here: on every push (test.yml) and before
 * `changeset publish` (release:ci).
 */
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED_URL = 'git+https://github.com/wighawag/synqable.git';

const problems = [];
let checked = 0;

for (const entry of readdirSync(join(root, 'packages'))) {
	const dir = `packages/${entry}`;
	const manifestPath = join(root, dir, 'package.json');
	if (!existsSync(manifestPath)) continue;

	const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));
	if (pkg.private) continue;
	checked++;

	const fail = (message) => problems.push(`${pkg.name} (${dir}): ${message}`);

	if (!pkg.repository) {
		fail('no "repository" field. npm provenance requires one and will reject the publish');
	} else {
		if (pkg.repository.url !== EXPECTED_URL) {
			fail(`repository.url is ${JSON.stringify(pkg.repository.url)}, expected "${EXPECTED_URL}"`);
		}
		if (pkg.repository.directory !== dir) {
			fail(
				`repository.directory is ${JSON.stringify(pkg.repository.directory)}, expected "${dir}"`,
			);
		}
	}

	if (!pkg.license) fail('no "license" field');

	// a new scoped package defaults to restricted, which is not what any of these want
	if (pkg.name.startsWith('@') && pkg.publishConfig?.access !== 'public') {
		fail('scoped package without publishConfig.access "public": npm would publish it restricted');
	}
}

if (problems.length > 0) {
	console.error(`\ncheck-packaging: ${problems.length} problem(s)\n`);
	for (const problem of problems) console.error(`  - ${problem}`);
	console.error('');
	process.exit(1);
}

console.log(`check-packaging: ${checked} publishable package(s) ok`);
