# Releasing

This file covers the complete procedure for a maintainer to release `wasmlock`: the one-time setup,
the release pull request, tagging, what the workflow does, how to watch it, how to verify a
published version, how to list the Action on the GitHub Marketplace, and what to do when a release
fails half way. The package and the build are described in
[docs/supply-chain.md](docs/supply-chain.md).

Versions 0.1.0 to 0.3.0 were released with the workflow `.github/workflows/release.yml`, against the
real npm registry and the real GitHub Releases API. Anything below that no release has exercised is
still marked unverified. Run a dry run first when the workflow changes (see "Dry run").

## One-time setup, by the package owner

Only the owner of the npm package can do this. It was done once, before the first release, and
stays here as the record of how the package is set up.

1. **Create the package on npm.** npm trusted publishing is configured on an existing package, so
   the name `wasmlock` must exist before the workflow can publish to it. Check first that the name
   is free: `npm view wasmlock` must answer E404. Create the package by publishing a first version
   by hand from a trusted machine, or with a granular access token that is revoked right after. The
   workflow never holds a token. Whether npm allows configuring a trusted publisher before the
   first publish has not been verified here; check the npm documentation.
2. **Configure the trusted publisher** in the package settings on npmjs.com (Settings, Trusted
   Publisher, GitHub Actions): the owner and the repository name from the `repository` URL in `package.json`, workflow
   filename `release.yml`, environment `npm`. These values must match exactly: npm refuses a
   token from a workflow that does not match.
3. **Create the GitHub environment `npm`** in the repository settings (Settings, Environments). Add
   a required reviewer so that no publish runs without a person approving it, and restrict
   deployment to tags that match `v*` (deployment branches and tags). The publish job names this
   environment, so the review gate applies to it.
4. **Allow the workflow to create releases.** The release job asks for `contents: write` itself.
   Check that the repository setting for the default workflow permissions does not forbid it, and
   that tags matching `v*` are not blocked by a tag protection rule that the workflow's token
   cannot satisfy. The release job also moves the major tag (`v0`), so a rule that forbids updating
   tags would stop it.
5. **Make the repository public** before the first release if the package is to have provenance:
   npm provenance and the Marketplace need a public repository. This has not been verified for a
   private repository.

## The release pull request

A release is prepared in a pull request, so that every file that carries the version changes
together and is reviewed.

1. Start from an up-to-date `main`: `git switch main && git pull`, then
   `git switch -c chore/release-X.Y.Z`.
2. Set `version` in `package.json` to `X.Y.Z`.
3. Set the default of the `version` input in `action.yml` to the same `X.Y.Z`. The Action installs
   exactly that version from npm, so the two must match. `test/action-yml.test.ts` fails when they
   differ.
4. In `CHANGELOG.md`, move the entries of `Unreleased` into a section
   `## [X.Y.Z] - YYYY-MM-DD` with the release date, and leave `Unreleased` empty. The section must
   have content: the release notes are taken from it. Check that the "Known limits" are still true.
5. Update the version comment of the Action in `examples/*.yml` and in the README if you name a
   release there. The SHA in an example stays a placeholder until the release commit exists.
6. Run `bun run verify` and `bun run build`, then
   `bun scripts/check-release.ts vX.Y.Z --allow-untagged --skip-npm`. It reports every mismatch.
7. Commit as `chore: release X.Y.Z` and open the pull request. Merge it when CI is green.

## Dry run

Before the first release, and whenever the workflow changes, run it without publishing: Actions,
release, Run workflow, select the branch of the release pull request, leave `dry-run` checked. Only
the `verify` job runs. It runs the tests, checks the release, builds twice and compares the builds
byte for byte, packs the tarball, and runs `npm publish --dry-run` on it. Read the job summary, and
download the artifact `release` to inspect the tarball.

A dry run does not prove that publishing works: it does not use the trusted publisher, and the
`--provenance` flag is not passed in a dry run, because it needs the OIDC token that only the
publish job has. What a dry run does not exercise has not been verified.

## Tag

After the release pull request is merged:

```sh
git switch main
git pull
git tag vX.Y.Z
git push origin vX.Y.Z
```

The tag must point at the merge commit, and must match `package.json`. Pushing the tag starts the
workflow. A tag is never moved or deleted after it is pushed: if the release is wrong, cut a new
patch version.

## What the workflow does

`release.yml` runs on the push of a tag `vX.Y.Z` or `vX.Y.Z-suffix`, and by hand (see "Dry run").
At most one run is active at a time.

1. **`verify`** (read-only token). Checks out the tag without credentials, installs from
   `bun.lock`, runs `bun run verify`, runs `scripts/check-release.ts` (tag equals `package.json`,
   the Action default equals the version, the changelog has a dated and non-empty section, HEAD is
   the tag and the pushed commit, and the version is not on npm), builds twice and compares the two
   builds byte for byte, packs the tarball, checks that it holds only the allowlisted files, writes
   `SHA256SUMS` and the integrity, and uploads the result as the artifact `release`, kept for three
   days.
2. **`publish`** (`id-token: write`, environment `npm`). Runs after the reviewer approves. Downloads
   the artifact, checks that the tarball has the SHA-256 that `verify` computed, checks that the npm
   of the pinned Node is 11.5.1 or later, and runs
   `npm publish <that tarball> --provenance --access public`. There is no npm token. Node 24.22.3
   was chosen because the list of releases at nodejs.org/dist/index.json gives it npm 11.19.1.
3. **`release`** (`contents: write`). Creates the GitHub Release for the tag with the notes of the
   matching changelog section, and attaches the tarball, `SHA256SUMS` and `THIRD_PARTY_NOTICES.txt`.
   A version with a suffix is marked as a pre-release. It then moves the lightweight major tag (`v0`
   for 0.x, `v1` for 1.x) to the release commit. That tag is a convenience. It is not the
   recommended way to consume the Action, because a tag can be moved: pin the Action to a full
   commit SHA.
4. **`verify-published`**. Installs `wasmlock@X.Y.Z` from the registry into an empty directory,
   checks that exactly one package was added, runs `npm audit signatures`, compares the registry's
   `dist.integrity` with the integrity of the tarball, runs `wasmlock --help` and an offline `check`
   against the replay fixtures. It runs after a publish even if the release job failed, and its
   summary states that the package was published, so a failure here never reads as "nothing
   happened".

## Watch it

Open Actions, release, and the run for the tag. Approve the `npm` environment when the `publish`
job waits. Read the summary of `verify-published`. When it is green, check by hand (next section)
the first time.

## Verify a published version by hand

Replace `X.Y.Z`. Work in an empty directory.

```sh
npm view wasmlock@X.Y.Z dist.integrity dist.shasum dist.attestations
npm install --ignore-scripts wasmlock@X.Y.Z
npm ls --all
npm audit signatures
```

- Integrity: download `wasmlock-X.Y.Z.tgz` and `SHA256SUMS` from the GitHub Release. Run
  `sha256sum -c SHA256SUMS`. Then `openssl dgst -sha512 -binary wasmlock-X.Y.Z.tgz | openssl base64 -A`
  must equal the part of `dist.integrity` after `sha512-`.
- Provenance: `npm audit signatures` verifies the registry signature and the provenance attestation
  of every installed package. The attestation names the repository, the commit and the workflow
  that built it. It should name the repository of `package.json`, the workflow `release.yml` and the tag
  `vX.Y.Z`.
- One package: `npm ls --all` lists `wasmlock` and nothing under it.
- Reproduce the bundle: check out the tag, install Bun at the version in `ci.yml`, run
  `bun install --frozen-lockfile` and `bun run build`, then compare `dist/cli.js` with
  `package/dist/cli.js` in the tarball (`tar -xzf wasmlock-X.Y.Z.tgz`, then `cmp`). Only the Linux
  runner of the workflow has been used so far; a different platform has not been verified.

## Publish the Action to the Marketplace

The Action lives in this repository (`action.yml` at the root). Listing it is optional and is done
from the GitHub Release.

- The repository must be public.
- `action.yml` must have a `name`, a `description`, and branding. It has `branding.icon` and
  `branding.color`. The listing name must be unique: it may not match the name of an existing user
  or organization, or an existing Marketplace listing, or a GitHub feature. The name `wasmlock` was free when it was
  listed (2026-11-29).
- The account that publishes must have two-factor authentication enabled and must have accepted
  the GitHub Marketplace Developer Agreement.
- When the release exists, edit it on GitHub and tick "Publish this Action to the GitHub
  Marketplace". Choose the categories. The Marketplace lists the release that you edit. After the
  agreement is accepted, the form also asks for a security contact email (not shown publicly);
  the categories are cleared when the form reloads, so choose them again before saving. GitHub
  asks to confirm access with a passkey when you save.

The listing is https://github.com/marketplace/actions/wasmlock. It was created from the release
v0.3.1 with the categories `continuous-integration` and `security`. A new release is listed by
ticking the same box when you edit it.

## Checks before each release

Before each release: the `Known limits` in `CHANGELOG.md` and in the docs are still true, no
runtime dependency was added (`test/supply-chain.test.ts`), and the notices changed only for a
reviewed dependency update.

## When a release fails half way

Never publish the same version again. npm does not allow it, and a second publish of different
bytes under the same version would break everyone who verified the first.

- **`verify` fails.** Nothing was published. Fix the cause. If the tag was already pushed and the
  fix is in a new commit, the tag no longer points at the right commit: delete the tag only if
  `verify` failed before any publish (check that the version is not on npm and that no release
  exists), fix, and tag again. If the publish may have happened, treat the version as burned and
  use a new patch version.
- **`publish` fails before the registry accepted the tarball.** Nothing is on npm. Check
  `npm view wasmlock@X.Y.Z`. If it answers E404, re-run the failed job from the Actions page, or fix
  the cause and tag a new patch version.
- **`publish` succeeded and `release` did not.** The package is on npm and there is no GitHub
  Release. Do not run `publish` again. Create the release by hand from the same tag: take the
  tarball, `SHA256SUMS` and `THIRD_PARTY_NOTICES.txt` from the artifact `release` of the run (kept
  three days), and the notes from `bun scripts/release-notes.ts X.Y.Z`, then
  `gh release create vX.Y.Z --verify-tag --title vX.Y.Z --notes-file notes.md <files>`. Move the
  major tag by hand if needed. Or re-run only the `release` job from the Actions page.
- **`verify-published` fails.** The package is published. Find out why: a registry delay, a
  signature problem, a wrong integrity. If the published bytes are wrong or cannot be verified,
  deprecate the version (`npm deprecate wasmlock@X.Y.Z "reason, use X.Y.Z+1"`), say so in the
  GitHub Release and in `CHANGELOG.md`, and cut a patch release. Unpublishing is limited by npm and
  is not the procedure.
- **The tag was pushed by mistake.** If nothing was published, delete the tag and the run is
  moot. If something was published, follow the cases above.
