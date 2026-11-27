# Contributing

This file covers how to set up the repository, the checks a change must pass, the conventions for
commits and branches, how the fixtures work, how to add a pending-upgrade rule preset, and what is
expected of changes to security-sensitive code. To report a vulnerability, do not open an issue:
see [SECURITY.md](SECURITY.md).

## Setup

You need [Bun](https://bun.sh) at the version named in `.github/workflows/ci.yml` (1.3.14 today)
and Node 22 or newer.

```sh
bun install --frozen-lockfile
bun run verify
```

## Checks that must pass

`bun run verify` runs these four, and CI runs them all:

- `bun run typecheck`: TypeScript in strict mode. No `any`, no suppressed type or lint errors.
- `bun run lint`: ESLint with the strict, type-checked rules.
- `bun run test`: the test suite. Tests that build, install or start a process set a timeout of at
  least 60 seconds, because CI is slower than a laptop.
- `bun run guard`: repository hygiene (no other project names, no em dashes, no tool attribution).

Also run `bun run build` when you change anything the bundle contains, and `actionlint` over
`.github/workflows/*.yml` and `examples/*.yml` when you change a workflow. CI runs `actionlint` and
`zizmor` over the workflows and the Action.

## Commits, branches and pull requests

- Commits follow Conventional Commits, on one line, in lowercase, without a trailing period:
  `fix(check): report an expired instance as incomplete`.
- Branches are named `type/kebab-case`, for example `fix/expired-instance` or `feat/rules-preset`.
- Open a pull request against `main`. Fill in the template: what and why, how it was tested, and the
  security checklist.
- Do not add a dependency of any kind without a decision first. See below.

## Documentation

The documentation is checked by tests (`test/docs.test.ts`): every command and option of the help
appears in `docs/commands.md`, the exit codes equal `src/exit.ts`, every environment variable the
code reads is documented, every relative link and anchor resolves, and the commands of the README
quick start run against the offline fixtures and give the exit codes the README states. A
quick start block is a `sh` block preceded by a comment of the form
`<!-- quickstart: <fixture>, <fixture> -->` that names the replay files in `test/fixtures/rpc/`
the command runs against. Write plain English, with short sentences and no em dashes.

## Fixtures

Tests run offline against recorded data. See [test/fixtures/README.md](test/fixtures/README.md).
The rules:

- A real recording says so, with the date it was taken (`recordedAt`) and what was elided from it.
  Nothing else in it is changed.
- A synthetic or reconstructed fixture is labelled `SYNTHETIC` or `RECONSTRUCTED`, says how it was
  built, and is never presented as recorded.
- A script in `scripts/` rebuilds each fixture that is not a recording. Recording scripts are
  opt-in and never run in CI.
- A fixture holds no secret. The public RPC needs none.

## Adding a preset rule

A preset is a pending-upgrade rule that ships with the tool. Add one only for a contract family that
announces upgrades in its instance storage, and that you have read on the real ledger.

1. Write the rule in the rules file format (see [docs/rules.md](docs/rules.md)) as an entry of
   `PRESET_DATA` in `src/rules.ts`. The name is `[a-z][a-z0-9-]{0,63}` and is unique.
2. Add a test that the preset decodes the keys you named, in `test/rules.test.ts`, and a test of
   `check` against a fixture that holds the announced and the idle state (see
   `test/pending.test.ts`). Say in the fixture's README whether the state is recorded or rebuilt.
3. Document the preset in `docs/rules.md`, with what it reads and when it fires. State what you
   have not verified, such as an emergency path.
4. Add a line to the `Unreleased` section of `CHANGELOG.md`.

## Security-sensitive areas

Changes to these areas get a closer review:

- the parsers: the lockfile, the rules file, the Wasm reader, the spec decoder;
- the report renderers: terminal, markdown, the job summary, annotations;
- the Action's glue and its token handling (`action/`, `action.yml`);
- the build and the release workflow (`scripts/`, `.github/workflows/release.yml`).

For these, a change needs tests with hostile input (oversized, malformed, control characters,
markdown and workflow commands), and a mutation check: remove or break the fix by hand and show
which test fails. Work on hostile input must be linear in its size. Say in the pull request what you
checked.

## No new runtime dependencies

The package ships no runtime dependency: `npm install wasmlock` adds one package, and the Stellar
SDK is inlined at build time at the version `bun.lock` fixes. A pull request that adds a
`dependencies`, `peerDependencies` or `optionalDependencies` entry, or changes what the bundle
inlines, is not accepted without a decision in an issue first. A development dependency is pinned to
an exact version. `test/supply-chain.test.ts` enforces both.
