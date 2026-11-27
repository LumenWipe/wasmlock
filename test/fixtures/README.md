# Fixtures

`lockfile/canonical.json` is a lockfile in canonical form, used to prove that parsing and
serializing round-trip byte for byte.

The contract ids and the hashes of the two named contracts are real mainnet values. Everything
else in it (ledger numbers, the interface digest and snapshot, meta, the external reach and its
tag) is synthetic and only has to be well formed. The second entry is a synthetic external
reference, not a statement about that contract.

Later fixtures recorded from a network will say here how they were recorded. Stripped wasm files
(custom sections only, valid header) are not the contracts' code: the sha256 of a stripped file is
not the contract's hash.
