# Verification, integrity, and PASS

WolfMarkDown uses deterministic tooling to prove properties of a Markdown artifact after the agent has made the semantic decisions. A verification result is deliberately narrower than content approval.

## The quality boundary

> **A WolfMarkDown PASS is Markdown-quality evidence, not content approval.**

A PASS can provide evidence about the checks applicable to the operation, such as Markdown parsing, fence balance, lint, formatting, idempotence, destination protection, failed-output handling, and protected-token integrity when an untouched source snapshot is available.

A PASS does not establish:

- factual correctness;
- completeness;
- currency;
- policy compliance; or
- authorisation to publish.

Deterministic verification does not replace the agent's responsibility to make source-grounded semantic decisions or a human's responsibility to review important content.

## Verify

The verifier checks a file, directory, or standard input without composing or rewriting it:

```bash
node scripts/verify-markdown.mjs <file.md|dir|-> [--integrity-from <original.md>] [--preview] [--receipt <out.json>] [--json]
```

From the repository checkout, prefix the path with `wolfmarkdown/`:

```bash
node wolfmarkdown/scripts/verify-markdown.mjs path/to/file.md --json
```

Directories are scanned for Markdown files. `--integrity-from` applies to exactly one candidate file and cannot use standard input. A receipt must be written to a distinct path; it cannot overwrite the candidate or the integrity source.

## Structural preservation

`--preserve-structure` (requires `--integrity-from`) enables structure-level comparison against the untouched snapshot:

- **Ordered numbering.** Each ordered list's items are compared by identity and effective position within their own sequence; a matching number — or a lookalike list — in another section does not satisfy preservation: correspondence is confined to the source's heading context, matched on the complete heading ancestry. A renumbered tier fails with the item name and both positions; each candidate list can correspond to at most one source sequence, and item positions are checked only within that list; a sequence whose section still exists but whose list has vanished fails; a section rename, move or deletion is reported as an `ordinal-context-ambiguous` warning instead of claiming preservation. Renumbering to satisfy a lint rule is never required — MD029 is disabled in the project configuration precisely because its styles do not support arbitrary continuation starts.
- **Record runs.** Runs of three or more bracketed records (`[n] value`) outside fenced, indented and inline code are detected in the snapshot; every record must survive on its own line, in order, with its label and value associated. Collapsed ledgers fail even when every label and URL remains; two-space hard breaks and list-item forms pass. Numeric labels and first value tokens form record identities; the rest of the record text remains subject to agent review. Scaffold inventories both run types so the source map can see them.
- **Comparison limits.** Unchanged and lightly edited lists and ledgers are compared in linear time at any length. Each check has a fixed work limit (4,000,000 anchor comparisons for ordered lists, 1,000,000 line checks for records); a comparison that would exceed it fails with a limit issue rather than being treated as preserved.

Declared invariants (`--invariants <file.json>`) extend this with source-grounded requirements: the declaration is validated, bound to the snapshot by SHA-256, `preserve` requirements are checked against the source before the candidate, and `require` headings are candidate-only. Declared ordinal ranges are enforced only within their declared positions. Declared record runs are compared by label/value identity and line order within the declared section, not only by count; separated paragraphs, hard breaks and list items may preserve records. A section selector must match one unique heading in both documents; repeated heading names are rejected as ambiguous. Ordinal bounds must be safe integers, and grounding compares the range against source lists without enumerating its values. Receipts record the declaration hash and grounding evidence.

## Citation diagnostics and safe fixes

Adjacent numeric citations written as `[6][26]` are parsed as one reference link; chains such as `[1][2][3]` are checked and repaired at every boundary; verification reports a citation-specific issue and remediation, and deduplicates the equivalent MD052 finding by structured rule identifiers and ranges rather than message text. With a recognised ledger, a cross-reference check (enabled by `--preserve-structure`) warns when a numeric citation does not match any record. `format-markdown.mjs --safe-fixes` applies one allow-listed lexical repair — inserting the separating space — in ledger documents only; code (including multi-backtick spans, spans that cross line breaks, and fenced blocks inside blockquotes or list items), escapes, definitions and genuine reference links are never modified — the existing GFM parser identifies complete code, link, image and definition ranges across the document, including definitions inside containers — and ordinary formatting without the flag is unchanged.

## Effective lint configuration

Receipts record the effective lint configuration: the installed markdownlint version, the bundled rule inventory, the rules disabled by project policy, and the normalised overrides. Rules not listed run with markdownlint's defaults for that version; the inventory is guarded by a test against the pinned package.

## Receipts and previews

`--receipt` records durable evidence such as file hashes, WolfMarkDown and dependency versions, checks, issues, remediations, integrity coverage, and the quality boundary. `--json` emits the machine-readable result.

`--preview` inventories observable source and candidate structure, scaffolding, protected tokens, and whether content changed. A preview does not decide whether the agent's semantic repair was correct.

Clean and Compose use preview and receipt evidence before publishing. A failed Clean restores the original; a failed Compose does not publish the destination.

## Integrity comparison

When `--integrity-from` is supplied, WolfMarkDown extracts recognised token classes from an untouched source snapshot and checks that those exact values remain in the candidate. Integrity is a preservation check, not a proof that nothing changed: it does not count occurrences and it does not cover every technical value.

The current recognised classes are:

- HTTP(S) URLs;
- inline-code values and fenced-code bodies;
- Solana-style base58-shaped public keys and longer transaction-signature-shaped values;
- hex strings of at least 40 characters;
- three-part semantic versions, including prerelease and build metadata;
- relative, home-relative, POSIX absolute, and Windows drive-letter paths;
- environment names and assignments such as `API_KEY`, `$API_KEY`, `${API_KEY}`, and `API_KEY=`;
- ISO dates such as `2026-08-15` and numeric `dd/mm/yyyy` dates;
- percentages and `$`, `£`, or `€` currency amounts; and
- camelCase and snake_case identifiers.

The extractor intentionally does not currently protect:

- two-part versions such as `18.17`, `9.22`, or `11.0`;
- month-name dates such as `May 2027`; or
- isolated integers.

Verification reports these coverage limits as warnings where applicable. The agent must still preserve technical values that fall outside the extractor.

## Related detail

The skill's internal references describe [technical preservation](../wolfmarkdown/references/preservation.md), [semantic repair](../wolfmarkdown/references/semantic-repair.md), and [publish and restore rules](../wolfmarkdown/references/compose.md).
