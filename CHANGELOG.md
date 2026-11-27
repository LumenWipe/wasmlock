# Changelog

All notable changes to this project are written here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html) from the first release.

## [Unreleased]

### Added

- `wasmlock --version` and `-V` print the version of the package, which the build takes from
  `package.json`, and exit `0`. The help lists it, and the bug report template asks for it.
- Documentation for a first-time reader: a short README, one page per topic under `docs/`,
  `SECURITY.md`, `CONTRIBUTING.md` and `RELEASING.md`.
- Issue templates, a pull request template and the release workflow.
- Tests that keep the documentation true: the commands, the exit codes, the environment variables,
  the links, and the README quick start are checked against the code.

### Security

- `diff`, `diff --pending`, `update` and `add` now verify the Wasm bytes of a code entry against
  the hash they were requested under (a code hash is the SHA-256 of the bytes) before parsing them.
  Before, a provider that served other bytes under a pinned hash could make the interface diff, the
  snapshot written by `add` and the report written by `update` describe code that is not the pinned
  code. Such an answer now ends as `incomplete` (exit `3`), with the reason that the code the
  provider returned does not hash to the requested hash, and nothing is written for the contract.
  `check` does not read the bytes and is unchanged.
- The offline test fixtures now carry the full, real Wasm of four contract versions
  (`test/fixtures/wasm/<hash>.wasm`, about 154 KB) so the byte check runs on real code.

## [0.1.0] - unreleased

The first release. It has not been published: the package is not on npm and the repository has no
tag. The date above is replaced with the release date in the release pull request.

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

### Known limits

- The interface comes from the contract's self-declared spec. The tool does not analyze behavior,
  and "no breaking interface change" is not "safe".
- The location of an upgrade depends on events that a public RPC keeps for about seven days.
- Signers and thresholds in an `update` report are read when the tool runs.
- Pending-upgrade rules read instance storage only.
- The Action's `propose` mode has been tested against a fake of the GitHub API only, and has never
  run against the real one.
- The release workflow has not run against the real npm registry. The first release is its first
  run.

[Unreleased]: https://github.com/LumenWipe/wasmlock/compare/v0.1.0...HEAD
