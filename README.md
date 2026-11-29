# wasmlock

A dependency updater for on-chain Soroban contracts.

You depend on third-party contracts by address. Their code can change under you: an admin upgrades
the contract, or a CAP-85 external reference is repointed. `wasmlock` keeps a lockfile of each
contract, how it reaches its code, the code hash and a snapshot of its interface. It reads the live
ledger, tells you when a pin no longer holds, documents what changed, and proposes a re-pin for a
person to review.

## The problem

A contract you call can be upgraded by whoever administers it, and your code keeps calling the
same address. Some upgrades are announced on the ledger before they apply. The Aquarius router
(`CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK`) upgraded in two steps:

- In ledger 65560332 (2026-11-19 11:28 UTC) the admin ran `commit_upgrade`, which wrote the new
  code hash (`FutureWASM`) and a deadline three days later (`UpgradeDeadline`) to the contract's
  instance storage.
- In ledger 65663788 (2026-11-25 11:09 UTC) the new code was applied.

For six days the new hash and the deadline were readable on the ledger. `wasmlock check` reads
them and reports `pending`, with the candidate hash and the time left, and `wasmlock diff
--pending` compares the interface of the candidate code with the one you pinned. The commit and
apply ledgers come from the recorded upgrade transactions; the state between them is rebuilt from
them, because it has left the public RPC's retention window. See
[test/fixtures/README.md](test/fixtures/README.md).

## What it does and what it does not

It detects, documents and proposes:

- `check` compares every pin with the live ledger: `clean`, `drift`, `pending` or `incomplete`.
- `diff` compares the pinned interface with the live code, or with the candidate of a pending
  upgrade, and classifies each change.
- `add` pins a live contract, or many in one run (`add <id> <id> ...`, or `add --from <file>`).
  `update` re-pins a drifted contract from values it read on the
  ledger and writes a report to paste in a pull request.
- A GitHub Action runs `check`, and can open one pull request per drifted contract.

It does not decide for you:

- It never accepts a code hash on its own. A person merges every re-pin.
- It never signs or submits anything. It only reads, and holds no key.
- "No breaking interface change" is not "safe". The spec is self-declared, the tool does not
  analyze behavior, and a report never says a change is safe.
- A pending-upgrade rule reads instance storage only. A contract that upgrades in one step gives
  no notice, and `check` can only report the drift after it happened.

## Install

The package is `wasmlock` and has no runtime dependencies: installing it adds exactly one package.
It needs Node 22 or newer.

```sh
npm install --save-dev wasmlock
npx wasmlock --help
```

It is not on npm until the first release (see [CHANGELOG.md](CHANGELOG.md)). Until then, build it
from a checkout with `bun install` and `bun run build`, and run `node dist/cli.js`.

## Quick start

Pin a contract, then check it. Every command below is run by the test suite against the offline
fixtures of this repository, and the exit code in the comment is the one the test asserts. On the
live network the ledger numbers and the results differ. The commands that name `test/fixtures/`
run from a checkout of this repository.

Pin a live contract. `add` reads the contract and writes `wasmlock.json`:

<!-- quickstart: diff-upgrades.json, upgrade-events.json -->
```sh
wasmlock add CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK --network mainnet --label aquarius-router --pending aquarius-timelock   # exit 0
```

```text
added CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK (aquarius-router) in wasmlock.json
  code hash 2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107
```

Check the pins against the ledger. Run it in CI and on a schedule:

<!-- quickstart: diff-upgrades.json, upgrade-events.json -->
```sh
wasmlock check   # exit 0
```

```text
clean  CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK (aquarius-router)
```

Compare the pinned interface with the live code:

<!-- quickstart: diff-upgrades.json, upgrade-events.json -->
```sh
wasmlock diff CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK   # exit 0
```

```text
result: no change: the live code is the pinned code
```

A pin whose code changed is `drift` and exits `1`. This lockfile pins the router at its previous
code hash:

<!-- quickstart: mainnet.json -->
```sh
wasmlock check --lockfile test/fixtures/lockfile/live-pins-drifted.json   # exit 1
```

```text
drift  CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK (aquarius-router)
  wasmHash: c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3 -> 2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107
```

`diff` classifies what changed in the interface. A changed signature exits `1`:

<!-- quickstart: diff-upgrades.json -->
```sh
wasmlock diff CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4 --lockfile test/fixtures/lockfile/diff-soroswap.json   # exit 1
```

```text
result: 1 potentially breaking interface change(s)
  [potentially-breaking] function changed: argument routes type Vec<Route> -> Vec<RouteOut>; uses is not declared, so every function counts as used
```

`update` re-pins the drifted contracts from the ledger and writes `report.md` for a pull request.
`--dry-run` shows what it would do and writes nothing:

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

A pending-upgrade rule (`--pending aquarius-timelock` above) turns an announced upgrade into
`pending`, which exits `2`. This lockfile pins the router while its upgrade is committed and not
applied (the state is rebuilt, see above):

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

Every option and output format is in [docs/commands.md](docs/commands.md). Rules are in
[docs/rules.md](docs/rules.md).

## Exit codes

| Code | Name | Meaning for `check` |
| --- | --- | --- |
| `0` | clean | Every pin holds. |
| `1` | drift | The code, or the way the contract reaches it, changed. |
| `2` | pending | An upgrade is announced and not applied yet. |
| `3` | incomplete | Something could not be read or verified. It is never reported as clean. |
| `4` | usage | A usage, lockfile or configuration error. |

When statuses are mixed, drift wins over pending, and pending wins over incomplete. The other
commands use the same codes; the table per command is in [docs/commands.md](docs/commands.md).

## GitHub Action

The repository is a composite Action with two modes: `check` reports and fails by a policy you
choose, `propose` also opens one pull request per drifted contract. Pin it to a full commit SHA.

```yaml
permissions:
  contents: read
steps:
  - uses: actions/checkout@<full commit SHA> # <version>
    with:
      persist-credentials: false
  - uses: LumenWipe/wasmlock@<full commit SHA> # <release version>
    with:
      fail-on: drift
```

Inputs, outputs, permissions and the behavior of `propose` are in [docs/action.md](docs/action.md).
Complete workflows are in [examples/check.yml](examples/check.yml) and
[examples/propose.yml](examples/propose.yml).

## Security model

- The tool is read-only: it holds no key and submits nothing.
- The code of a pinned contract and what an RPC provider says are untrusted. Their text reaches a
  terminal or a pull request only as escaped text or inside a code span.
- The endpoint is never read from the lockfile, so a pull request cannot redirect the tool.
- Limits: the spec is self-declared, signers and thresholds are read at check time, a public RPC
  keeps about seven days of events, and there is no behavior analysis.
- Every mitigation with the test that proves it is in [docs/security-model.md](docs/security-model.md).
  To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Supply chain

- The npm package has no runtime dependencies and no install scripts.
- The Stellar SDK is inlined at the versions `bun.lock` fixes, and `THIRD_PARTY_NOTICES.txt` lists
  every inlined package with its license.
- The build is reproducible: building twice gives the same bytes.
- The release workflow publishes with npm provenance. Nothing is published yet.
- How to verify a published version is in [docs/supply-chain.md](docs/supply-chain.md).

## Documentation

- [docs/commands.md](docs/commands.md): every command, option, variable, exit code and output.
- [docs/lockfile.md](docs/lockfile.md): the `wasmlock.json` format.
- [docs/rules.md](docs/rules.md): pending-upgrade rules.
- [docs/action.md](docs/action.md): the GitHub Action.
- [docs/security-model.md](docs/security-model.md): the threat model.
- [docs/supply-chain.md](docs/supply-chain.md): the published package.
- [CHANGELOG.md](CHANGELOG.md) and [RELEASING.md](RELEASING.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Development uses bun: `bun install`, then
`bun run verify`.

## License

MIT, see [LICENSE](LICENSE).
