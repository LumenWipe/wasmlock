# Commands

This page covers every command of the `wasmlock` CLI: its options, the environment variables it
reads, its exit codes and its output formats. `wasmlock --help` prints a short form of the same
information. The pending-upgrade rules are in [rules.md](rules.md), the lockfile in
[lockfile.md](lockfile.md), and the threat model behind the output rules in
[security-model.md](security-model.md).

## Synopsis

```
wasmlock --version | -V
wasmlock validate [file]
wasmlock check [--lockfile <path>] [--network <name>] [--rpc <url>] [--rules <path>] [--json]
               [--timeout <ms>]
wasmlock diff <contract-id> [--lockfile <path>] [--rpc <url>] [--network <name>] [--rules <path>]
              [--format text|json|md] [--uses a,b] [--timeout <ms>]
wasmlock diff --pending [contract-id] [same options]
wasmlock add <contract-id> [<contract-id> ...] [--from <file>] [--lockfile <path>] [--network <name>]
             [--rpc <url>] [--label <text>] [--uses a,b] [--pending rule,rule] [--rules <path>]
             [--no-snapshot] [--force] [--all-or-nothing] [--dry-run] [--timeout <ms>]
wasmlock add --from <file> [same options]
wasmlock update [contract-id ...] [--lockfile <path>] [--network <name>] [--rpc <url>]
                [--rules <path>] [--report-dir <path>] [--dry-run] [--format text|json]
                [--timeout <ms>]
```

Every command except `validate` reads the live ledger through a Stellar RPC endpoint and nothing
else. No command holds a key, signs or submits a transaction.

## Options

All commands that read the ledger accept `--lockfile`, `--network`, `--rpc`, `--rules` and
`--timeout`. `--lockfile` defaults to `wasmlock.json`. `--network` is `mainnet` or `testnet`.
`--rules` is the path of a rules file (see [rules.md](rules.md)).

| Option | Commands | Meaning |
| --- | --- | --- |
| `--version`, `-V` | none: used alone | Print the version of `wasmlock` on one line and exit `0`. The version is the one in `package.json` when the package was built. |
| `--lockfile <path>` | `check`, `diff`, `add`, `update` | The lockfile. `add` creates it when it does not exist. |
| `--network <name>` | `check`, `diff`, `add`, `update` | Fail unless the lockfile is for this network. `add` needs it to create a lockfile. |
| `--rpc <url>` | `check`, `diff`, `add`, `update` | The RPC endpoint. See "Endpoint" below. |
| `--rules <path>` | `check`, `diff`, `add`, `update` | The pending-upgrade rules file. The default is `wasmlock.rules.json` next to the lockfile, when it exists. A file named here must exist. |
| `--timeout <ms>` | `check`, `diff`, `add`, `update` | Per-request timeout, a whole number from 1 to 120000. The default is 10000. |
| `--json` | `check` | Print the report as JSON. |
| `--format <format>` | `diff`: `text`, `json` or `md`. `update`: `text` or `json`. | The output format. The default is `text`. |
| `--uses <a,b,...>` | `diff`, `add` | The functions you call. For `diff` it replaces the lockfile's `uses` for one run. |
| `--pending` | `diff` | Diff against the candidate code of a pending upgrade. The contract is optional when exactly one contract of the lockfile is pending. |
| `--pending <a,b,...>` | `add` | Pending-upgrade rule names to record for the contract. |
| `--from <file>` | `add` | Read contract addresses from a file, one per line, with an optional label after the address. See [`add`](#add). |
| `--label <text>` | `add` | A name for the contract. For one address only: with several addresses or `--from`, write the label after the address in the file. |
| `--no-snapshot` | `add` | Store the interface digest only. |
| `--force` | `add` | Replace an existing entry. |
| `--all-or-nothing` | `add` | With several contracts, write nothing unless every one of them was pinned or replaced. |
| `--dry-run` | `add`, `update` | Write nothing and print what would change. |
| `--report-dir <path>` | `update` | Where `report.json` and `report.md` go. The default is `wasmlock-report/`. |

## Environment variables

| Variable | Read by | Meaning |
| --- | --- | --- |
| `WASMLOCK_RPC_URL` | `check`, `diff`, `add`, `update` | The RPC endpoint, used when `--rpc` is not given. |
| `WASMLOCK_RPC_HEADERS` | `check`, `diff`, `add`, `update` | A JSON object of HTTP header names to string values, for a provider that needs an API key, such as `{"x-api-key":"..."}`. Treat it as a secret. It is never echoed. |

The variables the GitHub Action sets for its own scripts are listed in [action.md](action.md).

## Exit codes

| Code | `check` | `diff` | `add` | `update` | `validate` |
| --- | --- | --- | --- | --- | --- |
| `0` | all clean | nothing breaking | pinned (several contracts: every one pinned or replaced) | every drifted contract was updated, or nothing needed updating | the lockfile is well formed |
| `1` | any drift | a breaking or potentially breaking change | never | never | never |
| `2` | pending: an upgrade is announced and not applied yet | never | never | never | never |
| `3` | incomplete, with no drift and nothing pending | incomplete: nothing could be compared | the contract could not be read completely, nothing is written (several contracts: any one was not pinned, the others are still written) | a contract could not be read completely or cannot be pinned | never |
| `4` | usage, lockfile or configuration error | the same | the same, or a Stellar Asset Contract (several contracts: a bad address or a bad line of the file) | the same | the lockfile is not valid, or the file cannot be read |

For `check`, when statuses are mixed, drift wins over pending, and pending wins over incomplete.
`incomplete` is never `0`: a contract that could not be verified is not reported as clean.
`wasmlock` with no command, `--help` or `-h` prints the help and exits `0`. `--version` or `-V`
prints the version and exits `0`. An unknown command
prints the help to stderr and exits `4`.

## `validate`

`wasmlock validate [file]` parses a lockfile (default `wasmlock.json`), checks every rule of the
format described in [lockfile.md](lockfile.md), and prints `ok: <n> contract(s) on <network>`. It
reads no network.

## `check`

`check` reads the live ledger and reports, per contract:

- `clean`: the live code hash and the way the instance reaches its code match the pin. For an
  external reference, the owner and tag match and the owner's tag entry still holds the pinned hash.
- `drift`: the hash differs, the reach kind changed (Wasm, external reference or Stellar Asset
  Contract), the external owner or tag changed, or the owner's tag entry was repointed. The old and
  new values are reported.
- `incomplete`: the provider did not answer, an entry is missing or has expired, the
  executable is not understood, or the answer is malformed. A contract that no longer exists is
  incomplete, never clean.
- `pending`: the contract names pending-upgrade rules, one of them fired, and the pin still holds
  (the live code is the pinned code). See [rules.md](rules.md).


Text output lists drift first, then pending. `--json` prints every contract with its status, old
and new values, the ledger entries read and a `summary`.

### Archived entries

An entry that was evicted to the archive is still returned by the RPC, with its data and a
`liveUntilLedgerSeq` of `0`. `wasmlock` reads that data and uses it, because an archived contract
cannot run or be upgraded until its entries are restored, so its code hash cannot
change silently (see [security-model.md](security-model.md#archived-entries)). The status is not
changed by it: a contract whose hash matches is `clean` and the exit code is unchanged. The
contract is reported as archived in every format:

- text: a line `archived: ...` under the status line of the contract;
- `--json`: `"archived": true` on the contract (`false` for a contract that was live, and for one
  that was not read), next to the `liveUntilLedgerSeq` of each entry read, which is `0`;
- the Action: the `archived` output and a list in the job summary (see [action.md](action.md)).

This holds for a contract pinned while it was live and archived now, and for one pinned while it
was archived (the entry then has `archivedWhenPinned`, see [lockfile.md](lockfile.md)). If the
contract is restored and upgraded, its hash changes and `check` reports drift as usual.

An entry the RPC does not return at all is not an archived entry: it is `incomplete`, exit `3`, as
before. So is an entry that has a `liveUntilLedgerSeq` above `0` that is below the ledger that was
read: the message prints the numbers it read, `expired at ledger N (read at ledger M)`, and never a
ledger it did not read. `0` is never printed as a ledger.

Exit codes: `0` all clean, `1` any drift, `2` pending (an upgrade is announced and not applied yet),
`3` incomplete with no drift, `4` usage, lockfile or configuration error. When mixed, drift wins over
pending over incomplete.

`check` is read-only: it calls `getNetwork`, `getLatestLedger` and `getLedgerEntries`, holds no
keys and submits nothing. It reads the instance, code and owner entries in batches of up to 200
keys, so a check costs a few calls however many contracts the lockfile holds.

## `diff`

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
means the diff could not be made: a read did not answer, the code entry is missing or has expired,
the code the provider returned does not hash to the requested hash (a code hash is the SHA-256 of
the Wasm bytes, which are checked before they are parsed), the Wasm does not parse or is above the
1 MiB cap, the spec does not decode, or the live code has no `contractspecv0`. It is never reported as "no changes".
Code that is archived is read like code that is live (see [Archived entries](#archived-entries)).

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

## `add`

`wasmlock add <contract-id>` reads the live instance and its code, including the Wasm bytes, and
writes one lockfile entry. Every field comes from a ledger read: `reach` (and, for an external
reference, the owner's tag entry), `wasmHash`, `codeLedgerHint` and `instanceLedgerHint` (the
`lastModifiedLedgerSeq` of the code and instance entries), `pinnedAt` (the latest ledger of the
read), the interface digest and snapshot, `meta` and `imports`. Nothing is invented. The Wasm
bytes are hashed and compared with the code hash before they are parsed: bytes that do not hash to
it are `incomplete`, and nothing is written.

- `--lockfile` defaults to `wasmlock.json`. If the file does not exist it is created, and
  `--network mainnet|testnet` is then required. For an existing file `--network` must equal the
  file's network.
- `--label` and `--uses a,b` set the integrator's own fields. Each name in `--uses` must be a
  function the live contract exports; one it does not export is a usage error that names it.
- `--no-snapshot` stores the interface digest only. `wasmlock diff` against such a pin reports the
  pinned side unavailable once the code moves, and `update` re-pins it without a classification.
- An id that is already pinned is an error. `--force` replaces the entry whole: `label`, `uses` and
  `pending` are not carried over, pass them again.
- `--dry-run` prints the entry as JSON and writes nothing. (With several contracts it prints one line each, see below.)
- An instance or a code entry that is archived is read and pinned like a live one, and the entry
  then records `"archivedWhenPinned": true`. A live contract has no such field.

The lockfile is written atomically (a temporary file in the same directory, then a rename), in
canonical form, and only after the whole entry was built and validated. The canonical form stores
each interface snapshot once, in the top-level `snapshots` table, so a write also migrates a file
in the older form that kept a copy in every entry (see [lockfile.md](lockfile.md#legacy-form-and-migration)).

Exit codes: `0` pinned, `3` the contract could not be read completely, including a code entry whose
bytes do not hash to its hash (nothing is written), `4`
usage, lockfile or configuration error, or a Stellar Asset Contract, which has no Wasm to pin.

### Several contracts

`wasmlock add <id> <id> ...` and `wasmlock add --from <file>` pin many contracts in one run. The
two forms can be mixed: the arguments come first, then the file. A run is one RPC session: one
network passphrase check, then the instances and the code entries read in batches of up to 200
keys, one batch after the other (nothing runs in parallel, so the provider's rate limit and the
one retry of a request are respected, and the run takes a few requests however many contracts it
holds). It reads the lockfile once and writes it once, atomically, at the end. At most 1000
contracts are taken in one run.

`--uses`, `--pending`, `--rules`, `--no-snapshot`, `--force`, `--dry-run` and `--timeout` apply to
every contract of the run. `--label` names one contract, so with several addresses or `--from` it
is a usage error: put the label in the file. `--all-or-nothing` is for runs of several contracts.

**The file.** Plain UTF-8 text of at most 256 KiB, one contract per line:

```text
# the registry of the protocol
CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK aquarius router
CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4
```

The address comes first. After whitespace, the rest of the line is the label (optional, at most
100 characters, spaces inside it are kept). Blank lines and lines whose first character after
spaces is `#` are ignored; a `#` after the address belongs to the label. A line is at most 512
bytes. The file is untrusted text: a label may not hold a control, bidirectional, invisible,
private-use or unassigned character, and every value that a message quotes is escaped and cut
short (see [security-model.md](security-model.md)).

**Checked before any network call (exit `4`, nothing read or written).** Every address must be a
well-formed contract address, every label and line must meet the rules above, and no address may
appear twice, in the arguments and the file together. Every problem is listed, not only the first,
each with its place (`argument 2`, `--from line 7`); a duplicate names both places. A file that is
missing, is not a regular file, is too large, is not UTF-8 or lists no address is also exit `4`.

**Output.** One line per contract, in the order given, then a summary line. A contract that fails
never hides the others:

```text
added CBQD...6QUK (aquarius router): code hash 2f8e...3107, 78 functions
skipped CARV...BDDC4: already in the lockfile, use --force to replace its entry
failed CAAA...D2KM (ghost): the contract instance does not exist on the ledger
3 contracts: 1 pinned, 0 replaced, 1 skipped, 1 failed; wrote wasmlock.json
```

(Addresses and hashes are shortened here; the real lines hold them in full.) The verb is `added`,
`replaced` (an existing entry replaced under `--force`), `skipped` (already in the lockfile and no
`--force`, nothing is read for it) or `failed` (with its reasons: the contract could not be read
completely, it is a Stellar Asset Contract, or a name in `--uses` is not a function it exports).
Under `--dry-run`, and when `--all-or-nothing` stops the write, a contract that was read well is
`would add` or `would replace`. Notes and warnings go to stderr.

**Exit codes.** `0` only when every contract was pinned or replaced. `3` when any was not (`skipped`
and `failed` both count): the contracts that were pinned or replaced are still written, in one
write, unless `--all-or-nothing` is given, in which case nothing is written. `4` for a usage
error, including a bad address or line (above), a network mismatch, or a lockfile that is not
valid. `--dry-run` writes nothing, not even a new lockfile, and exits as the same run would.

One address given alone (`wasmlock add <id>`) keeps the output and the exit codes described above.

## `update`

`wasmlock update [contract-id ...]` handles each named contract, or every contract when none is
named, whose `check` status is drift:

1. It finds the transaction that upgraded the contract (see below).
2. It reads and snapshots the new code and classifies the interface change against the pinned
   snapshot, with the contract's `uses`, exactly as `diff` does. The bytes are hashed and compared
   with the code hash before they are parsed; bytes that do not hash to it leave the contract not
   updated, exit `3`.
3. It rewrites the pin: `wasmHash`, `reach` (including the owner entry of an external reference),
   `codeLedgerHint`, `instanceLedgerHint`, `pinnedAt`, `interface`, `meta`, `imports` and
   `archivedWhenPinned` (set when the new code or instance is archived, dropped when it is live). `id`,
   `label`, `uses` and `pending` are never touched. A pin that stored the digest only stays
   digest-only.
4. It writes the lockfile atomically, in canonical form (which also migrates a file in the older
   inline-snapshot form, and drops a snapshot no entry uses any more), and a report directory (`--report-dir`,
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
   is reported incomplete. A provider scans at most 10000 ledgers per call, so a 7 day window
   (about 121000 ledgers) takes 13 calls, however few events match.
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
6. what a spec diff cannot tell you (the statement under "What the report does not say" in the `diff` section).

The report never says a change is safe.

## Endpoint

The RPC endpoint is chosen by, in order: `--rpc`, the `WASMLOCK_RPC_URL` environment variable, the
keyless public default for the lockfile's network (`https://mainnet.sorobanrpc.com`,
`https://soroban-testnet.stellar.org`). It is never read from the lockfile, so a pull request
cannot redirect the tool. Endpoints must be https (http only for `localhost`, `127.0.0.1` and `[::1]`) and must not carry
credentials in the URL. A provider that needs a key can be given headers with
`WASMLOCK_RPC_HEADERS`, a JSON object of strings such as `{"x-api-key":"..."}`. At start every command that reads the
ledger asks the endpoint for its network passphrase and exits `4` if it does not match the lockfile.

Requests time out after `--timeout` milliseconds (default 10000, at most 120000). A 429 or a connection failure is
retried once, waiting for `Retry-After` when it is at most 10 seconds.
