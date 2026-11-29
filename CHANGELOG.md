# Changelog

All notable changes to this project are written here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html) from the first release.

## [Unreleased]

## [0.3.1] - 2026-11-28

Documentation and metadata only. There is no code change in the CLI or the Action.

### Changed

- The README is rewritten: the problem, a quick start with real output captured from mainnet, the
  four diagrams, the Action in both modes, the security model and the limits.
- `docs/supply-chain.md`, `docs/action.md`, `SECURITY.md` and `RELEASING.md` describe the published
  package (npm with provenance, the GitHub Release) instead of an unpublished one. `docs/security-model.md`
  says exactly what is verified of the RPC provider's answers, and `docs/commands.md` states the real
  number of calls of the seven day event scan.
- The Action's `description` is shorter, for the GitHub Marketplace listing.
- The brand assets (icon, lockups, social card) and the architecture diagrams are in `docs/`.

## [0.3.0] - 2026-11-28

Pinning a whole registry is one command, and a lockfile that pins many contracts that share code
is about half the size. Found by pinning the 49 mainnet contracts of a real protocol registry.

### Added

- `add` takes several contracts in one run, as `wasmlock add <id> <id> ...` or as
  `wasmlock add --from <file>` (one address per line, an optional label after it, blank lines and
  `#` comments ignored; at most 1000 contracts and 256 KiB). One RPC session, one read and one atomic write of the
  lockfile, one line per contract and a summary. A contract that cannot be read does not hide the
  others: the exit code is `0` only when every contract was pinned or replaced and `3` otherwise,
  and the contracts that could be pinned are still written unless `--all-or-nothing` is given.
  Every bad address or line of the file is listed and is exit `4`, before any network call.
  `--dry-run` writes nothing. `add <id>` with one address behaves as before.

- The lockfile stores each interface snapshot once. A new optional top-level `snapshots` object maps
  an interface digest to its snapshot, and an entry holds only its `interface.digest`. Contracts
  that run the same code share one table entry, so a registry of 49 contracts with 22 distinct
  interfaces goes from 1,151,075 bytes to 559,025, and re-pinning a group of pools that share code
  changes one table entry instead of one copy per contract. The validator recomputes the digest of
  every snapshot, rejects a table key that is not a digest, a table entry no contract uses, and an
  entry that holds a snapshot both inline and in the table. The version stays 1. See
  [docs/lockfile.md](docs/lockfile.md#snapshot-format).

### Changed

- `add`, `add --from` and `update` write the new canonical form, with every snapshot in
  `snapshots`. A write therefore migrates a lockfile in the older form (a snapshot inside every
  entry) as a side effect. The older form is still read, and `check`, `diff` and `update` behave
  the same for both forms.
- A lockfile that holds `snapshots` is rejected by 0.2.0 and earlier, which refuse unknown fields.
  Upgrade everywhere the lockfile is read (CI, the Action, each developer machine) before
  committing a lockfile that a newer release wrote.

### Fixed

- The release workflow retries `npm audit signatures` for about three minutes after a publish. The
  registry indexes the provenance attestation a little after it accepts the package, and the first
  read of 0.2.0 answered 404 although the package and its attestation were fine.

## [0.2.0] - 2026-11-28

Contracts whose entries were evicted to the archive can now be pinned and checked. Found by pinning
the 49 mainnet contracts of a real protocol registry: 18 of them were refused before.

### Added

- `check` reports `archived: true` for a contract read from archived entries, in the text report,
  the JSON report and the job summary of the Action, without changing its status or the exit code.
  The Action has a new `archived` output with their number.
- The lockfile entry has an optional `archivedWhenPinned: true`, set by `add` and `update` when
  the pin was read from archived entries. The lockfile version stays 1 and a file without the field
  is valid.

### Changed

- A lockfile that holds `archivedWhenPinned` is rejected by 0.1.0, which refuses unknown fields.
  Upgrade everywhere the lockfile is read before committing one that has the field.

### Fixed

- `add`, `check`, `diff` and `update` read an entry that the RPC returns as archived (its
  `liveUntilLedgerSeq` is `0`) instead of refusing it with exit `3`. The error text no longer says
  `expired at ledger 0`. An entry the RPC does not return is still incomplete.

## [0.1.0] - 2026-11-28

The first release.

### Added

- The lockfile, `wasmlock.json`, version 1: contracts by address, how each reaches its code, the
  code hash, ledger hints and a snapshot of the interface with a digest. `wasmlock validate` checks
  a file.
- `wasmlock check`: compares each pin with the live ledger and reports `clean`, `drift`, `pending`
  or `incomplete`, with exit codes 0 to 4, as text or JSON.
- `wasmlock diff`: compares the pinned interface with the live code, or with the candidate code of a
  pending upgrade (`--pending`), classifies each change, and prints text, JSON or markdown.
- `wasmlock add`: pins a live contract from values read on the ledger.
- `wasmlock update`: re-pins the contracts that drifted, locates the upgrade transaction from
  events when it is still retained, and writes `report.json` and `report.md`.
- Pending-upgrade rules: a rules file format, the `aquarius-timelock` preset, and the `pending`
  status.
- A GitHub Action with two modes: `check` and `propose`.
- A package with no runtime dependencies: one bundle with the Stellar SDK inlined, a notices file
  for the inlined packages, and a reproducible build.
- `wasmlock --version` and `-V` print the version of the package, which the build takes from
  `package.json`.
- Documentation for a first-time reader: a short README, one page per topic under `docs/`,
  `SECURITY.md`, `CONTRIBUTING.md` and `RELEASING.md`, issue and pull request templates, and the
  release workflow.
- Tests that keep the documentation true: the commands, the exit codes, the environment variables,
  the links, and the README quick start are checked against the code.

### Security

- Contract-controlled text (meta values, names in the spec, host import names, decoded rule values,
  RPC error text) is shown only as inert code in markdown and as escaped printable text in a
  terminal. `--json` carries the raw data.
- `diff`, `diff --pending`, `update` and `add` verify the Wasm bytes of a code entry against the
  hash they were requested under (a code hash is the SHA-256 of the bytes) before parsing them. A
  provider that serves other bytes under a pinned hash ends as `incomplete` (exit `3`) and nothing
  is written for the contract. `check` does not read the bytes.
- The Action never runs git, uses the REST API only, keeps the token out of every log and of the
  CLI's environment, and prints text a contract controls only inside a `::stop-commands::` block.
- The package has no runtime dependencies. Installing it adds exactly one package.

### Known limits

- The interface comes from the contract's self-declared spec. The tool does not analyze behavior,
  and "no breaking interface change" is not "safe".
- The location of an upgrade depends on events that a public RPC keeps for about seven days.
- Signers and thresholds in an `update` report are read when the tool runs.
- Pending-upgrade rules read instance storage only.
- The Action's `propose` mode was tested against a fake of the GitHub API. Its REST client was also
  run against the real API for reads and for creating, updating and deleting a branch; creating a
  pull request, labels, comments and issues were not exercised against the real API.
- The release workflow has not run against the real npm registry. The first release is its first
  run.

[Unreleased]: https://github.com/LumenWipe/wasmlock/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/LumenWipe/wasmlock/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/LumenWipe/wasmlock/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/LumenWipe/wasmlock/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/LumenWipe/wasmlock/releases/tag/v0.1.0
