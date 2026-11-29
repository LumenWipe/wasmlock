# Diagrams

This page covers the four architecture diagrams of wasmlock: what each one shows, which pages of the documentation its content comes from, and how to change one. Each diagram is a light and a dark SVG pair, 960 px wide, with a `<title>` and a `<desc>` for screen readers.

## The diagrams

| Diagram | Light | Dark |
| --- | --- | --- |
| How it works | [how-it-works.svg](how-it-works.svg) | [how-it-works-dark.svg](how-it-works-dark.svg) |
| Upgrade timeline | [upgrade-timeline.svg](upgrade-timeline.svg) | [upgrade-timeline-dark.svg](upgrade-timeline-dark.svg) |
| Trust model | [trust-model.svg](trust-model.svg) | [trust-model-dark.svg](trust-model-dark.svg) |
| Action flow | [action-flow.svg](action-flow.svg) | [action-flow-dark.svg](action-flow-dark.svg) |

### How it works

The whole loop. The lockfile `wasmlock.json` holds the pin (code hash, how the contract reaches its code, the interface snapshot, the functions you use); `check` compares it with the live ledger read through a Stellar RPC endpoint and returns one of four statuses with their exit codes (a usage error is `4`); on drift, `diff` classifies the interface change, `update` locates the upgrade and writes a report, the GitHub Action opens one pull request per contract and hash, and a person reviews and merges it. Nothing is signed or submitted.

Sources: [commands.md](../commands.md) (exit codes, `check`, `diff`, `update`, endpoint), [lockfile.md](../lockfile.md) (fields), [action.md](../action.md) (propose mode), [security-model.md](../security-model.md) (read-only observer).

### Upgrade timeline

Why upgrades are hard to see, on one time axis with scheduled checks. A one-step upgrade changes the code in one ledger, and `check` reports drift at the next check. A two-step timelocked upgrade stores an announcement in instance storage first; the example is the `aquarius-timelock` preset, which reads `UpgradeDeadline` and `FutureWASM`. `check` reports pending from the announcement and drift after the upgrade is applied. The bottom panel states the limits, including that locating the upgrade transaction relies on events a public RPC keeps for about 7 days.

Sources: [rules.md](../rules.md) (the preset, what `check` reports, the limits of a pending report), [commands.md](../commands.md#locating-the-upgrade) (locating the upgrade and its limits), [security-model.md](../security-model.md#limits-stated-plainly).

### Trust model

What wasmlock trusts and what it verifies, as a matrix: the RPC provider, the lockfile, text a contract controls, the Action in each mode, and the package. The last panel lists what is not covered. The structure and claims follow the tables of the security model page.

Sources: [security-model.md](../security-model.md) (trusted parties, mitigations, untrusted text, limits), [supply-chain.md](../supply-chain.md) (no runtime dependencies, reproducible build, provenance), [action.md](../action.md#the-token) (token handling).

### Action flow

The GitHub Action in its two modes. `check` is read-only and writes the job summary, annotations and outputs, then fails the job by `fail-on`. `propose` runs the same check and then opens or updates one branch and one pull request per drifted contract and hash, using the REST API only, and keeps one issue per pending upgrade keyed on the candidate hash.

Sources: [action.md](../action.md) (inputs, propose mode, the behavior table, the state model, exit policy).

## How they were made

The SVG files were written by a throwaway script that places every shape on a 4 px grid and emits the light and the dark file from one description, so the two files always have the same geometry. The script is not kept in the repository. The files are plain SVG and can be edited by hand: keep the light and dark files in step (only color values differ), keep each box at least 15 percent wider than its text, and keep every identifier in the monospace family.

Rules the set follows:

- Text uses `Geist` when it is installed and falls back to the system sans and monospace families. GitHub shows an SVG used as an image without loading web fonts, so the layouts leave slack and were checked with the text 12 percent wider.
- The accent blue marks only the pin. Amber marks only pending and drift. State is never carried by color alone: each state also has a label and a stroke style (solid, dashed or dotted, or a striped fill).
- No file contains metadata, generator comments or scripts.

To check a file after editing it, run `xmllint --noout` on it and render it with `rsvg-convert -w 1600 file.svg -o file.png`, then look at the result in both themes.
