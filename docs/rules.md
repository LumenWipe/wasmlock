# Pending-upgrade rules

This page covers the pending-upgrade rules: what a rule is, the built-in preset, the rules file
format, how `check` and `diff --pending` use them, and what they cannot see. The commands are in
[commands.md](commands.md) and the lockfile field that names the rules is in
[lockfile.md](lockfile.md).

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

## Naming rules

`pending` in a lockfile entry lists rule names. `wasmlock add <id> --pending aquarius-timelock`
records them. Each name must be a built-in preset or a rule in the project's rules file; a name that
is neither is a usage error (exit `4`) that names it, raised before any request. A contract that
names no rules is checked exactly as before.


## The preset

`aquarius-timelock` is built in. It reads the instance keys `UpgradeDeadline` (`u64`) and
`FutureWASM` (a 32-byte hash). It fires when `UpgradeDeadline` is not zero. `FutureWASM` is the
candidate and `UpgradeDeadline` is the deadline.

## The rules file

`wasmlock.rules.json`, looked up next to the lockfile, or the path given with `--rules` on `check`,
`diff`, `add` and `update`. A file named with `--rules` must exist. The structure is described by
[`schema/wasmlock-rules.schema.json`](../schema/wasmlock-rules.schema.json), which is shipped in the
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

## What `check` reports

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

## `diff --pending`

`wasmlock diff --pending [contract-id]` compares the pinned interface with the interface of the
CANDIDATE code of a pending contract: it reads the candidate's code entry by its hash (the code must already be on the ledger by
then; the Aquarius router's new Wasm was written in ledger 65526037 and the upgrade was committed
in ledger 65560332, 34,295 ledgers or about two days later), then parses and
classifies it exactly as `diff` does for live code, with the contract's `uses`, the same formats
(`--format text|json|md`) and the same exit codes (`0` nothing breaking, `1` a breaking or
potentially breaking change, `3` incomplete, `4` usage). `candidateHash` is in the report.

If the contract is not pending the report says so and the exit code is `0`. A contract that already
drifted is incomplete (`3`): the pin no longer holds. A candidate code entry that is missing or
archived, or that does not parse, is incomplete (`3`). A contract that names no rules is a usage
error. With no contract named, the one pending contract is used; with several, one must be named;
with none, nothing is diffed.

## `add --pending` and `update`

`add --pending rule,rule` validates the names, then records them (sorted, once each). If none of a
rule's keys is in the instance storage when `add` runs, it prints a warning (the keys may not exist
before a first commit) and adds the entry all the same. `update` is unchanged except that a
pending contract is not drifted: it is left as it is, listed as unchanged with a note that an
upgrade is pending, and `update` never touches `pending`.
