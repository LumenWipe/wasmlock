# Security model

This page covers what `wasmlock` trusts, what an attacker who controls a pinned contract or an RPC
provider can and cannot do through it, each mitigation with the test that proves it, and what is
out of scope. The commands are in [commands.md](commands.md), the Action in [action.md](action.md),
the published package in [supply-chain.md](supply-chain.md). To report a vulnerability see
[../SECURITY.md](../SECURITY.md).

## What the tool is for

`wasmlock` is a read-only observer. It reads the ledger through an RPC endpoint, compares what it
reads with a lockfile that a person committed, and writes reports and a proposed lockfile change.
It holds no key, signs nothing and submits nothing. It never accepts a code hash by itself: `update`
and the Action's `propose` mode only write values they read from the ledger, and a person merges
the result.

## What is trusted

| Party | What the tool takes from it |
| --- | --- |
| The person who runs the tool and reviews the lockfile | Which contracts to pin, `uses`, and which rules apply. The decision to accept a re-pin. |
| The code of `wasmlock` and, for the Action, the version you name | That it does what this documentation says. See [supply-chain.md](supply-chain.md). |
| The RPC provider | The truth of its answers about the ledger, except the code bytes: instance entries, events, transactions, account signers, ledger numbers and the close time are taken as the provider states them, because the tool has no light client and cannot prove them (only the network passphrase and the hash of a transaction envelope are checked). The code bytes of a code entry are not taken on trust: `diff`, `diff --pending`, `update` and `add` hash them and compare the hash with the one they were requested under before parsing. `check` does not read the bytes. |
| The runner and the GitHub API, for the Action | The environment the Action is given and the answers of the API, which it validates and bounds. |

Everything else is untrusted: the code of a pinned contract and everything decoded from it, the text
an RPC provider chooses (error messages, the close time of a ledger), and the fields of the
lockfile that a pull request can edit (`label`, `uses`).

## What an attacker controls

An attacker who administers a pinned contract controls the next Wasm the contract runs, and so the
meta, the spec, the import names and the storage values the tool decodes. Through the tool they can
try to:

- inject text into a terminal, a CI log, a pull request body or an issue (escape sequences,
  bidirectional characters, markdown, mentions, links, HTML, workflow commands);
- bloat the lockfile, a report or a pull request with very large or very many strings;
- crash or stall the parser with a malformed or oversized module;
- make the tool report "no change" while the contract changed behavior.

An attacker who controls the RPC provider, or sits between the tool and it, can additionally:

- report any ledger state: hide a drift, invent one, or report an entry as missing so the contract
  is `incomplete`;
- answer slowly, or with oversized or malformed bodies;
- redirect a request to another host, if the tool followed redirects;
- send error messages with hostile text.

An attacker who can edit the lockfile in a pull request controls `label`, `uses`, `pending` and
the pinned values, but not where the tool connects.

## Mitigations and the tests that prove them

| Threat | Mitigation | Test |
| --- | --- | --- |
| A pull request redirects the tool | The endpoint is never read from the lockfile or the rules file: only `--rpc`, `WASMLOCK_RPC_URL` or the public default. A lockfile or rules field that carries an endpoint, a path or code is refused as an unknown field. | `test/config.test.ts`, `test/check.test.ts`, `test/rules.test.ts` |
| A malicious endpoint or a cleartext link | Endpoints must be https (http only on loopback) and may not carry credentials in the URL. | `test/config.test.ts` |
| A redirect carries the request headers to another host | A redirect is never followed. | `test/rpc.test.ts` |
| A provider for another network | The passphrase the endpoint reports must match the lockfile, or nothing is read. | `test/check.test.ts`, `test/cli.test.ts` |
| A hung or flooding provider | Per-request timeout, one retry at most, bounded `Retry-After`, at most 200 keys per call, bounded scans. | `test/rpc.test.ts`, `test/upgrade.test.ts` |
| The tool changes something on the network | The transport has read methods only, and the source names no write method. The tool holds no key. | `test/docs.test.ts` |
| A malformed or huge Wasm | The Wasm reader checks every bound, caps a module at 1 MiB and fails with a typed error; it never raises an untyped one. | `test/wasm.test.ts`, `test/spec.test.ts` |
| Hostile text in a terminal or log | Every control, bidirectional, invisible, private-use or unassigned character is written as a visible escape; one value is cut at 2,048 code points. | `test/untrusted.test.ts`, `test/hostile-cli.test.ts` |
| Hostile text in markdown | Untrusted text is written only inside an inline code span with a long enough fence; a pipe is written `\|`. | `test/untrusted.test.ts`, `test/hostile-reports.test.ts` |
| A formatter that forgets to neutralize | A test fails when a formatter interpolates a message or a reason as it is. | `test/untrusted-usage.test.ts` |
| Hostile text in the address file of `add --from` | The file is read only up to 256 KiB, as UTF-8, and a line only up to 512 bytes; a label may not hold a control, bidirectional, invisible, private-use or unassigned character; a value a message quotes is escaped and cut at 60 characters; labels are shown through the terminal escaping. | `test/add-targets.test.ts`, `test/add-many-cli.test.ts` |
| A contract bloats the lockfile | Meta keys, values and entries are bounded when stored, and the validator holds a file to the same bounds. The snapshot table holds at most one snapshot per contract, checked before any is read, and every snapshot is held to the digest of its key, so a pull request cannot slip in a snapshot that does not match the pin, or one no contract uses. | `test/meta-caps.test.ts`, `test/lockfile.test.ts`, `test/shared-snapshots.test.ts` |
| A crafted rule runs code or reads the network | A rule is data with no script, expression or target; its size, its number of keys and the file size are capped. | `test/rules.test.ts`, `test/rules-schema.test.ts` |
| A pending deadline is judged by a wrong clock | Deadlines are compared with the close time of the latest ledger, never with the machine clock. | `test/pending.test.ts` |
| A half-written lockfile | The lockfile and the report are written to a temporary file and renamed; when the report cannot be written the lockfile is left as it was. | `test/atomic.test.ts`, `test/update-cli.test.ts` |
| An upgrade transaction that is not the one reported | The envelope the provider returns must hash to the transaction hash that the event names. | `test/upgrade.test.ts` |
| An unreadable state reported as clean | A missing, expired or malformed entry is `incomplete`, which is never exit `0`. | `test/check.test.ts`, `test/pending.test.ts` |
| An input becomes a shell command (Action) | No input reaches a shell or an expression inside a script; the CLI starts without a shell and each value is one argument. | `test/action-yml.test.ts`, `test/action-glue.test.ts` |
| Hostile text becomes a workflow command (Action) | The output of the CLI is written between `::stop-commands::` and its token, and annotations are built from fixed words, ids, statuses, hashes and counts. | `test/action-glue.test.ts` |
| The token leaks (Action) | The token is masked first, reaches only the API client in an `Authorization` header, is never given to the CLI and appears as `***` in errors. | `test/action-propose-safety.test.ts`, `test/action-github.test.ts`, `test/action-yml.test.ts` |
| The Action rewrites a person's work | It never force-pushes, rebases, merges or runs git, and leaves any branch that holds a commit of a person alone. | `test/action-propose.test.ts`, `test/action-propose-safety.test.ts` |
| A hostile API answer (Action) | Every response is validated and bounded, lists are read a fixed number of pages deep, a redirect is not followed. | `test/action-github.test.ts` |
| A dependency changes what runs | The package has no runtime dependency, the inlined code is fixed by `bun.lock`, and the notices are generated. | `test/supply-chain.test.ts`, `test/bundle.test.ts` |

## Untrusted text

The code of a contract is controlled by whoever administers it, and a pinned contract can be
upgraded to any Wasm. Everything read from that code (meta keys and values, names in the spec, host
import names and decoded string values of pending rules) and everything an RPC provider chooses
(error messages, the closing time of a ledger) is untrusted. So are the `label` and `uses` of a
lockfile, which a pull request can edit. The reports are read in terminals and CI logs and the
`update` report is meant to be pasted as a pull request body.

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

What the lockfile stores of a contract's meta is bounded as well, see
[lockfile.md](lockfile.md#bounds-on-contract-text).

## Archived entries

A Soroban entry that outlives its time to live is evicted to the archive. The RPC still returns an
archived entry with its data, and reports its `liveUntilLedgerSeq` as `0`. `wasmlock` reads that
data and uses it: `add` pins it, `check`, `diff` and `update` compare with it, and `check` reports
the contract as archived (`archived: true`) without changing its status or the exit code.

Why this is safe. An archived contract cannot run, and nothing can upgrade it, until its entries
are restored. So the hash read from archived data is as stable as the hash of a live contract
nobody touches. The restore can be part of the same transaction that uses or upgrades the
contract, so a restore is not a separate event to watch for. What protects the pin is that any
change of the code hash shows as drift on the next check, whether the contract was archived or not.

What is not covered:

- **A pending restore is not visible.** From an archived read you cannot tell whether a restore
  is about to happen, or when one last did. A contract can be restored and upgraded between two
  checks; `check` then reports drift, but not before it happens.
- **It says nothing about when it will be restored.** `archived` is a fact about the ledger when it
  was read, not a promise. A contract that is archived now can be live at the next check.
- **Instance storage is as it was when the entry was evicted.** Pending-upgrade rules read it, so
  for an archived instance they see the last state before eviction, which cannot change until a
  restore.
- **The provider is trusted as before.** It could return stale data for an entry it says is
  archived, or claim an entry is archived when it is live. The limits on a provider that lies, below,
  apply to the archive as they do to the rest of the ledger.
- **An entry the RPC does not return is not an archived entry.** It is `incomplete`. So is an entry
  with a `liveUntilLedgerSeq` above `0` that is behind the ledger that was read: the tool does not
  decide what that means, and prints the numbers it read.

## Limits, stated plainly

These are things the tool cannot do or does not do. A review that relies on `wasmlock` must account
for them.

- **The spec is self-declared.** The interface the tool compares comes from the `contractspecv0`
  section of the Wasm. Nothing enforces it against the exports the module really has or against
  what the functions do. A contract can keep its spec and change its behavior. "No breaking
  interface change" is not "safe to re-pin", and every report says so.
- **No behavior analysis.** The tool does not run, simulate or analyze contract code. It says
  nothing about authorization requirements, storage layout or migration, fees and resource use,
  arithmetic or pricing logic, timelocks or who holds admin rights.
- **Signers and thresholds are read at check time.** The `update` report lists the signers and
  thresholds of the accounts that authorized an upgrade as they are when the tool runs, not as they
  were at the upgrade ledger.
- **Events live seven days on a public RPC.** The location of an upgrade comes from events and
  transactions, which the public provider retains for about seven days. An older upgrade is reported
  as unavailable. A transaction is never guessed.
- **A provider can still lie about everything but the code bytes.** The tool checks the network
  passphrase, that a transaction envelope hashes to its transaction hash, and that a code entry
  carries the hash it was requested by. It also verifies the Wasm bytes: a code hash is the SHA-256
  of the bytes, so `diff`, `diff --pending`, `update` and `add` hash the bytes of a code entry
  before they parse them, and bytes that do not hash to the requested hash end as `incomplete`
  (exit `3`), are never parsed, and are never written to a lockfile or a report. `check` compares
  hashes only and does not read the bytes. A provider can
  still withhold an entry, or lie about instance storage (which the pending-upgrade rules read),
  events, the signers and thresholds of an account, and the ledger numbers and close time, because
  the tool has no light client and cannot prove ledger state. The hash it is asked to fetch is
  trusted only as far as the instance entry that names it. Use an endpoint you trust, or run your
  own.
- **Pending-upgrade rules see instance storage only.** A contract that keeps its pending state in
  persistent or temporary storage, or that upgrades in one step, gives no notice. A pending report
  is a signal, not a guarantee: the admin can revert, and the contract can allow an emergency path.
  Whether the emergency mode of the Aquarius router lets `apply_upgrade` skip the deadline has not
  been verified.
- **The Action's `propose` mode was tested against a fake of the GitHub API.** Its REST client was
  also run against the real API for reads and for creating, updating and deleting a branch.
  Creating a pull request, labels, comments and issues were not exercised against the real API.
- **Only one platform is exercised.** The Action's self test runs on an Ubuntu runner.

## Out of scope

- Whether a third-party contract is safe, correct or honest. The tool reports that it changed.
- An RPC provider being down, slow or rate limiting. That is reported as `incomplete`.
- The security of the Stellar network, of the Soroban host, or of GitHub and npm.
- Contracts that are not pinned.
