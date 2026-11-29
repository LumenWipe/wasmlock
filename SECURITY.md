# Security policy

This file covers which versions get fixes, how to report a vulnerability in `wasmlock`, what is in
scope, what a good report contains and how disclosure works. The threat model and the known limits
are in [docs/security-model.md](docs/security-model.md).

## Supported versions

Only the latest release gets security fixes. The latest release is on the npm registry and in the
[GitHub Releases](https://github.com/LumenWipe/wasmlock/releases) of the repository.

## How to report

Use GitHub private vulnerability reporting:
<https://github.com/LumenWipe/wasmlock/security/advisories/new>

Do not file a vulnerability as a public issue, a pull request or a discussion. If a report was
filed in public by mistake, say so in it and it will be moved to a private advisory.

This is a small project. Reports are read and answered on a best effort basis, and there is no
promise of a response time.

## In scope

- The CLI (`wasmlock`) and its published bundle (`dist/cli.js`, `dist/index.js`).
- The GitHub Action (`action.yml` and `action/`), including its handling of tokens, inputs, logs,
  pull request bodies and issue bodies.
- The parsers: the lockfile, the pending-upgrade rules file, the Wasm module reader and the
  contract spec decoder.
- The report renderers: terminal text, markdown, the job summary and annotations.
- The build and release files that decide what is published (`scripts/`, `.github/workflows/`).

## Out of scope

- A third-party contract being unsafe, malicious or upgradeable. Reporting that a contract changed
  is what the tool is for. It does not judge the contract.
- An RPC provider being down, slow, wrong or rate limiting.
- Vulnerabilities in Stellar, Soroban, GitHub, npm or Bun themselves. Report those to their
  maintainers.
- A finding that needs control of the machine that runs the tool, or of a secret that the user
  already gave it.

## What a good report contains

- The version or commit, and how you ran the tool (the command, or the workflow and its inputs).
- What you expected and what happened, and why it is a security problem: what an attacker gains,
  and what the attacker must control (a pinned contract, an RPC provider, a pull request).
- The smallest input that reproduces it: a lockfile, a rules file, a Wasm file or an RPC answer.
  Do not include real secrets, tokens or RPC headers.

## Disclosure

The intent is coordinated disclosure. A fix is prepared before the details are made public, and the
advisory credits the reporter if they want to be credited. If you want a different timeline, say so
in the report.
