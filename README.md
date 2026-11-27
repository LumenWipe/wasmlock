# wasmlock

A dependency updater for on-chain Soroban contracts.

You depend on third-party contracts by address. Their code can change under you: an admin
upgrades the contract, or a CAP-85 external reference is repointed. `wasmlock` keeps a lockfile of
each contract, how it reaches its code, the code hash and a snapshot of its interface. It checks
the live ledger, documents what changed, and proposes a re-pin for a human to review. It never
accepts a new hash on its own, and it never signs or submits anything: it only reads.

Status: early development. This release contains the lockfile format, its validator,
`wasmlock check`, which compares a lockfile with the live ledger, `wasmlock diff`, which compares
the pinned interface with the interface of the code the contract runs now, `wasmlock add`, which
pins a live contract, `wasmlock update`, which re-pins the contracts that drifted and writes a
report for the pull request, and pending-upgrade rules, which warn when a contract has announced an
upgrade it has not applied yet (`check` exit `2`, `diff --pending`), and a GitHub Action that runs
`check` in a workflow (see "Action").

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
  undeclared, not "none". `pending` lists the names of the pending-upgrade rules that apply to the
  contract (see "Pending upgrades"); each name must be a built-in preset or a rule in the rules file.
  The lockfile holds names only: never a file path or an endpoint, so a pull request that edits it
  cannot redirect the tool.

The file is canonical JSON (sorted keys, two-space indent, trailing newline). Unknown fields and
repeated keys are errors.

## Commands

```
wasmlock validate [file]   check that a lockfile is well formed
wasmlock check [--lockfile <path>] [--network <name>] [--rpc <url>] [--rules <path>] [--json]
               [--timeout <ms>]
wasmlock diff <contract-id> [--lockfile <path>] [--rpc <url>] [--network <name>] [--rules <path>]
              [--format text|json|md] [--uses a,b] [--timeout <ms>]
wasmlock diff --pending [contract-id] [same options]
wasmlock add <contract-id> [--lockfile <path>] [--network <name>] [--rpc <url>] [--label <text>]
             [--uses a,b] [--pending rule,rule] [--rules <path>] [--no-snapshot] [--force]
             [--dry-run] [--timeout <ms>]
wasmlock update [contract-id ...] [--lockfile <path>] [--network <name>] [--rpc <url>]
                [--rules <path>] [--report-dir <path>] [--dry-run] [--format text|json]
                [--timeout <ms>]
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
- `pending`: the contract names pending-upgrade rules, one of them fired, and the pin still holds
  (the live code is the pinned code). See "Pending upgrades".

Text output lists drift first, then pending. `--json` prints every contract with its status, old and new values,
the ledger entries read and a `summary`.

Exit codes: `0` all clean, `1` any drift, `2` pending (an upgrade is announced and not applied yet),
`3` incomplete with no drift, `4` usage, lockfile or configuration error. When mixed, drift wins over
pending over incomplete.

`check` is read-only: it calls `getNetwork`, `getLatestLedger` and `getLedgerEntries`, holds no
keys and submits nothing. It reads the instance, code and owner entries in batches of up to 200
keys, so a check costs a few calls however many contracts the lockfile holds.

## Pending upgrades

Some contracts upgrade in two steps: an admin first records the new code hash and a deadline in the
contract's own storage, and applies the upgrade later. The Aquarius router works this way:
`commit_upgrade(admin, hash)` writes `FutureWASM` (the new hash) and `UpgradeDeadline` (unix
seconds, three days after the commit) to the instance storage, and `apply_upgrade` runs it after the
deadline and sets `UpgradeDeadline` back to `0`. A check that reads those two keys can say
"pending, candidate 2f8e7d7f..., applies after 2026-11-22" days before the code changes. That is
what pending-upgrade rules do.

A rule is data. It names which keys of the contract's INSTANCE storage to read, how to decode each,
which key holds the candidate code hash, which holds the deadline, and when the rule fires. A rule
holds no script, no expression and no network target: it can only change what is looked for in the
instance entry that `check` has already read, so it costs no extra ledger read.

Only instance storage is read in this version. Persistent and temporary storage are out of scope: a
contract that keeps its pending state there is not covered.

### Naming rules

`pending` in a lockfile entry lists rule names. `wasmlock add <id> --pending aquarius-timelock`
records them. Each name must be a built-in preset or a rule in the project's rules file; a name that
is neither is a usage error (exit `4`) that names it, raised before any request. A contract that
names no rules is checked exactly as before.

### The preset

`aquarius-timelock` is built in. It reads the instance keys `UpgradeDeadline` (`u64`) and
`FutureWASM` (a 32-byte hash). It fires when `UpgradeDeadline` is not zero. `FutureWASM` is the
candidate and `UpgradeDeadline` is the deadline.

### The rules file

`wasmlock.rules.json`, looked up next to the lockfile, or the path given with `--rules` on `check`,
`diff`, `add` and `update`. A file named with `--rules` must exist. The structure is described by
[`schema/wasmlock-rules.schema.json`](schema/wasmlock-rules.schema.json), which is shipped in the
package; the tool checks more than a schema can say, and is the authority.

```json
{
  "version": 1,
  "rules": [
    {
      "name": "my-timelock",
      "description": "optional, at most 200 characters",
      "keys": [
        { "name": "At", "key": "UpgradeDeadline", "type": "u64" },
        { "name": "Next", "key": "FutureWASM", "type": "hash" }
      ],
      "candidate": "Next",
      "deadline": "At",
      "fires": { "key": "At", "when": "nonzero" }
    }
  ]
}
```

- `name`: `[a-z][a-z0-9-]{0,63}`. Names are unique and a user rule cannot reuse a preset name.
- `keys`: 1 to 8 entries. `name` (`[A-Za-z][A-Za-z0-9_]{0,31}`) is how the rule and the report refer
  to the key; `type` is how its value is decoded: `u32`, `u64`, `i128`, `u128` (the last three as
  decimal strings), `bool`, `address`, `hash` (32 bytes, lowercase hex), `string` or `symbol`. A
  value of another type, a `hash` that is not 32 bytes, or a string with a control character makes
  the contract incomplete.
- `key`: a plain string is a Soroban enum unit variant, an ScVal Vec holding one Symbol (what
  `#[contracttype]` makes of `Key::Name`), which is what the preset uses. `{ "symbol": "name" }` is a
  bare Symbol key. `{ "vec": [...] }` is a Vec of 1 to 8 parts, each a Symbol (a string),
  `{ "u32": n }`, `{ "bool": b }` or `{ "address": "G..." }`. Keys are matched exactly: a bare Symbol
  does not match a Vec of that Symbol, and a Vec with other parts does not match. Symbols are 1 to 32
  characters from `A-Z`, `a-z`, `0-9` and `_`.
- `candidate` (optional): the name of a `hash` key.
- `deadline` (optional): the name of a `u32` or `u64` key, in unix seconds.
- `fires`: the key to look at and `when`: `nonzero` (a number other than 0, or `true`) or `present`
  (the key exists).

The file is at most 65,536 bytes, with at most 50 rules. Unknown fields, repeated JSON keys,
duplicate rule names, repeated keys in a rule and names that refer to nothing are errors.

### What `check` reports

A rule fires only when its condition holds AND, if it names a candidate, the candidate differs from
the live code hash (a contract that records the live hash while idle, as the Aquarius router does,
does not fire). A contract whose rule fired and whose live code is still the pinned code is `pending`;
the exit code is `2`. If the live code is not the pinned code the contract is `drift`, which wins.

`check` reads the instance storage from the instance entry it already fetched, so rules add no
ledger read. It adds one `getLatestLedger` call, only when some contract names a rule, for the close
time of the latest ledger. Deadlines are compared with that close time, never with the machine's
clock. If the provider reports no close time the contract is still `pending` and the time left is
unknown, with a note.

For each pending contract the text and the `--json` report give the rule name, the candidate hash,
the deadline, the time left (negative when the deadline has passed), whether the deadline has passed
so that the candidate can be applied now (the close time is at or after the deadline), and the values
read. In `--json` this is `contracts[].pending`.

- A key that is present but whose value has the wrong type, cannot be decoded, appears twice, or
  (for a deadline) is not a plausible unix time makes the contract `incomplete` with the reason,
  never `clean`. So does a firing rule whose candidate key is absent.
- If none of a rule's keys is in the instance storage the contract stays `clean`, and the result
  carries a note: that is normal before a first commit.
- A contract that is `incomplete` for another reason stays `incomplete` although a rule fired.

Every pending report says: this is a signal, not a guarantee. The admin can revert the upgrade, or
the contract can allow an emergency path that applies it before the deadline, and a contract that
exposes no such state in its instance storage gives no notice at all: some protocols upgrade in one
step, and for those `check` can only report the drift after it happened. The Aquarius router also
exposes `get_emergency_mode` and `set_emergency_mode`; whether emergency mode lets `apply_upgrade`
skip the deadline has not been verified. The router has no getter for the pending hash or deadline,
so its instance storage is the only place to read them.

### `diff --pending`

`wasmlock diff --pending [contract-id]` compares the pinned interface with the interface of the
CANDIDATE code of a pending contract: it reads the candidate's code entry by its hash (the code must already be on the ledger by
then; the Aquarius router's new Wasm was uploaded two days before the commit), then parses and
classifies it exactly as `diff` does for live code, with the contract's `uses`, the same formats
(`--format text|json|md`) and the same exit codes (`0` nothing breaking, `1` a breaking or
potentially breaking change, `3` incomplete, `4` usage). `candidateHash` is in the report.

If the contract is not pending the report says so and the exit code is `0`. A contract that already
drifted is incomplete (`3`): the pin no longer holds. A candidate code entry that is missing or
archived, or that does not parse, is incomplete (`3`). A contract that names no rules is a usage
error. With no contract named, the one pending contract is used; with several, one must be named;
with none, nothing is diffed.

### `add --pending` and `update`

`add --pending rule,rule` validates the names, then records them (sorted, once each). If none of a
rule's keys is in the instance storage when `add` runs, it prints a warning (the keys may not exist
before a first commit) and adds the entry all the same. `update` is unchanged except that a
pending contract is not drifted: it is left as it is, listed as unchanged with a note that an
upgrade is pending, and `update` never touches `pending`.

## Adding a contract

`wasmlock add <contract-id>` reads the live instance and its code, including the Wasm bytes, and
writes one lockfile entry. Every field comes from a ledger read: `reach` (and, for an external
reference, the owner's tag entry), `wasmHash`, `codeLedgerHint` and `instanceLedgerHint` (the
`lastModifiedLedgerSeq` of the code and instance entries), `pinnedAt` (the latest ledger of the
read), the interface digest and snapshot, `meta` and `imports`. Nothing is invented.

- `--lockfile` defaults to `wasmlock.json`. If the file does not exist it is created, and
  `--network mainnet|testnet` is then required. For an existing file `--network` must equal the
  file's network.
- `--label` and `--uses a,b` set the integrator's own fields. Each name in `--uses` must be a
  function the live contract exports; one it does not export is a usage error that names it.
- `--no-snapshot` stores the interface digest only. `wasmlock diff` against such a pin reports the
  pinned side unavailable once the code moves, and `update` re-pins it without a classification.
- An id that is already pinned is an error. `--force` replaces the entry whole: `label`, `uses` and
  `pending` are not carried over, pass them again.
- `--dry-run` prints the entry as JSON and writes nothing.

The lockfile is written atomically (a temporary file in the same directory, then a rename), in
canonical form, and only after the whole entry was built and validated.

Exit codes: `0` pinned, `3` the contract could not be read completely (nothing is written), `4`
usage, lockfile or configuration error, or a Stellar Asset Contract, which has no Wasm to pin.

## Updating pins

`wasmlock update [contract-id ...]` handles each named contract, or every contract when none is
named, whose `check` status is drift:

1. It finds the transaction that upgraded the contract (see below).
2. It reads and snapshots the new code and classifies the interface change against the pinned
   snapshot, with the contract's `uses`, exactly as `diff` does.
3. It rewrites the pin: `wasmHash`, `reach` (including the owner entry of an external reference),
   `codeLedgerHint`, `instanceLedgerHint`, `pinnedAt`, `interface`, `meta` and `imports`. `id`,
   `label`, `uses` and `pending` are never touched. A pin that stored the digest only stays
   digest-only.
4. It writes the lockfile atomically, in canonical form, and a report directory (`--report-dir`,
   default `wasmlock-report/`) with `report.json` and `report.md`.

A clean contract is skipped and listed as unchanged. A contract whose check is incomplete is not
updated and is listed with its reason, as is one that became a Stellar Asset Contract. A pin whose
classification is breaking or potentially breaking is still updated, and flagged at the top of the
report: whether the change is acceptable is the pull request's decision, so `update` never exits
`1`. It takes only values read from the ledger, never a hash from an argument. It does not commit,
push or open a pull request, and it runs only when invoked.

If nothing was updated no report is written. With `--dry-run` nothing is written at all and the
console shows what would change. `--format json` prints the report instead of the text summary.

Exit codes: `0` every drifted contract was updated or nothing needed updating, `3` some contract
could not be read completely or cannot be pinned (nothing is written for it; the others are still
updated), `4` usage, lockfile or configuration error (an unknown contract id, a `uses` name the
pinned interface lacks, a network mismatch). A provider failure while locating the upgrade or
reading its authorizers also leaves that contract not updated, exit `3`.

### Locating the upgrade

Using only RPC calls, read-only:

1. `getHealth` gives the retained ledger range. `getEvents` is called with a `system` filter on the
   contract id and the `executable_update` topic, from the oldest retained ledger to the latest,
   following the cursor. The scan makes at most 60 calls of 200 events; if the cap is hit the scan
   is reported incomplete. A 7 day window takes about 14 calls.
2. The upgrade is the last event whose new executable is the live code hash. Its chain is walked
   back through the events, once, to the pinned hash. When several upgrades happened since the pin
   (A to B to C) the whole chain is reported in ledger order and the pin is marked as having
   skipped intermediate versions. If the chain does not lead back to the pinned hash the report
   says so.
3. `getTransaction` for the event's transaction hash. The envelope is hashed and must hash to that
   transaction hash. The report gives the source account, the host function invoked at the top
   level (contract id and function name), the authorization entries (source account credentials,
   or addresses, marking contracts) and the envelope signature count and key hints. The nested call
   path is not reconstructed: only the event's contract id identifies what changed, because an
   upgrade can be nested several contracts deep.
4. For each classic account involved (the transaction source, the operation source and the accounts
   in the authorization entries) the account entry is read with `getLedgerEntries`, and its
   thresholds and signers with weights are reported, labelled "as of the check, not as of the
   upgrade ledger". At most 100 authorization addresses are listed and read; the rest are counted.

When the event is outside the retained window, or no event upgrades to the live hash, the location
is "unavailable", with the reason and the pin's `instanceLedgerHint` and `codeLedgerHint`.
A transaction is never guessed.

Limits, all stated in the report where they apply:

- The public provider keeps about 7 days of events and transactions. An older upgrade is
  unavailable. This version does not fetch older ledgers from the public ledger data lake.
- Signers and thresholds are read when the tool runs, not at the upgrade ledger.
- A CAP-85 owner tag that was repointed emits no event on the contract that references it. For
  that drift the report says "no upgrade event exists for this kind of change" and gives the
  `lastModifiedLedgerSeq` of the owner's tag entry. An instance that switched to or from an
  external reference is reported as unavailable, as this version matches upgrade events to Wasm
  hashes only.
- Event matching reads the `executable_update` event as recorded on mainnet:
  `[Symbol("executable_update"), ["Wasm", old hash], ["Wasm", new hash]]`.

### The report

`report.json` is the whole result, machine readable: per contract the outcome, the live state, the
pin before and after, the classifier's report, the location and its authorizers, and the exit code.
`report.md` is ready to paste as a pull request body. Its sections come in this order:

1. a summary line (the tool proposes, a person decides) and a table of contract, label, old hash to
   new hash, ledger and transaction, with lists of unchanged and not-updated contracts and, when
   anything is breaking or potentially breaking, a warning;
2. warnings (flags, skipped intermediate upgrades, an unavailable location, anything incomplete);
3. the interface diff with its classification, as `diff --format md` prints it;
4. the provenance: the upgrade transaction, who authorized it with signers and thresholds, and the
   chain of upgrades;
5. the lockfile change, before and after, per field;
6. what a spec diff cannot tell you (the statement under "What the report does not say").

The report never says a change is safe.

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

## Untrusted text

The code of a contract is controlled by whoever administers it, and a pinned contract can be
upgraded to any Wasm. Everything read from that code (meta keys and values, names in the spec, host
import names and decoded string values of pending rules) and everything an RPC provider chooses
(error messages, the closing time of a ledger) is untrusted. So are the `label`
and `uses` of a lockfile, which a pull request can edit. The reports are read in terminals and CI
logs and the `update` report is meant to be pasted as a pull request body.

The policy: contract-controlled text is shown only as inert code in markdown and as escaped
printable text in a terminal. Nothing it can write is interpreted as markdown, HTML, a mention, a
link, an image or a control sequence.

- Markdown (`diff --format md`, `report.md`): untrusted text is written only inside an inline code
  span, with a backtick fence longer than any backtick run inside it. GitHub renders no mention,
  link, image or HTML inside a code span. A pipe is written `\|`, so a table keeps its cells, and the
  text holds no newline.
- Terminal and log text (`check`, `diff`, `update` and error messages on stderr): every control
  character (C0, DEL, C1: ESC, CR, NUL and the rest), bidirectional control, zero-width or other
  invisible or format character, line or paragraph separator, spaces other than U+0020, private-use
  or unassigned code point and lone surrogate is written as a visible escape such as `\u{202e}`. A
  literal backslash is written `\\`, so an input cannot forge an escape.
- Both keep at most 2,048 code points of one value and end with a marker such as
  `...[truncated 97952 characters]`.
- The neutralization happens where text is rendered, never in the data. `--json`, `report.json` and
  the structured results hold the exact strings, and the lockfile snapshot and its digest are
  unchanged. A program that renders that JSON itself must neutralize it itself: JSON escapes control
  characters but leaves bidirectional and invisible characters as they are.

What the lockfile stores of a contract's meta is bounded as well, so a hostile contract cannot
bloat the lockfile or a pull request: a key longer than 256 or a value longer than 1,024 code points
is stored truncated, with the same marker; at most 64 meta entries are stored (the keys that record
the toolchain, the source or the build first, then the others in sorted order); and when more
existed one more entry, `wasmlock.meta.dropped`, records how many were left out. The validator holds
a lockfile to these bounds.

## Supply chain

What is published: one npm package, `wasmlock`, whose `dist/cli.js` and `dist/index.js` are
self-contained bundles. It has no runtime dependencies: it declares no `dependencies`, `peerDependencies` or `optionalDependencies`
and has no install scripts, so `npm install wasmlock` adds exactly one package to a project or to a
CI job, and nothing resolved at install time can change what runs. The Stellar SDK and everything it
needs are inlined, not installed.

How the inlined code is pinned: the versions that go into the bundle are the ones `bun.lock` fixes
(the SDK is a development dependency at an exact version, installed with `bun install
--frozen-lockfile` in CI), and they change only through a reviewed pull request, such as the weekly
grouped update of `.github/dependabot.yml`. A bumped dependency changes the code that the next
release runs in users' CI, so it is reviewed as such. `THIRD_PARTY_NOTICES.txt`, in the package,
lists every package that ended up in the bundle with its exact version, license and license text. It
is produced by the build from the bundler's own list of the files it read. The build fails on a
license outside the permissive list in `scripts/allowed-licenses.json`, so a new dependency forces a
decision.

Reproducible build: `bun run build` (Bun 1.3.14) bundles without minification and without source
maps, so the output can be read, and building twice gives byte-identical `dist/cli.js`,
`dist/index.js` and `THIRD_PARTY_NOTICES.txt`. Tests check that, that the bundle imports nothing but
Node.js built-ins, and that the published types do not need the Stellar SDK (they do use the global
`fetch` types, which `@types/node` provides).

Not yet done: publishing with npm provenance, so that a release can be traced to the commit and the
workflow that built it. That belongs to the release process and is not claimed here.

## Development

```
bun install
bun run verify
```

`bun scripts/strip-wasm.ts` writes stripped Wasm fixtures, and `bun scripts/make-fixture-lockfile.ts`
writes the lockfiles and the replay data that let `diff` run offline (see `test/fixtures/README.md`).
`bun scripts/make-hostile-fixture.ts` rebuilds the synthetic hostile contract the tests and the CI
run use.
`bun scripts/record-fixtures.ts` records the RPC fixtures from public mainnet and
`bun scripts/record-upgrades.ts` the upgrade events, transactions and accounts (both opt-in, never
run in CI). `bun scripts/make-pending-fixture.ts` rebuilds the reconstructed pending state. `WASMLOCK_LIVE=1 bun test` also runs the tests that read the real network.

Requires bun for development; the published package runs on Node 22 or newer.

## License

MIT

## Action

The repository is also a GitHub Action (`action.yml` at the root) with two modes. `check` (the
default) installs the tool, checks the lockfile against the live ledger, sets outputs, writes a job
summary and annotations, and fails the job by a policy you choose; it changes nothing. `propose`
does the same check and then, through the GitHub API, opens or updates one pull request per
drifted contract and one issue per contract with a pending upgrade (see "Propose mode"). Neither
mode signs or submits anything to Stellar: the action only reads the ledger.

See [examples/check.yml](examples/check.yml) for a pull request gate with a daily run. Pin the
action to a full commit SHA, as the example does, as you should any action: a tag can be moved, a
commit cannot. Give the workflow `permissions: contents: read` and check out with
`persist-credentials: false`; this action needs nothing more.

```yaml
- uses: LumenWipe/wasmlock@<full commit SHA> # <release version>
  with:
    fail-on: drift
```

### Inputs

All inputs are optional.

| Input | Default | Meaning |
| --- | --- | --- |
| `lockfile` | `wasmlock.json` | Path of the lockfile, relative to `working-directory`. |
| `rules` | empty | Path of a pending-upgrade rules file. Empty means the tool's own lookup applies. |
| `rpc` | empty | URL of the RPC endpoint. Empty means the tool's public default for the network of the lockfile. |
| `rpc-headers` | empty | A JSON object of header names and values, for a provider that needs an API key. Treat it as a secret. |
| `fail-on` | `drift` | Comma separated statuses that fail the job: any of `drift`, `pending`, `incomplete`. Empty fails on none. |
| `version` | the version of this release | The exact npm version of `wasmlock` to run: `1.2.3`, never a range or a tag. |
| `package` | empty | Advanced. A full npm install spec, such as the path of a tarball, that replaces `version`. The self test of this repository uses it. |
| `working-directory` | `.` | Directory the check runs in. |
| `mode` | `check` | `check` reports. `propose` reports and then opens or updates pull requests and issues. |
| `token` | empty | Required in `propose` mode. A GitHub token with the permissions below. Treat it as a secret. |
| `base-branch` | empty | The branch the pull requests target. Empty means the default branch. The checkout must be at its head. |
| `branch-prefix` | `wasmlock/` | Prefix of the branches the action creates. It must match `^[A-Za-z0-9._-]+/$`. |
| `labels` | empty | Comma separated labels for the pull requests it opens. At most 10, 50 characters each. |
| `pr-limit` | `5` | The most open pull requests of the action at once, 0 to 100. |
| `pending-issues` | `true` | `true` opens one issue per contract with a pending upgrade, `false` opens none. |
| `api-url` | `${{ github.api_url }}` | Advanced. The base URL of the GitHub REST API: `https`, or `http` on `127.0.0.1` or `localhost`. The self test of this repository points it at a local fake. |

### Outputs

| Output | Meaning |
| --- | --- |
| `status` | The worst status: drift over pending over incomplete over clean. `error` when the check did not run to completion. |
| `exit-code` | The exit code of the CLI. `4` when an input was refused before the CLI ran. |
| `drift` | Number of contracts with drift. |
| `pending` | Number of contracts with a pending upgrade. |
| `incomplete` | Number of contracts that could not be verified. |
| `clean` | Number of clean contracts. |
| `report` | Path of the JSON report of the CLI, in the runner temp directory. Empty when there is none. It holds the exact strings, so a program that renders it must neutralize them. |
| `pull-requests` | A single-line JSON array of the URLs of the pull requests created or updated by this run. `propose` mode only; `[]` when there are none. |
| `issues` | A single-line JSON array of the URLs of the issues created, updated or closed by this run. `propose` mode only; `[]` when there are none. |

### Propose mode

```yaml
permissions:
  contents: write
  pull-requests: write
  issues: write
steps:
  - uses: actions/checkout@<full commit SHA> # <version>
    with:
      persist-credentials: false
  - uses: LumenWipe/wasmlock@<full commit SHA> # <release version>
    with:
      mode: propose
      token: ${{ secrets.WASMLOCK_TOKEN }}
      fail-on: incomplete
```

See [examples/propose.yml](examples/propose.yml), a scheduled run. The action runs the check
first (outputs, summary, annotations and exit policy are the ones above), then proposes.

For each contract that drifted, it asks the CLI to re-pin it (`wasmlock update <contract>`, which
reads the ledger itself: the action never computes or accepts a hash of its own) on a fresh private
copy of the lockfile of the base branch, so each proposal is computed from the same base and
touches only its own entry. It then opens, or updates, one pull request:

- The branch is `<branch-prefix><network>-<first 8 of the contract id>-<first 8 of the new code hash>`, in lower case.
- The pull request has one commit, with the message `chore(wasmlock): re-pin <first 8 of the id> to <first 8 of the hash>`, no body and no trailers. No author is set, so the identity of the token is used.
- The title is `chore(wasmlock): re-pin <label or short id> to <first 8 of the hash>`. The label, which a pull request could edit, is reduced to letters, digits, spaces, dots, underscores and hyphens, at most 40 characters; if nothing is left, or two contracts would share it, the short id is used.
- The body is a fixed first line (the pull request was proposed by wasmlock and a person decides), the report of `wasmlock update` for the contract as the CLI wrote it, and a fixed last line that names the lockfile. Text a contract controls is only ever inside code spans there, as in the CLI's own report. GitHub refuses a body over 65,536 characters: a longer one is cut at 60,000 on a line boundary, with a visible line that says so.
- The pull request is never a draft, its base is the base branch, and the `labels` are added afterwards. A label that cannot be added is a warning, not a failure.

For each contract with a pending upgrade (when `pending-issues` is `true`), it keeps one open issue
titled `wasmlock: upgrade pending for <label or short id> (<first 8 of the candidate hash>)`
(`unknown` when the check names no single candidate), labelled `wasmlock` (the label is created if
it does not exist; if that fails the action warns and finds the issue by its exact title among
all the issues, open and closed). The body is a fixed paragraph and `wasmlock diff --pending --format md`
for the contract. It is created when missing, its body is edited only when it differs, and it is
closed with a fixed comment when the contract is no longer pending: the upgrade was applied (a
re-pin pull request follows) or reverted.

#### What it does when it meets something

| It finds | It does |
| --- | --- |
| a drifted contract and no pull request for that branch | opens the branch, the commit and the pull request (created) |
| an open pull request whose commits are all its own, with the same files, title and body | nothing at all: not one write (unchanged) |
| the same, with a different lockfile | one new commit on top, through the contents API (no force, no rebase), and the title and body if they differ (updated) |
| the same, with a different title or body only | updates the title or body (updated) |
| an open pull request with a commit that is not its own | leaves the branch and the pull request alone (left alone: a person pushed) |
| a pull request for that branch closed without a merge | nothing: a person rejected this version (ignored) |
| a pull request for that branch that was merged | nothing (ignored) |
| the limit of open pull requests of the action reached | opens no new one and says so (skipped); the existing ones are still updated |
| another open pull request of the same contract and network for another hash, all its commits its own | closes it with a comment that links the new one, and deletes its branch (superseded) |
| the same, with a commit of a person | leaves it and its branch alone and says so |
| a branch of the proposal's name and no pull request | builds on it when all its commits are its own (the end of a run that stopped half way), else leaves it alone |
| a contract the CLI could not update (an incomplete read, a failure locating the upgrade, a Stellar Asset Contract) | opens nothing, writes a warning annotation and a summary line; `fail-on` decides the job |
| a drift that is not a change of the code hash | opens nothing and says so |
| a pending upgrade and an open issue with the title of its candidate | edits the body only if it differs, else nothing (updated or unchanged) |
| a pending upgrade and only a closed issue with that title | nothing: a person closed it, it is not reopened (ignored) |
| a pending upgrade with a candidate hash that has no issue | opens a new issue (created) |
| a contract that is no longer pending (applied or reverted) and an open issue of it | closes it with a fixed comment (closed) |
| a call to the API that fails | reports that contract as failed and goes on with the others; the job fails once they are done |

A commit is "its own" only when its whole message is `chore(wasmlock): re-pin <8 characters> to
<8 hex characters>`. Anything else, a merge commit from the "update branch" button included, is a
person's.

#### The state model

The action keeps no state of its own, as Renovate does not. The state is the branch: one per
contract and code hash. Closing a pull request without merging it means "ignore this version";
the next version has another branch and is proposed. Merging it changes the base lockfile, so the
contract is no longer drifted at the next check. Re-opening a closed pull request asks for it again.
The same holds for issues, keyed on the candidate hash: an issue a person closed is not reopened,
and a different candidate hash is a new issue. A candidate hash cannot become pending again after
it was applied, so an issue the action closed itself blocks nothing.

Limitation: an issue of a contract that was removed from the lockfile, or whose label changed, is
not closed, because the title is the key. An open issue of an older candidate stays open until the
contract is no longer pending.

#### Permissions and what it never does

The workflow needs `contents: write` (a branch and a commit through the contents API),
`pull-requests: write` and `issues: write`, and nothing more. The action:

- never merges, approves or enables auto-merge;
- never force-pushes, rebases or rewrites history, and never runs git (the checkout can use `persist-credentials: false`; the token is not written to `.git/config` or any file);
- never edits or deletes a branch that holds a commit of a person;
- never accepts a hash it did not read from the ledger (the CLI's `update` reads it);
- never signs or submits anything to Stellar.

#### The token

The token is used only for calls to the GitHub API, in an `Authorization` header. It is masked in
the log before any other step runs, never given to the CLI, never put on a command line or in a
URL, never written to a file, and an error message that would hold it shows `***`.

Pull requests created with the default `GITHUB_TOKEN` do not start other workflows, and since
June 2026 the runs they would start wait for approval. For the checks of your repository to run on
these pull requests, pass the token of a GitHub App or a personal access token with the scopes
above. A repository setting (Settings, Actions, General, "Allow GitHub Actions to create and
approve pull requests") must also allow Actions to create pull requests.

#### Limits

| Limit | Value |
| --- | --- |
| drifted contracts proposed per run, and pending contracts reported per run | the first 50 of each; the rest wait for the next run, and the summary says how many |
| open pull requests | `pr-limit` (5) |
| a list read from the API (pull requests, issues) | 10 pages of 100; a cut list is said in the summary |
| commits of a branch read to tell who wrote them | 300; a branch with more is treated as a person's |
| a response of the API | 8 MiB |
| a call | 30 seconds, and one retry after a server error, a network error or a rate limit that asks for at most 30 seconds |
| a run of the CLI | 5 minutes |
| a description | 60,000 characters |

The ledger number in the report changes with every run. A body that differs from the one on GitHub
only in the ledger number of its network line is not a change, so a run with nothing new writes
nothing.

### Exit policy

The step fails when the CLI exits `4` (usage, lockfile or configuration error), whatever `fail-on`
says; when the output of the CLI cannot be parsed, or is larger than 8 MiB; or when a status named
in `fail-on` is present in at least one contract. Otherwise it passes.

| Status of a contract | Fails the job when `fail-on` contains | Annotation |
| --- | --- | --- |
| `drift` | `drift` (the default) | error if it fails the job, otherwise warning |
| `pending` | `pending` | error if it fails the job, otherwise warning |
| `incomplete` | `incomplete` | error if it fails the job, otherwise warning |
| `clean` | never | none |

`incomplete` never reads as clean. Under the default `fail-on` it does not fail the job, but it is
in the summary, in the `incomplete` output and in a warning annotation, so a skipped check is
visible. Add `incomplete` to `fail-on` to make it fail. GitHub shows at most 10 annotations of
each level per step, so the tenth says how many more there are; the summary lists the first 200
contracts that are not clean and says how many it left out.

In `propose` mode the default of `fail-on` is still `drift`, so a run that finds a drift fails
even though it opened the pull request for it. A scheduled `propose` run normally sets
`fail-on: incomplete`, because a drift is handled by the pull request and only a check that could
not be completed needs attention. The job also fails when a proposal for a contract fails (an API
error, a failure of the CLI), after the other contracts have been handled, and when the propose
step cannot start (a refused input, a checkout that is not at the head of the base branch). A
contract the CLI could not update is a warning, and `fail-on` decides, as for any status.

### Security notes

These apply to both modes. The ones that belong to `propose` are listed after them.

- No input reaches a shell. Every input is passed to a script through the environment, none through
  a `${{ }}` expression inside a script, and the CLI is started without a shell with the values as
  plain arguments written `--lockfile=<value>`, so a value cannot become another option. A value
  with a control character is refused. `version` must be an exact version, and `package` may not
  start with a dash.
- Text that a contract or an RPC provider controls can reach the log. The runner treats a line that
  starts with `::` as a workflow command, so everything the CLI prints is written between
  `::stop-commands::<random token>` and the token that resumes commands, with a fresh token for
  every run. Annotations are built only from words of the tool, contract ids that are valid
  addresses, statuses, hashes and counts, and are escaped as the runner requires. A label, a reason
  or a decoded value never enters one.
- The job summary writes every string that is not an id, a hash, a status or a number through the
  same code that renders reports (see "Untrusted text"), so it appears only inside a code span. The
  text report in the log is the CLI's report with control and bidirectional characters written as
  visible escapes.
- Outputs are written with the `GITHUB_OUTPUT` file protocol: single-line values only (counts, a
  status, a path).
- `rpc-headers` is a secret. Pass it from a secret store, never as a literal in a workflow. It is
  masked in the log before any other step runs, each value inside the JSON object as well as the
  whole text. It reaches only the process of the CLI, through `WASMLOCK_RPC_HEADERS`; it is never
  put on a command line, printed, or written to a file.
- The tool is installed from npm at run time into the runner temp directory, at the exact version
  you give, with `npm install --ignore-scripts`. The package has no runtime dependencies and no
  install scripts, so the install adds exactly one package and runs none of its code; the third
  party code it contains was fixed when it was built (see "Supply chain"). The installed package is
  the one that renders the text, so the glue and the CLI neutralize with the same code.
- In `propose` mode the token is used by the REST client of the action and by nothing else: it is
  not in the environment or on the command line of the CLI, in any URL, log line, annotation,
  summary, output or file. It is masked before any step runs. The client sends it only in an
  `Authorization` header, does not follow a redirect, accepts an `api-url` that is `https` (or
  `http` on `127.0.0.1` or `localhost`), and treats every answer as untrusted: the fields it reads
  are checked, a response is bounded to 8 MiB, a list is read 10 pages deep at most, and an error
  message is reduced to one printable line of at most 200 characters, with the token written as
  `***`. A link in the summary or an output comes only from a URL of the answer that is `https` on
  the host of the API or of the server.
- In `propose` mode a text that a contract controls reaches a title, a body or a commit only as the
  CLI wrote it (inside code spans) or reduced to letters, digits, spaces, dots, underscores and
  hyphens. Annotations are built from fixed words and validated ids only. The workflow never needs
  `pull_request_target`, and the action does not use it.
- A run refuses to propose when the checkout is not at the head of the base branch or when the
  lockfile of the working tree differs from the one at that head, and it refuses a lockfile path
  that leaves the workspace or goes through a symbolic link. The path of the lockfile in the
  repository may hold only letters, digits and `. _ @ + - /`.
- Limits: at most 8 MiB is read from the CLI (more is cut and fails the step), 200 contracts are
  listed in the summary, each line of the summary is at most 2 KiB and the summary is kept under
  512 KiB.

### What was tested

The glue (`action/`) is tested against the built CLI and the offline replay server, and against a
stand-in CLI for output that a real one does not produce. `action.yml` is parsed by a test that
checks that no script holds an expression, that every `uses` is pinned to a full SHA with a version
comment, that the token reaches only the masking step and the glue, and that the inputs, outputs
and the default of `version` match this file and `package.json`. A job of the CI of this repository
runs the action itself (`uses: ./`) on an Ubuntu runner against the replay server. Only that
platform is exercised.

`propose` mode is tested against a stateful fake of the GitHub REST API that lives in
`test/support/github-fake.ts`: repository, refs, contents, compare, pulls, issues, labels and
comments, with pagination and `Link` headers and injected errors, rate limits and server errors.
The tests cover every row of the behavior table above, the second run that makes no write, the
limit, superseding, two contracts computed from one base, a pending issue created, left alone and
closed, the retry and rate limit rules, the caps, the cut of a long body, the token appearing
nowhere, and a hostile contract. The self test of the CI runs the composite action in `propose`
mode against the same fake, asserts that exactly one pull request is created, and runs it again
and asserts that it writes nothing.

**The glue has never been run against the real GitHub API.** The tests and the CI never call it.
The shape of the requests and answers is taken from its documentation, and the fake is only as
faithful as that reading; a first run on a repository that can be thrown away is the real test.
