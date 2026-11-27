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

Stripped wasm files
(custom sections only, valid header) are not the contracts' code: the sha256 of a stripped file is
not the contract's hash.
