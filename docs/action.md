# The GitHub Action

This page covers the GitHub Action: its two modes, inputs, outputs, permissions, the behavior table
of `propose` mode, the token caveat, the state model, limits, the exit policy, the security notes
and what is tested. The commands the Action runs are in [commands.md](commands.md); the threat
model is in [security-model.md](security-model.md).

The repository is also a GitHub Action (`action.yml` at the root) with two modes. `check` (the
default) installs the tool, checks the lockfile against the live ledger, sets outputs, writes a job
summary and annotations, and fails the job by a policy you choose; it changes nothing. `propose`
does the same check and then, through the GitHub API, opens or updates one pull request per
drifted contract and one issue per contract with a pending upgrade (see [Propose mode](#propose-mode)). Neither
mode signs or submits anything to Stellar: the action only reads the ledger.

The Action installs the package from npm at the exact version of its `version` input, which
defaults to the release the Action is pinned to (0.3.0 at the time of writing). Use a release of
the Action that is on npm and in the [changelog](../CHANGELOG.md).

## Use in check mode

See [examples/check.yml](../examples/check.yml) for a pull request gate with a daily run. Pin the
action to a full commit SHA, as the example does, as you should any action: a tag can be moved, a
commit cannot. Give the workflow `permissions: contents: read` and check out with
`persist-credentials: false`; check mode needs nothing more.

```yaml
- uses: LumenWipe/wasmlock@<full commit SHA> # <release version>
  with:
    fail-on: drift
```

## Inputs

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

## Outputs

| Output | Meaning |
| --- | --- |
| `status` | The worst status: drift over pending over incomplete over clean. `error` when the check did not run to completion. |
| `exit-code` | The exit code of the CLI. `4` when an input was refused before the CLI ran. |
| `drift` | Number of contracts with drift. |
| `pending` | Number of contracts with a pending upgrade. |
| `incomplete` | Number of contracts that could not be verified. |
| `clean` | Number of clean contracts. |
| `archived` | Number of contracts read from archived ledger entries (`archived: true` in the report). It is not a status and does not change one: an archived contract that matches its pin is counted in `clean` as well, and the job summary names it. |
| `report` | Path of the JSON report of the CLI, in the runner temp directory. Empty when there is none. It holds the exact strings, so a program that renders it must neutralize them. |
| `pull-requests` | A single-line JSON array of the URLs of the pull requests created or updated by this run. `propose` mode only; `[]` when there are none. |
| `issues` | A single-line JSON array of the URLs of the issues created, updated or closed by this run. `propose` mode only; `[]` when there are none. |

## Propose mode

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

See [examples/propose.yml](../examples/propose.yml), a scheduled run. The action runs the check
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

### What it does when it meets something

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

### The state model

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

### Permissions and what it never does

The workflow needs `contents: write` (a branch and a commit through the contents API),
`pull-requests: write` and `issues: write`, and nothing more. The action:

- never merges, approves or enables auto-merge;
- never force-pushes, rebases or rewrites history, and never runs git (the checkout can use `persist-credentials: false`; the token is not written to `.git/config` or any file);
- never edits or deletes a branch that holds a commit of a person;
- never accepts a hash it did not read from the ledger (the CLI's `update` reads it);
- never signs or submits anything to Stellar.

### The token

The token is used only for calls to the GitHub API, in an `Authorization` header. It is masked in
the log before any other step runs, never given to the CLI, never put on a command line or in a
URL, never written to a file, and an error message that would hold it shows `***`.

Pull requests created with the default `GITHUB_TOKEN` do not start other workflows: GitHub does
not run a workflow for an event that this token caused. For the checks of your repository to run on
these pull requests, pass the token of a GitHub App or a personal access token with the scopes
above. A repository setting (Settings, Actions, General, "Allow GitHub Actions to create and
approve pull requests") must also allow Actions to create pull requests. Neither the behavior of
GitHub for a token of an App or a personal access token nor that setting has been verified by
this repository: its tests use a fake of the API.

### Limits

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

## Exit policy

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

## Security notes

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
  same code that renders reports (see [Untrusted text](security-model.md#untrusted-text)), so it appears only inside a code span. The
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
  party code it contains was fixed when it was built (see [supply-chain.md](supply-chain.md)). The installed package is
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

## Environment of the composite steps

The inputs reach the scripts of `action.yml` as environment variables, one each, and the scripts
read a few variables that the runner sets. They are an internal interface of the Action, not
something to set by hand, and they are listed so that every variable the code reads is documented.

| Variable | Meaning |
| --- | --- |
| `WASMLOCK_ACTION_LOCKFILE`, `WASMLOCK_ACTION_RULES`, `WASMLOCK_ACTION_RPC`, `WASMLOCK_ACTION_FAIL_ON`, `WASMLOCK_ACTION_WORKING_DIRECTORY`, `WASMLOCK_ACTION_MODE` | The inputs `lockfile`, `rules`, `rpc`, `fail-on`, `working-directory` and `mode`. |
| `WASMLOCK_ACTION_TOKEN`, `WASMLOCK_ACTION_BASE_BRANCH`, `WASMLOCK_ACTION_BRANCH_PREFIX`, `WASMLOCK_ACTION_LABELS`, `WASMLOCK_ACTION_PR_LIMIT`, `WASMLOCK_ACTION_PENDING_ISSUES`, `WASMLOCK_ACTION_API_URL` | The inputs `token`, `base-branch`, `branch-prefix`, `labels`, `pr-limit`, `pending-issues` and `api-url`. |
| `WASMLOCK_ACTION_PACKAGE_DIR` | The directory the install step put the package in. Set by the Action, from the install step. |
| `WASMLOCK_RPC_HEADERS` | The input `rpc-headers`, passed to the masking step and to the step that runs the CLI. See [commands.md](commands.md). |
| `WASMLOCK_RPC_URL` | Read by the CLI when `rpc` is empty; see [commands.md](commands.md). |
| `GITHUB_REPOSITORY`, `GITHUB_API_URL`, `GITHUB_SERVER_URL`, `GITHUB_SHA`, `GITHUB_WORKSPACE`, `GITHUB_OUTPUT`, `GITHUB_STEP_SUMMARY`, `RUNNER_TEMP` | Set by the runner. The glue reads them to address the repository, write the outputs and the summary, and place its temporary files. |

## What was tested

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

**The glue has been run only in part against the real GitHub API.** The tests and the CI call a
fake. The REST client was also run against the real API for reads and for creating, updating and
deleting a branch. Creating a pull request, labels, comments and issues were not exercised against
the real API. The shape of those requests and answers is taken from the documentation, and the fake
is only as faithful as that reading; a first run on a repository that can be thrown away is the
real test.
