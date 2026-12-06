# Publishing

Releases go out through changesets and npm Trusted Publishing (OIDC), from `.github/workflows/release.yml`. There is no `NPM_TOKEN` secret: npm trusts this repository and that workflow directly, and every publish is stamped with provenance.

## The normal flow

1. A change to a published package comes with a changeset:

   ```bash
   pnpm changeset
   ```

2. Push to `main`. The release workflow opens (or updates) a **"Version Packages"** PR that applies the pending changesets: versions bumped, changelogs written, changeset files removed.

3. Merge that PR. The same workflow then runs `pnpm release:ci`, which checks the packaging, the format, builds, runs the tests and the type check, and publishes whatever changed. The action pushes the tags.

`test.yml` runs the same gate on every push and pull request, without the publish.

## One-time setup

Current state: **done**, for the repository and for both packages. The rest of this section is kept for the next new name.

Once per repository:

- **Let Actions open the Version PR.** On GitHub: Settings, Actions, General, Workflow permissions, tick "Allow GitHub Actions to create and approve pull requests". Without it the workflow fails when it tries to open the PR.

Once **per package**, because the trusted publisher setting lives on the package on npmjs.com:

| package | on npm | trusted publisher |
| --- | --- | --- |
| `synqable` | yes | registered |
| `@synqable/waxdb` | yes (first as a `0.0.0` placeholder) | registered |

1. **A new name has to exist first.** A package that does not exist has nowhere to hold the setting, so publish it once by hand as `0.0.0`, either an empty placeholder or the package itself:

   ```bash
   npm login
   pnpm build
   cd packages/<name> && pnpm publish --access public
   ```

   `pnpm publish`, not `npm publish`: it rewrites the `workspace:*` range in the manifest. `--access public` matters for a scoped package, which npm otherwise publishes restricted (`publishConfig.access` should already say so; the flag is belt and braces). The package's first changeset then makes the first workflow release `0.1.0`.

   npm has been extending trusted publishing to first publishes in an org you own. If that works for `@synqable/*` when you try, this step collapses to the next one.

2. **Register the publisher**, on npmjs.com under the package's Settings, Trusted publisher:

   - Publisher: **GitHub Actions**
   - Organization or user: `wighawag`
   - Repository: `synqable`
   - Workflow filename: `release.yml`
   - Environment: leave empty

A package added later needs both steps again. It is worth remembering because the failure, months from now, looks like an unrelated auth error.

## What the workflow relies on

- `id-token: write` permission, for the OIDC handshake.
- npm 11.5.1 or later, which is what speaks OIDC to the registry. Node 24 ships it. pnpm 10 hands the upload to that npm.
- A `repository` field in every published `package.json`, pointing at this repository. Provenance verifies it and rejects the publish otherwise, so `pnpm check:packaging` checks it on every push.

## By hand

`pnpm release:prepare` then `pnpm release:publish --otp <code>` (`scripts/release.mjs`) still publish from a developer machine with a one-time password. That path leaves no provenance; it is the fallback, not the flow.

## Checking a release afterwards

```bash
npm view @synqable/waxdb
npm view @synqable/waxdb --json | jq .dist.attestations
```

The attestations block is the provenance. If it is missing, the publish did not go through OIDC.
