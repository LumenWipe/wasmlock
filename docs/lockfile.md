# The lockfile

This page covers `wasmlock.json`, the lockfile: its version 1 format, each field and what it is
for, the canonical form, the interface snapshot and the bounds on what a contract can put in the
file. The commands that read and write it are in [commands.md](commands.md).

`wasmlock.json` lives at the repository root, version 1. See
[the fixture](../test/fixtures/lockfile/canonical.json) for a complete file. The file is canonical
JSON: sorted keys, two-space indent, a trailing newline. Unknown fields and repeated keys are
errors, so a typo never drops a field silently. `wasmlock validate` checks a file and reports every
problem with its path.

## Top level

| Field | Meaning |
| --- | --- |
| `version` | The format version. This tool reads `1` and refuses anything else. |
| `network` | `mainnet` or `testnet`. |
| `networkId` | The SHA-256 of the network passphrase, in lowercase hex. It must agree with `network`. Every command that reads the ledger checks that the RPC endpoint reports the passphrase of `network`, so a lockfile is never checked against the wrong network. |
| `contracts` | The pinned contracts. Each `id` appears once. |
| `snapshots` | Optional. The interface snapshots, each stored once, keyed by its digest (`sha256:...`). An entry whose `interface.digest` is a key of this table uses that snapshot. Absent when no contract has a snapshot. See "Snapshot format" below. |

## Contract entries

Per contract the lockfile records:

- `id`: the contract address.
- `reach`: how the instance reaches its code. `{ "kind": "wasm" }`, or
  `{ "kind": "external", owner, tag, ownerEntry }` for a CAP-85 external reference. The owner's tag
  entry is pinned as well, because repointing the tag changes the code without touching the
  instance.
- `wasmHash`: the code hash the pin trusts. For an external reference it must equal
  `reach.ownerEntry.hash`.
- `codeLedgerHint`, `instanceLedgerHint`, `pinnedAt`: ledger numbers that locate the code and the
  pin in ledger history. `check` does not use them to decide a status; `update` uses them to say
  where the old code was when an upgrade cannot be located.
- `interface`: the digest of the normalized interface. The snapshot it stands for is kept in the
  top-level `snapshots` table, under that digest. `diff` and `update` compare against it. See
  "Snapshot format" below.
- `label`: optional, a name for the contract. It is untrusted text (a pull request can edit it).
- `imports`: optional, the module's host imports when pinned, as `{ "module", "name" }` pairs.
  Informational: they say nothing about behavior.
- `meta`: optional, the `contractmetav0` entries read when pinned, as `{ "key", "value" }` pairs.
  See "Bounds on contract text" below.
- `uses`: optional, the functions you call. Leaving it out means undeclared, not "none": every
  function then counts as used when a diff is classified. An empty list is kept and differs from
  an absent one.
- `archivedWhenPinned`: optional, and only ever `true`. Present when the instance, the code entry
  or an owner's tag entry was archived when the pin was read; absent for a contract that was live.
  `false` is not valid, so a contract has one canonical form. It is informational: `check` compares
  hashes and never uses it to decide a status. A file written before the field existed stays
  valid, version 1 is unchanged, and `update` sets or drops the field to match the read it makes.
  See [security-model.md](security-model.md#archived-entries).
- `pending`: optional, the names of the pending-upgrade rules that apply to the contract (see
  [rules.md](rules.md)); each name must be a built-in preset or a rule in the rules file. The
  lockfile holds names only: never a file path or an endpoint, so a pull request that edits it
  cannot redirect the tool.

The RPC endpoint is never stored in the lockfile for the same reason.

## Snapshot format

A snapshot depends only on the code, and contracts that run the same code have the same one, so the
file stores each snapshot once. The top-level `snapshots` object maps an interface digest to its
snapshot, and an entry's `interface` holds only `digest`. Two contracts with the same digest share
one table entry, so re-pinning a group of contracts that share code changes one table entry in a
pull request, not one copy per contract. A real registry of 49 contracts that make 22 distinct
interfaces went from 1,151,075 bytes with a copy in every entry to 559,025 bytes with 22 snapshots.

A snapshot has four lists, each sorted by `name`: `functions`, `types`, `errors` and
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

The digest, `interface.digest`, is `sha256:` over the canonical JSON text of the snapshot (sorted keys, two
spaces, trailing newline) with the four lists sorted by name. Reordering items keeps it; changing
a name, type string or code changes it. The validator recomputes the digest of every snapshot and
rejects a mismatch, and rejects items of the wrong shape with the path of the problem.

What the validator holds the table to:

- Every key is `sha256:` followed by 64 lowercase hex characters, and equals the digest recomputed
  from the snapshot under it.
- Every table entry is referenced by at least one contract. An orphan is an error, so the table
  never keeps a snapshot nobody uses.
- The table holds at most as many snapshots as the file has contracts. This is checked before any
  snapshot is read.
- An entry may not hold an inline `interface.snapshot` when its digest is also in the table: that
  is two copies, and it is rejected with the path of the entry.
- Unknown fields and repeated keys are errors in the table as everywhere else.

An entry whose digest is not in the table has no stored snapshot. This is what `--no-snapshot`
writes: `diff` then reports the pinned side unavailable once the code moves. A snapshot is a
function of its digest, so when another entry of the file stores a snapshot for the same digest,
the entry uses it. A file therefore reads the same in either form.

### Legacy form and migration

Files written before this format hold the snapshot inline, as `interface.snapshot` next to the
digest. That form is still valid and is read as it was, and one file may mix both forms. Any
command that writes the lockfile (`add`, `add --from`, `update`) writes the canonical form: every
snapshot once in `snapshots`, entries with the digest only, keys sorted, and no `snapshots` field
when no contract has a snapshot. Writing a legacy file therefore migrates the whole file as a side
effect, with no extra step, and the same set of contracts gives the same bytes whatever the order
they were added in. After a write, a table entry that no entry references any more is gone, and a
contract whose code changed points at its new digest. `check`, `diff` and `update` behave the same
for a legacy file and for its migrated form. The file keeps `version: 1`. The
[legacy fixture](../test/fixtures/lockfile/legacy.json) and its [migrated
form](../test/fixtures/lockfile/canonical.json) are both tested.

Compatibility: 0.2.0 and earlier refuse a file with a `snapshots` field as an unknown field.
Upgrade everywhere the lockfile is read (CI, the Action, each developer machine) before committing
a file that a newer release wrote. A file in the legacy form keeps working with the newer tool.

A module with more than one `contractspecv0` section (or `contractmetav0`) has them concatenated
in file order before decoding. A repeated meta key has its values joined with a newline.

The Wasm reader is the package's own, with no dependency: it checks every bound, accepts modules
up to 1 MiB (contracts are far smaller, the Aquarius router is about 50 KB) and fails with a typed
error on anything malformed. `snapshotFromWasm(bytes)` is exported for reuse.

## Bounds on contract text

What the lockfile stores of a contract's meta is bounded as well, so a hostile contract cannot
bloat the lockfile or a pull request: a key longer than 256 or a value longer than 1,024 code points
is stored truncated, with the same marker; at most 64 meta entries are stored (the keys that record
the toolchain, the source or the build first, then the others in sorted order); and when more
existed one more entry, `wasmlock.meta.dropped`, records how many were left out. The validator holds
a lockfile to these bounds.
