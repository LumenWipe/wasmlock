# wasmlock

A dependency updater for on-chain Soroban contracts.

You depend on third-party contracts by address. Their code can change under you: an admin
upgrades the contract, or a CAP-85 external reference is repointed. `wasmlock` keeps a lockfile of
each contract, how it reaches its code, the code hash and a snapshot of its interface. It checks
the live ledger, documents what changed, and proposes a re-pin for a human to review. It never
accepts a new hash on its own, and it never signs or submits anything: it only reads.

Status: early development. This release contains the lockfile format and its validator.

## Lockfile

`wasmlock.json` at the repository root, version 1. See
[the fixture](test/fixtures/lockfile/canonical.json) for a complete file. Per contract it records:

- `id`: the contract address.
- `reach`: `{ "kind": "wasm" }`, or `{ "kind": "external", owner, tag, ownerEntry }` for a CAP-85
  external reference. The owner's tag entry is pinned as well.
- `wasmHash`: the code hash the pin trusts.
- `codeLedgerHint`, `instanceLedgerHint`, `pinnedAt`: ledger numbers that locate the code and the
  pin in ledger history.
- `interface`: a digest and, optionally, the normalized interface snapshot.
- `meta`, `uses`, `pending`: optional. `uses` lists the functions you call; leaving it out means
  undeclared, not "none".

The file is canonical JSON (sorted keys, two-space indent, trailing newline). Unknown fields and
repeated keys are errors.

## Commands

```
wasmlock validate [file]   check that a lockfile is well formed
```

Exit codes: `0` ok, `4` usage or lockfile error.

## Development

```
bun install
bun run verify
```

Requires bun for development; the published package runs on Node 22 or newer.

## License

MIT
