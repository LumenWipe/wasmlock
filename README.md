# wasmlock

A dependency updater for on-chain Soroban contracts.

You depend on third-party contracts by address. Their code can change under you: an admin
upgrades the contract, or a CAP-85 external reference is repointed. `wasmlock` keeps a lockfile of
each contract, how it reaches its code, the code hash and a snapshot of its interface. It checks
the live ledger, documents what changed, and proposes a re-pin for a human to review. It never
accepts a new hash on its own, and it never signs or submits anything: it only reads.

Status: early development. This release contains the lockfile format, its validator and
`wasmlock check`, which compares a lockfile with the live ledger.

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
wasmlock check [--lockfile <path>] [--network <name>] [--rpc <url>] [--json] [--timeout <ms>]
```

`check` reads the live ledger and reports, per contract:

- `clean`: the live code hash and the way the instance reaches its code match the pin. For an
  external reference, the owner and tag match and the owner's tag entry still holds the pinned hash.
- `drift`: the hash differs, the reach kind changed (Wasm, external reference or Stellar Asset
  Contract), the external owner or tag changed, or the owner's tag entry was repointed. The old and
  new values are reported.
- `incomplete`: the provider did not answer, an entry is missing, expired or archived, the
  executable is not understood, or the answer is malformed. A contract that no longer exists is
  incomplete, never clean.
- `pending`: reserved; nothing produces it yet.

Text output lists drift first. `--json` prints every contract with its status, old and new values,
the ledger entries read and a `summary`.

Exit codes: `0` all clean, `1` any drift, `2` pending, `3` incomplete with no drift, `4` usage,
lockfile or configuration error. When mixed, drift wins over pending over incomplete.

`check` is read-only: it calls `getNetwork`, `getLatestLedger` and `getLedgerEntries`, holds no
keys and submits nothing. It reads the instance, code and owner entries in batches of up to 200
keys, so a check costs a few calls however many contracts the lockfile holds.

### Endpoint

The RPC endpoint is chosen by, in order: `--rpc`, the `WASMLOCK_RPC_URL` environment variable, the
keyless public default for the lockfile's network (`https://mainnet.sorobanrpc.com`,
`https://soroban-testnet.stellar.org`). It is never read from the lockfile, so a pull request
cannot redirect the tool. Endpoints must be https (http only for localhost) and must not carry
credentials in the URL. A provider that needs a key can be given headers with
`WASMLOCK_RPC_HEADERS`, a JSON object of strings such as `{"x-api-key":"..."}`. At start `check`
asks the endpoint for its network passphrase and exits `4` if it does not match the lockfile.

Requests time out after `--timeout` milliseconds (default 10000). A 429 or a connection failure is
retried once, waiting for `Retry-After` when it is at most 10 seconds.

## Development

```
bun install
bun run verify
```

`bun scripts/record-fixtures.ts` records the RPC fixtures from public mainnet (opt-in, never run
in CI). `WASMLOCK_LIVE=1 bun test` also runs the tests that read the real network.

Requires bun for development; the published package runs on Node 22 or newer.

## License

MIT
