# Fixtures

`lockfile/canonical.json` is a lockfile in canonical form, used to prove that parsing and
serializing round-trip byte for byte.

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

Stripped copies of the Wasm of four real mainnet code versions, named by the sha256 of the original
file, which is the contract's code hash: Aquarius router before
`c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3` (46969 bytes originally, 11016
stripped) and after `2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107` (50752,
10443), Soroswap aggregator before `437653282e9c93b0b4d736d8fde01bf002adefb61bfb75917e609f5336ee3190`
(21128, 7952) and after `72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f` (35216,
9904).

A stripped file is NOT the contract's code and its sha256 is NOT the contract's hash. It is the
8 byte Wasm header followed by the import section and the `contractspecv0` and `contractmetav0`
custom sections, copied byte for byte in their original order; there is no code, no type or
function section. It is not a valid module (the imports point at types that are gone), only a file
the interface reader accepts. `bun scripts/strip-wasm.ts <input.wasm> <output.wasm>` produces them
from the full file, and stripping a stripped file changes nothing.

## Interface diff fixtures

Written by `bun scripts/make-fixture-lockfile.ts` from the stripped files.

`lockfile/diff-aquarius.json` and `lockfile/diff-soroswap.json` pin each contract at the hash before
its upgrade, with the real snapshot, meta and imports read from the stripped file of that hash and
no `uses`. The ledger hints are approximate (copied from the other fixture lockfiles).

`rpc/diff-upgrades.json` is SYNTHETIC replay data. The network answers and the two instance entries
are copied from `rpc/mainnet.json`, with the real ledger stamps. The code entries of the two
upgraded hashes are rebuilt to carry the stripped Wasm as their code, which `rpc/mainnet.json` elides:
the entry bytes are therefore not the contracts' real code. Everything the tests assert about the
two upgrades (function and type changes, codes, the new event, meta, imports) comes from the real
spec and meta sections.
