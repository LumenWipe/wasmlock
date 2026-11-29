<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/wasmlock-lockup-white.svg">
  <img src="docs/brand/wasmlock-lockup-black.svg" alt="wasmlock" width="300">
</picture>

**Pin the contracts you depend on. Get a pull request when they change.**

wasmlock is a command line tool and a GitHub Action for projects that call third-party Soroban
contracts by address. It records the code of each contract in a lockfile, compares the lockfile
with the live ledger, and proposes a re-pin as a pull request when the code changes.

[![ci](https://github.com/LumenWipe/wasmlock/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/LumenWipe/wasmlock/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/wasmlock)](https://www.npmjs.com/package/wasmlock)
[![license: MIT](https://img.shields.io/npm/l/wasmlock)](LICENSE)

[Quick start](#quick-start) · [Commands](docs/commands.md) · [GitHub Action](#github-action) · [Security model](#security-model) · [Changelog](CHANGELOG.md)

</div>

## The problem

A contract your code calls can be upgraded by whoever administers it. The address stays the same,
the code behind it does not, and the code you tested against is no longer the code that runs. You
learn about it from a failing run, or from a user.

Some protocols announce an upgrade before it applies. The Aquarius router
(`CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK`) stores the new code hash and a
deadline three days ahead in its own instance storage, in a call named `commit_upgrade`, and
applies it later. Others upgrade in one ledger and give no notice. In both cases you need a
record of the code you depended on and a check of it against the ledger.

## What wasmlock does

- The lockfile `wasmlock.json` pins, for each contract, the code hash, how the contract reaches
  its code, a snapshot of its interface and the functions you call.
- `check` reads the live ledger and reports drift (the code changed) or a pending
  upgrade (one is announced and not applied yet).
- `diff` compares the pinned interface with the live code, or with the candidate
  of a pending upgrade, and labels each change against the functions you call.
- `update` re-pins from values it read on the ledger and writes a report. The Action
  opens that as one pull request per contract and code hash. A person merges it.

It never holds a key, signs or submits anything. It only reads.

## Exit codes

`check` gives each contract one of four statuses, and the process exits with a code that follows
the worst of them.

| Code | Name | Meaning for `check` |
| --- | --- | --- |
| `0` | clean | Every pin holds. |
| `1` | drift | The code, or the way the contract reaches it, changed. |
| `2` | pending | An upgrade is announced and not applied yet. |
| `3` | incomplete | Something could not be read or verified. It is never reported as clean. |
| `4` | usage | A usage, lockfile or configuration error. |

Drift wins over pending, and pending wins over incomplete. The other commands use the same codes,
listed per command in [docs/commands.md](docs/commands.md#exit-codes).

## Quick start

The outputs below are real, captured on 2026-11-29 against Stellar mainnet through the public RPC
endpoint, with wasmlock 0.3.0. Ledger numbers and results differ when you run them. Node 22 or
newer is required.

Step 1, install. The package has no runtime dependencies: it adds one package to your project.

<!-- live: 2026-11-29 -->
```sh
npm install --save-dev wasmlock
```

Step 2, pin a contract. `add` reads the contract from the ledger and creates `wasmlock.json`.
`--pending aquarius-timelock` reads the router's announced upgrades.

<!-- live: 2026-11-29 -->
```sh
npx wasmlock add CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK --network mainnet --label aquarius-router --pending aquarius-timelock   # exit 0
```

```text
added CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK (aquarius-router) in wasmlock.json
  code hash 2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107
  pinned at ledger 65725720 (code last modified 65526037, instance 65675330)
  interface sha256:fac5124a8824ab6fb88c3855920550ba2c6cd52fc58ba2dadedf9f16e455b677 (78 functions)
```

For many contracts, put one address per line in a file, with an optional label, and use
`add --from` (blank lines and `#` comments are ignored).

```text
# contracts this project calls
CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4 soroswap-aggregator
```

<!-- live: 2026-11-29 -->
```sh
npx wasmlock add --from contracts.txt   # exit 0
```

```text
added CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4 (soroswap-aggregator): code hash 72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f, 13 functions
1 contracts: 1 pinned, 0 replaced, 0 skipped, 0 failed; wrote wasmlock.json
```

Step 3, check. Run it in CI and on a schedule. Commit `wasmlock.json`.

<!-- live: 2026-11-29 -->
```sh
npx wasmlock check   # exit 0
```

```text
clean  CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4 (soroswap-aggregator)
clean  CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK (aquarius-router)
2 contract(s) on mainnet: 2 clean, 0 drift, 0 incomplete, 0 pending (ledger 65725723)
```

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/how-it-works-dark.svg">
  <img src="docs/diagrams/how-it-works.svg" alt="The lockfile wasmlock.json holds the pinned code hash, how each contract reaches its code, an interface snapshot and the functions you use. wasmlock check compares it with the live ledger read through a Stellar RPC endpoint and reports clean, drift, pending or incomplete. On drift, diff classifies the interface change, update locates the upgrade and writes a report, and the GitHub Action opens one pull request per contract and hash. A person reviews and merges it." width="100%">
</picture>

`check` reads the contract's instance entry and compares the code hash and the way the contract
reaches its code (its own Wasm, or a CAP-85 external reference) with the pin. It does not download the
code for that. `diff`, `update` and `add` do: they fetch the Wasm, check that its SHA-256 equals
the hash they asked for, and only then parse its interface. `update` also looks for the upgrade
transaction in the contract's events and reports who authorized it, as far as the RPC still
retains it. The lockfile format is in [docs/lockfile.md](docs/lockfile.md), every command in
[docs/commands.md](docs/commands.md).

## Upgrade detection

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/upgrade-timeline-dark.svg">
  <img src="docs/diagrams/upgrade-timeline.svg" alt="Two lanes on one time axis. A one-step upgrade changes the code in one ledger, so wasmlock reports drift at the next scheduled check. A two-step timelocked upgrade first stores an announcement in the contract's instance storage, so wasmlock reports pending at the next check and drift after the upgrade is applied." width="100%">
</picture>

Without a rule, `check` sees an upgrade only after it happened. A pending-upgrade rule names the
keys of a contract's instance storage that hold an announced hash and a deadline. The built-in
preset `aquarius-timelock` reads `FutureWASM` and `UpgradeDeadline`, and your own rules go in
`wasmlock.rules.json` ([docs/rules.md](docs/rules.md)). The deadline is compared with the close
time of the latest ledger, never with the clock of the machine.

The output below is replayed from the repository fixtures, which rebuild the router's state between
its commit (ledger 65560332, 2026-11-19) and its apply (ledger 65663788, 2026-11-25), because that
state has left the public RPC's retention window (see [test/fixtures/README.md](test/fixtures/README.md)).
`check` reports `pending`:

<!-- quickstart: pending-aquarius.json -->
```sh
wasmlock check --lockfile test/fixtures/lockfile/diff-aquarius-pending.json   # exit 2
```

```text
pending  CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK (aquarius-router)
  rule aquarius-timelock: an upgrade is waiting to be applied
  candidate code hash 2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107
  deadline 1795346903 (2026-11-22T11:28:23Z), 2 days 23 hours left (latest ledger closed 2026-11-19T11:29:03Z)
```

`diff --pending` compares the pinned interface with the candidate code, before it runs:

<!-- quickstart: pending-aquarius.json -->
```sh
wasmlock diff --pending --lockfile test/fixtures/lockfile/diff-aquarius-pending.json   # exit 0
```

```text
candidate 2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107  (pending upgrade: the pinned interface is compared with this code)
result: no breaking interface change found (read the scope statement before re-pinning)
```

## What a drift and a diff look like

These are also replayed from the fixtures. A pin whose code changed is `drift`. This lockfile pins
the router at its previous code hash:

<!-- quickstart: mainnet.json -->
```sh
wasmlock check --lockfile test/fixtures/lockfile/live-pins-drifted.json   # exit 1
```

```text
drift  CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK (aquarius-router)
  wasmHash: c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3 -> 2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107
```

`diff` classifies each change as breaking, potentially breaking or non-breaking, against the
functions listed in `uses` (when `uses` is empty every function counts as used). A changed
signature exits `1`:

<!-- quickstart: diff-upgrades.json -->
```sh
wasmlock diff CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4 --lockfile test/fixtures/lockfile/diff-soroswap.json   # exit 1
```

```text
result: 1 potentially breaking interface change(s)
  [potentially-breaking] function changed: argument routes type Vec<Route> -> Vec<RouteOut>; uses is not declared, so every function counts as used
```

`update` re-pins the drifted contracts from the ledger and writes `report.md`, ready to paste in a
pull request. `--dry-run` writes nothing:

<!-- quickstart: diff-upgrades.json, upgrade-events.json -->
```sh
wasmlock update --dry-run --lockfile test/fixtures/lockfile/diff-soroswap.json   # exit 0
```

```text
updated  CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4 (soroswap-aggregator)
  code hash 437653282e9c93b0b4d736d8fde01bf002adefb61bfb75917e609f5336ee3190 -> 72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f
wasmlock proposes this change to the lockfile and a person decides whether to accept it. It does not say the new code is safe.
dry run: nothing was written
```

## GitHub Action

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/action-flow-dark.svg">
  <img src="docs/diagrams/action-flow.svg" alt="The Action installs wasmlock at an exact version and runs check. In check mode it is read-only: it writes the job summary, annotations and outputs and fails the job according to fail-on. In propose mode it runs the same check and then, through the GitHub REST API only, opens or updates one branch and one pull request per drifted contract and hash, and keeps one issue per pending upgrade. A person merges." width="100%">
</picture>

`check` mode reports and fails the job by a policy you choose. It changes nothing in the
repository. Pin the Action to a full commit SHA, since a tag can be moved. The example uses a
tag for readability.

```yaml
on:
  pull_request:
  schedule:
    - cron: "17 6 * * *"
permissions:
  contents: read
jobs:
  wasmlock:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: LumenWipe/wasmlock@v0.3.1
        with:
          fail-on: drift
```

`propose` mode runs the same check and then opens or updates one pull request per drifted contract
and code hash, and one issue per pending upgrade. It uses the GitHub REST API only and never runs
git. It needs a token that can write contents, pull requests and issues. A token from a GitHub App
or a personal access token also starts the checks of your repository on those pull requests, which
the default `GITHUB_TOKEN` does not.

```yaml
permissions:
  contents: write
  pull-requests: write
  issues: write
steps:
  - uses: actions/checkout@v7
    with:
      persist-credentials: false
  - uses: LumenWipe/wasmlock@v0.3.1
    with:
      mode: propose
      token: ${{ secrets.WASMLOCK_TOKEN }}
      fail-on: incomplete
```

| Input | Default | Meaning |
| --- | --- | --- |
| `mode` | `check` | `check` reports. `propose` also opens pull requests and issues. |
| `lockfile` | `wasmlock.json` | Path of the lockfile. |
| `fail-on` | `drift` | Statuses that fail the job: `drift`, `pending`, `incomplete`, comma separated. |
| `token` | empty | Required in `propose` mode. Treat it as a secret. |
| `rpc`, `rpc-headers` | empty | The RPC endpoint, and headers from a secret for a provider that needs a key. |
| `version` | the Action's release | The exact npm version of wasmlock to run. |

All inputs, the outputs, and what `propose` does when it finds a pull request it opened before,
one that was closed, or one a person pushed to are in [docs/action.md](docs/action.md). Complete
workflows are [examples/check.yml](examples/check.yml) and [examples/propose.yml](examples/propose.yml).

## Security model

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/trust-model-dark.svg">
  <img src="docs/diagrams/trust-model.svg" alt="A matrix of five parties. The RPC provider gets limited trust: the network passphrase is checked and code bytes must hash to the code hash before they are parsed. The lockfile is reviewed in pull requests and never names the endpoint. Text a contract controls is untrusted and rendered inert. The Action in check mode writes nothing to the repository, and in propose mode uses a scoped token and the REST API only. The package has no runtime dependencies, a reproducible build and npm provenance." width="100%">
</picture>

- The tool is read-only. It holds no key, and its RPC transport has read methods only.
- The RPC endpoint comes from `--rpc`, `WASMLOCK_RPC_URL` or the public default, never from the
  lockfile, so a pull request cannot redirect the tool.
- Code bytes are verified: they must hash to the pinned or requested code hash before they are
  parsed. Everything else a provider says (instance storage, events, close times) is taken as
  stated, because the tool has no light client. Use an endpoint you trust.
- Text a contract controls reaches a terminal, a log or a pull request only as escaped text or
  inside a code span.
- Incomplete is never clean: an entry that cannot be read ends as exit `3`.

Each mitigation, with the test that proves it, is in [docs/security-model.md](docs/security-model.md).

Supply chain: the package has zero runtime dependencies and no install scripts. The Stellar SDK is
inlined at the versions `bun.lock` fixes, and `THIRD_PARTY_NOTICES.txt` lists every inlined
package with its license. The build is reproducible: building twice gives the same bytes. Releases
are published from GitHub Actions with npm provenance, and each GitHub Release carries the
tarball and `SHA256SUMS`. The steps to verify a version are in
[docs/supply-chain.md](docs/supply-chain.md).

## Limits

These are the known limits of 0.3.1, as stated in the [changelog](CHANGELOG.md) and the
[security model](docs/security-model.md).

- The interface comes from the contract's self-declared spec. The tool does not analyze behavior,
  and "no breaking interface change" is not "safe to re-pin".
- The location of an upgrade depends on events that a public RPC keeps for about seven days. An
  older upgrade is reported as unavailable, and a transaction is never guessed.
- Signers and thresholds in an `update` report are read when the tool runs, not as they were at
  the upgrade ledger.
- Pending-upgrade rules read instance storage only. A contract that upgrades in one step, or keeps
  its pending state elsewhere, gives no notice. Whether the router's emergency mode can skip its
  deadline has not been verified.
- A provider can still withhold an entry or lie about everything except the code bytes.
- The Action's `propose` mode was tested against a fake of the GitHub API. Its REST client ran
  against the real API for reads and for creating, updating and deleting a branch. Creating a pull
  request, labels, comments and issues were not exercised against the real API.

## Documentation

| Page | Covers |
| --- | --- |
| [docs/commands.md](docs/commands.md) | Every command, option, environment variable, exit code and output. |
| [docs/lockfile.md](docs/lockfile.md) | The `wasmlock.json` format and its bounds. |
| [docs/rules.md](docs/rules.md) | Pending-upgrade rules and the `aquarius-timelock` preset. |
| [docs/action.md](docs/action.md) | The GitHub Action: inputs, outputs, propose mode, the token. |
| [docs/security-model.md](docs/security-model.md) | What is trusted, the mitigations and their tests, the limits. |
| [docs/supply-chain.md](docs/supply-chain.md) | The published package, provenance, how to verify a version. |
| [CHANGELOG.md](CHANGELOG.md), [RELEASING.md](RELEASING.md) | What changed in each version, and how a release is made. |

## Contributing and security policy

See [CONTRIBUTING.md](CONTRIBUTING.md). Development uses Bun: `bun install`, then
`bun run verify`. To report a vulnerability, use GitHub private vulnerability reporting as
described in [SECURITY.md](SECURITY.md), not a public issue.

## License

MIT, see [LICENSE](LICENSE).
