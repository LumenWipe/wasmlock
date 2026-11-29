# Supply chain

This page covers what is published, how the code inside the published bundle is pinned and
reviewed, the notices file, the reproducible build, provenance, and how to verify a published
version. The release procedure itself is in [../RELEASING.md](../RELEASING.md). The threat model is
in [security-model.md](security-model.md).

## What is published

One npm package, `wasmlock`, whose `dist/cli.js` and `dist/index.js` are self-contained bundles. It
has no runtime dependencies: it declares no `dependencies`, `peerDependencies` or
`optionalDependencies` and has no install scripts, so `npm install wasmlock` adds exactly one
package to a project or to a CI job, and nothing resolved at install time can change what runs. The
Stellar SDK and everything it needs are inlined, not installed.

The package holds `dist`, `schema`, `LICENSE`, `README.md`, `THIRD_PARTY_NOTICES.txt` and the
`package.json` that npm always adds. The Action (`action.yml` and `action/`) and the examples are
not in the package: the Action is used from the repository at a commit.

Version 0.3.0 is on npm, with a provenance attestation, and as a GitHub Release that holds the
tarball `wasmlock-0.3.0.tgz`, `SHA256SUMS` and `THIRD_PARTY_NOTICES.txt`. Releases 0.1.0 and 0.2.0
are on npm and on GitHub too.

## How the inlined code is pinned

The versions that go into the bundle are the ones `bun.lock` fixes. The SDK is a development
dependency at an exact version, installed with `bun install --frozen-lockfile` in CI, and every
other development dependency is at an exact version too. They change only through a reviewed pull
request, such as the weekly grouped update of `.github/dependabot.yml`. A bumped dependency changes
the code that the next release runs in users' CI, so it is reviewed as such.

`THIRD_PARTY_NOTICES.txt`, in the package, lists every package that ended up in the bundle with its
exact version, license and license text. It is produced by the build from the bundler's own list of
the files it read. The build fails on a license outside the permissive list in
`scripts/allowed-licenses.json`, so a new dependency forces a decision.

## Reproducible build

`bun run build` (Bun 1.3.14) bundles without minification and without source maps, so the output
can be read, and building twice gives byte-identical `dist/cli.js`, `dist/index.js` and
`THIRD_PARTY_NOTICES.txt`. Tests check that, that the bundle imports nothing but Node.js built-ins,
and that the published types do not need the Stellar SDK (they do use the global `fetch` types,
which `@types/node` provides). The release workflow builds a second time and compares the two
builds byte for byte before it packs.

To reproduce a release, check out its tag, run `bun install --frozen-lockfile` and `bun run build`
with the Bun version named in `.github/workflows/ci.yml`, and compare `dist/cli.js` with the file of
the same name inside the published tarball. [../RELEASING.md](../RELEASING.md) has the commands.
Reproducing on another operating system or another Bun version has not been verified.

## Provenance

The workflow `.github/workflows/release.yml` publishes with npm trusted publishing (OIDC, no npm
token) and `--provenance`, so that npm records which repository, commit and workflow built the
tarball. Every release published by it carries that attestation, and the workflow checks it after
the publish with `npm audit signatures`. A provenance attestation says where and how the tarball
was built. It does not say that the code is free of defects.

## Verify a published version

Replace `X.Y.Z` with the version.

1. Install it into an empty directory and check that exactly one package was added:
   `npm install --prefix "$(mktemp -d)" --ignore-scripts wasmlock@X.Y.Z`, then `npm ls --all`.
2. Check the signatures and provenance attestations of what was installed:
   `npm audit signatures` in that directory.
3. Compare the registry with the GitHub Release. Download `wasmlock-X.Y.Z.tgz` and `SHA256SUMS`
   from the release, run `sha256sum -c SHA256SUMS`, then check that
   `npm view wasmlock@X.Y.Z dist.integrity` equals `sha512-` followed by the output of
   `openssl dgst -sha512 -binary wasmlock-X.Y.Z.tgz | openssl base64 -A`.
4. Rebuild from the tag and compare `dist/cli.js` as described above.

The release workflow runs steps 1 to 3 itself after publishing, in the job `verify-published`.
