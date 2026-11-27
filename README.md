# wasmlock

A dependency updater for on-chain Soroban contracts.

You depend on third-party contracts by address. Their code can change under you: an admin
upgrades the contract, or a CAP-85 external reference is repointed. `wasmlock` keeps a lockfile of
each contract, how it reaches its code, the code hash and a snapshot of its interface. It checks
the live ledger, documents what changed, and proposes a re-pin for a human to review. It never
accepts a new hash on its own, and it never signs or submits anything: it only reads.

Status: early development. This release contains the lockfile format, its validator,
`wasmlock check`, which compares a lockfile with the live ledger, and `wasmlock diff`, which
compares the pinned interface with the interface of the code the contract runs now.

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
- `imports`: optional, the module's host imports when pinned, as `{ "module", "name" }` pairs.
- `meta`, `uses`, `pending`: optional. `uses` lists the functions you call; leaving it out means
  undeclared, not "none".

The file is canonical JSON (sorted keys, two-space indent, trailing newline). Unknown fields and
repeated keys are errors.

## Commands

```
wasmlock validate [file]   check that a lockfile is well formed
wasmlock check [--lockfile <path>] [--network <name>] [--rpc <url>] [--json] [--timeout <ms>]
wasmlock diff <contract-id> [--lockfile <path>] [--rpc <url>] [--network <name>]
              [--format text|json|md] [--uses a,b] [--timeout <ms>]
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

## Interface diff

`wasmlock diff <contract-id>` reads the contract's current code entry, including its Wasm bytes,
parses the `contractspecv0` and `contractmetav0` custom sections and the import section, and
compares the result with the interface snapshot pinned in the lockfile. It is read-only like
`check`. `--uses a,b` replaces the lockfile's `uses` for one run; `--format` is `text` (default),
`json` (every item with its classification) or `md` (a section to paste into a pull request).

If the live code hash equals the pinned hash the diff is empty and says the code is unchanged. If
the pin holds only a digest (no snapshot) and the code moved, the pinned side is unavailable, the
old code cannot be fetched in this version, and the command exits `3`.

Exit codes: `0` nothing breaking (no changes, or only informational and non-breaking ones), `1` at
least one breaking or potentially breaking change, `3` incomplete, `4` usage, lockfile or
configuration error (including a `uses` name the pinned interface does not have). Incomplete
means the diff could not be made: a read did not answer, the code entry is missing or archived,
the Wasm does not parse or is above the 1 MiB cap, the spec does not decode, or the live code has
no `contractspecv0`. It is never reported as "no changes".

### What the report does not say

Every report, in every format, carries this statement: the spec is self-declared and is not
enforced against the contract's real exports. It says nothing about authorization requirements,
storage layout or migration, fees and resource use, arithmetic or pricing logic, timelocks, or who
holds admin rights. "No breaking interface change" is not "safe to re-pin". When `uses` is not
declared the report says so, and every function counts as used.

### Classification

| Change | With `uses` declared | `uses` undeclared |
| --- | --- | --- |
| Function added | informational | informational |
| Function removed or changed (argument count, order, name or type, return type) | breaking if in `uses`, else non-breaking | potentially breaking |
| Struct reachable from a used function: field added, removed, renamed or retyped | breaking | potentially breaking |
| Union reachable: case removed or retyped | breaking | potentially breaking |
| Union reachable: case added | may break exhaustive matchers | may break exhaustive matchers |
| Enum reachable: value renumbered or case removed | breaking | potentially breaking |
| Enum case added | informational | informational |
| Error enum reachable: code removed or renumbered | breaking | potentially breaking |
| Error enum not reachable: code removed or renumbered | non-breaking | non-breaking |
| Error code added | informational | informational |
| Type changed but not reachable from a used function | non-breaking (additions informational) | same |
| Events added, removed or changed | informational, never breaking | same |
| Meta (`contractmetav0`) | informational; `rsver`, `rssdkver`, `rssdk_spec_shaking`, `source_repo`, `home_domain` and keys starting `source` or `bld` are flagged notable | same |
| Host imports added or removed | informational; names only, says nothing about behavior | same |

A type is reachable when it appears in the signature of a used function, directly or through the
type graph (struct fields, union payloads, nested `Vec`, `Option`, `Map`, `Result` and tuples; a
cycle terminates). It is reachable if it is in the old or the new interface. An error enum is
reachable the same way, for example as the error type of a `Result` return. With `uses`
undeclared every function counts as used. A union case added is never classed breaking by
default, since only code that matches the union exhaustively is affected.

Some builds drop spec types that no function signature references. A type present in the old
snapshot and absent in the new that no old function referenced (directly or through other types)
is listed under `unreferencedRemovals` and is never breaking. A removed type that an old function
did reference is reported through that function's change.

### Snapshot format

`interface.snapshot` has four lists, each sorted by `name`: `functions`, `types`, `errors` and
`events`. Doc strings are not interface and are never stored. The order inside an item is the order
of the spec. Item shapes (every key is required unless marked optional):

- function: `name`, `inputs` (ordered `{ name, type }`), `outputs` (zero or one type string).
- struct, in `types`: `name`, `kind: "struct"`, `fields` (`{ name, type }`), optional `lib`.
- union, in `types`: `name`, `kind: "union"`, `cases` (`{ name, types }`, empty `types` for a case
  without payload), optional `lib`.
- enum, in `types`: `name`, `kind: "enum"`, `cases` (`{ name, value }`), optional `lib`.
- error enum, in `errors`: `name`, `cases` (`{ name, value }`, the error codes), optional `lib`.
- event: `name`, `prefixTopics` (strings), `dataFormat` (`single-value`, `vec` or `map`), `params`
  (`{ name, type, location }`, location `topic` or `data`), optional `lib`.

Type strings are canonical and have no whitespace: the primitives (`bool`, `void`, `error`, `u32`,
`i32`, `u64`, `i64`, `timepoint`, `duration`, `u128`, `i128`, `u256`, `i256`, `bytes`, `string`,
`symbol`, `address`, `muxed_address`, `val`), `Option<T>`, `Result<T,E>`, `Vec<T>`, `Map<K,V>`,
`BytesN<n>`, tuples `(A,B)` (`()` and `(A,)` for zero and one element), and a user-defined type as
its bare name. A user type named like a builtin is not representable and is refused.

`interface.digest` is `sha256:` over the canonical JSON text of the snapshot (sorted keys, two
spaces, trailing newline) with the four lists sorted by name. Reordering items keeps it; changing
a name, type string or code changes it. When a snapshot is present the validator recomputes the
digest and rejects a mismatch, and rejects items of the wrong shape with the path of the problem.

A module with more than one `contractspecv0` section (or `contractmetav0`) has them concatenated
in file order before decoding. A repeated meta key has its values joined with a newline.

The Wasm reader is the package's own, with no dependency: it checks every bound, accepts modules
up to 1 MiB (contracts are far smaller, the Aquarius router is about 50 KB) and fails with a typed
error on anything malformed. `snapshotFromWasm(bytes)` is exported for reuse.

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

`bun scripts/strip-wasm.ts` writes stripped Wasm fixtures, and `bun scripts/make-fixture-lockfile.ts`
writes the lockfiles and the replay data that let `diff` run offline (see `test/fixtures/README.md`).
`bun scripts/record-fixtures.ts` records the RPC fixtures from public mainnet (opt-in, never run
in CI). `WASMLOCK_LIVE=1 bun test` also runs the tests that read the real network.

Requires bun for development; the published package runs on Node 22 or newer.

## License

MIT
