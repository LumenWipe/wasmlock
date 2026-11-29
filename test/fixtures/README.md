# Fixtures

`lockfile/canonical.json` is a lockfile in canonical form (every snapshot once, in the top-level
`snapshots` table), used to prove that parsing and serializing round-trip byte for byte.
`lockfile/legacy.json` is the same lockfile in the older form, with the snapshot inline in an entry.
It is read as it is and serializes to `canonical.json`, which keeps the legacy form tested.

The contract ids and the hashes of the two named contracts are real mainnet values. Everything
else in it (ledger numbers, the interface digest and snapshot, meta, the external reach and its
tag) is synthetic and only has to be well formed. The second entry is a synthetic external
reference, not a statement about that contract.

## rpc/

`rpc/mainnet.json` holds real JSON-RPC request and response pairs from public mainnet
(`https://mainnet.sorobanrpc.com`), recorded read-only by `scripts/record-fixtures.ts` on the date
in its `recordedAt` field. It covers the Aquarius router, the Soroswap aggregator, the USDC Stellar
Asset Contract, the code entries of the router (current and previous hash) and of the aggregator,
and the answer for a contract id that holds nothing. Two things were removed to keep the file
small, and `elided` lists them: the wasm bytes inside code entries (a check reads the hash, and the
file records the original size and sha256), and the ledger header that `getLatestLedger` carries.
Everything else is as the provider sent it.

`rpc/synthetic-external.json` is SYNTHETIC. No network produced it. A CAP-85 external reference had
no live mainnet example when it was written, so the script builds one offline from the SDK's XDR
types: a consumer contract whose executable is an external reference, the owner's tag entry holding
a hash, and a code entry. Its ids, hash, tag and ledger numbers are made up (the ids are derived
from labels, see `test/support/builders.ts`). The same builders produce the synthetic entries the
unit tests use.

`lockfile/live-pins.json` pins the two live contracts at the hashes recorded in `rpc/mainnet.json`;
`lockfile/live-pins-drifted.json` pins the router at its previous hash. The hints in them are
approximate. `lockfile/testnet-empty.json` is an empty testnet lockfile.

`test/support/replay-server.ts` serves these files on loopback so the built CLI can run `check`
with no network (CI does this). A key the fixtures do not hold is answered as absent.

## wasm/

The Wasm of four real mainnet code versions, in two forms. Aquarius router before
`c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3` (46969 bytes) and after
`2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107` (50752), Soroswap aggregator before
`437653282e9c93b0b4d736d8fde01bf002adefb61bfb75917e609f5336ee3190` (21128) and after
`72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f` (35216).

`<hash>.wasm` is the FULL file, byte for byte what is on the ledger, so its sha256 is the contract's
code hash and the file is named by it (about 154 KB in total). It is public on-chain data, kept so
that the check that code bytes hash to the hash they were requested under is exercised on real code.
The replay fixtures that feed `diff`, `diff --pending`, `update` and `add` carry these bytes.

`<hash>.stripped.wasm` is a stripped copy (11016, 10443, 7952 and 9904 bytes): the 8 byte Wasm
header followed by the import section and the `contractspecv0` and `contractmetav0` custom sections,
copied byte for byte in their original order; there is no code, no type or function section. Its
sha256 is NOT the contract's hash, and it is not a valid module (the imports point at types that
are gone), only a file the interface reader accepts. The parser and spec tests read these directly.
`bun scripts/strip-wasm.ts <input.wasm> <output.wasm>` produces them from the full file, and
stripping a stripped file changes nothing.

## Interface diff fixtures

Written by `bun scripts/make-fixture-lockfile.ts` from the full files.

`lockfile/diff-aquarius.json` and `lockfile/diff-soroswap.json` pin each contract at the hash before
its upgrade, with the real snapshot, meta and imports read from the file of that hash and
no `uses`. The ledger hints are approximate (copied from the other fixture lockfiles).

`rpc/diff-upgrades.json` is SYNTHETIC replay data. The network answers and the two instance entries
are copied from `rpc/mainnet.json`, with the real ledger stamps. The code entries of the two
upgraded hashes are rebuilt to carry the full Wasm as their code, which `rpc/mainnet.json` elides: the entry bytes
are the contracts' real code and hash to the entry's hash. Everything the tests assert about the
two upgrades (function and type changes, codes, the new event, meta, imports) comes from the real
spec and meta sections.

## Upgrade fixtures

`rpc/upgrade-events.json` holds real JSON-RPC request and response pairs from public mainnet
(`https://mainnet.sorobanrpc.com`), read-only, recorded on 2026-11-27 (see its `recordedAt`). The
public provider retains about 7 days, so these two upgrades leave the retained window in early
December and cannot be recorded again after that. The pairs are:

- `getHealth`: the retained range at record time (oldest ledger 65573888, latest 65694847).
- `getEvents` for the Aquarius router (`CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK`)
  and the Soroswap aggregator (`CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4`), with
  the `system` filter and the `executable_update` topic: one event each, the router's at ledger
  65663788 and the aggregator's at ledger 65628395, as the provider sent them.
- `getTransaction` for the two transactions that carry those events
  (`0169293062a1177282f3ddd8ea3ad7f8418bb3404b54a5b1bbe870c7ffaef3ae` and
  `a63e8e58a88623b4a22a0a4cab19c1514ebcc0d28702f04e384bc615e634ad33`). The router's was sent by a
  2 of 3 multisig account and invokes a batcher contract; the aggregator's is a direct `upgrade`
  call from a single key account.
- `getLedgerEntries` for the account entry of each transaction source, read on the recording date,
  not at the upgrade ledger.

Elided to keep the file small (14.5 KB), listed under `elided`: in each transaction the result
meta, the diagnostic events and the event lists (`resultMetaXdr`, `diagnosticEventsXdr`, `events`),
which the tool does not decode. The envelope and the result are intact, and the tool checks that
the envelope hashes to the transaction hash. Nothing was changed otherwise.

`scripts/record-upgrades.ts` records the same kind of file again while the upgrades are still
retained. It calls `getHealth`, `getEvents`, `getTransaction` and `getLedgerEntries` and nothing
else, and writes the events and transactions identically; it also elides event pages that hold no
event, and its output repeats `getHealth` and orders the exchanges by contract.

The replay server answers `getEvents` from these pairs (by contract and start ledger, paged by
cursor, refusing a start before the recorded oldest ledger as a node does), `getTransaction` by
hash and `getHealth` as recorded. `lockfile/update-soroswap.golden.json` is the lockfile that
`wasmlock update` writes for `lockfile/diff-soroswap.json` against `rpc/diff-upgrades.json` and
`rpc/upgrade-events.json`; its ledger hints are the real ledger stamps of the entries and its
`pinnedAt` is the latest ledger of the replay data.

Synthetic cases (a chain of upgrades, no event found, pagination, the page cap, a repointed external
tag, a contract address among the authorization entries, hostile sizes) are built in the tests with
`test/support/tx.ts` and `test/support/fake.ts` and are labelled synthetic where they appear.

## Pending upgrade fixtures

The idle state is REAL. The instance entry of the Aquarius router in `rpc/mainnet.json` holds
`FutureWASM` equal to the live hash and `UpgradeDeadline` equal to 0, and the tests decode it.

`rpc/pending-aquarius.json` is RECONSTRUCTED, not recorded. `commit_upgrade` on the router was
executed in ledger 65560332 (closed at unix time 1795087703) and applied in ledger 65663788, and the
commit left the public provider's retained window, so the instance entry as it stood between the two
cannot be read any more. `scripts/make-pending-fixture.ts` rebuilds it with the SDK's XDR types from
the real instance entry in `rpc/mainnet.json`, changing only what the decoded commit transaction
shows: `FutureWASM` is `2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107` (the real
entry already holds it, so this changes nothing), `UpgradeDeadline` is 1795346903 (a `u64`) and the
executable is the OLD hash `c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3`. The
instance's `lastModifiedLedgerSeq` is the commit ledger. The latest ledger (65560340) and its close
time (1795087743) are chosen, shortly after the commit. The code entries are the recorded one of the
old hash (as `rpc/mainnet.json` has it, without bytes) and the one of the new hash with the full
Wasm as its code, as in `rpc/diff-upgrades.json`. It is self contained: the replay server needs no
other file for it.

`lockfile/diff-aquarius-pending.json` is `lockfile/diff-aquarius.json` (the router pinned at the old
hash) with `"pending": ["aquarius-timelock"]`.

The unit tests also build SYNTHETIC instances with `test/support/builders.ts`: a bare Symbol key, a
Vec key with several kinds of parts, every value type, wrong types, duplicate keys and storage maps of
5,000 entries. They are labelled synthetic where they appear and say nothing about any real contract.

## Hostile contract

`rpc/hostile.json` and `lockfile/hostile.json` are SYNTHETIC, built offline by
`scripts/make-hostile-fixture.ts` from the test builders. The lockfile pins a benign module under a
hostile label; the replay serves a ledger where the same contract runs a module whose meta values
(the whole corpus of `test/support/hostile.ts` except lone surrogates, which UTF-8 cannot carry, and
one 3,000 character value), spec names and host imports are hostile strings: mentions, links,
images, html, backticks, escape sequences, bidirectional and zero-width characters. They exercise
the rules of [Untrusted text](../../docs/security-model.md#untrusted-text), in the unit tests and in the offline CI run.

The code entry of the replay is keyed by the real SHA-256 of the module's bytes, as the byte check
requires; the pinned hash of the lockfile is a made up value, never read.
