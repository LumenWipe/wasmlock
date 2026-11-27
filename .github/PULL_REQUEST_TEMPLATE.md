## What and why

<!-- What changes, and the reason. -->

## How it was tested

<!-- The tests you added or ran. Paste the `bun run verify` result. -->

## Security-sensitive areas

Tick if the change touches a parser, a report renderer, the Action's glue or token handling, the
release workflow, or the build. If so, the change has tests with hostile input and a mutation check.

- [ ] This change does not touch a security-sensitive area.
- [ ] It does, and it has tests with hostile input, and I checked that they fail when the fix is removed.
- [ ] It adds no runtime dependency. The package ships none.
- [ ] It adds no secret, token or RPC header to code, tests, fixtures or logs.
