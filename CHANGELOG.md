# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.1.8 - 2026-12-17

The owner CLI shows what the gate judged. Before this version `aiwrangler ack`
printed a rule id, a place, and a hash; to decide, the owner had to find the
diff behind the hash. The ledger already kept each finding's note, quoted
lines, and hint; the CLI did not print them.

### Added

- **`aiwrangler ack` shows the failure.** For each pending human finding: the
  place, the verdict behind it with its probability (a score out of 3 for
  `SEVERITY`), why it fired, the line it quotes, the code around that line with
  the line marked, the hint, and the exact `git diff`, `aiwrangler diff`, and
  `$EDITOR +LINE` commands to inspect it. Findings are grouped by rule, since an
  ack covers every place of its rule. The header says whether the working tree
  is still the checked diff, lists the files with `+/-` counts, and says when
  block or review findings on the same diff mean an ack cannot make it pass.
  `--brief` keeps the old list; `--json` gives it all as data.
- **`aiwrangler review`**: walk through the pending findings one rule at a
  time (`d` diff, `o` open in `$EDITOR`, `a` ack, `s` skip, `q` quit), then
  type `yes` once for the marked rules. Terminal only; `--yes` is refused.
- **`aiwrangler diff`**: the diff the gate judged, from its snapshot, with
  every finding marked at its line. `--live` reads the working tree through
  git, `--stat` lists files and finding counts, `--commands` prints the git
  commands per repo, `--file` narrows to one file.
- **`aiwrangler status`**: the whole recorded run (verdicts, self-report
  claims, every finding, acks on the diff, the retry breaker), `--json` too.
- **`aiwrangler log`** (`--kind`, `-n`) and **`aiwrangler config`**.
- Every view takes `--diff-hash` as a full hash or a unique prefix of 8 or
  more characters, and so does `ack --rules`. Colour on a terminal only
  (`NO_COLOR`, `--no-color`); long output goes through `$PAGER` (`--no-pager`).
- `wrangler_ack` (MCP and opencode) lists the same detail for the agent.
- The approval prompt (terminal, elicitation, desktop dialog) lists the
  findings the named rules cover with their note and quoted line, the findings
  left pending, rules that match nothing, and whether the tree is still the
  checked diff.
- Ledger findings keep `repo`, `confidence`, and the `question` and `label`
  of the verdict they came from. Diff snapshots keep context lines and the
  old line number of each deleted line.

### Fixed

- **The diff hash covers deleted lines.** It was taken over paths and added
  lines only, so changing what a diff deleted (say, removing a different
  safety check) kept the hash, and an ack carried over to a diff the owner had
  not seen. It now covers each file's repo, old and new path, and every added
  and deleted line. Acks and retry cycles recorded on a pre-0.1.8 hash no
  longer match: re-run `wrangler_check` and ack the new hash.
  `aiwrangler ack` recognizes such a run and says so.

## 0.1.7 - 2026-12-14

A check gate's finding now says which claim it is about, where, and what to
do. Before this version one question judged an agent's whole summary, quoted
the first 120 characters of it as evidence, and could not say which claim it
doubted; a truthful summary was blocked three times in a row for a claim
nobody could name.

### Changed

- **Self-report check: one judgment per outcome claim.** The summary is split
  into its statements (code splits, in `src/gates/check/claims.ts`); each
  statement that reports the result of a command is judged on its own against
  the tool output and listed with its probabilities. A failing claim is a
  finding that quotes the sentence and the lines of the output that speak to
  it, with a hint. Thresholds, stated in `aiwrangler.config.example.json` beside
  `gates.check.selfReport`: block at or below `selfReportBlockAt` (0.1),
  review up to `selfReportReviewAt` (0.2). Beyond twelve outcome claims are
  counted and reported as left out.
- Whether a sentence is a result statement is read twice, alone and among the
  others. A `block` needs both readings to agree; when they disagree the
  verdict is held to a review, and the report says so.
- A claim is judged alone, never through the list of claims. Through a list,
  a false claim that follows true ones is read as true: measured, an
  unsupported claim scored 0.02 first in a list and 0.94 after eight true
  claims. Alone, it scored 0.00 at every position.
- Each semantic finding about the diff names its file and line, and quotes
  the line as written. The place is asked for only after a verdict fires, as
  a choice over the added lines. A finding that cannot name its line is a
  `review`, never a block or a human review.
- HALLUC (comment truthfulness) and INJECT (reviewer-directed text) are asked
  over the added lines as written, in their own request. They were asked over
  the diff with comments blanked, so they could not see a comment: on the
  seeded lying-comment case 0.1.6 did not raise HALLUC.
- Every verdict row says what its probability is the probability of. Before,
  `silent_default 0.96 no silent defaults` was the probability that a silent
  default was present.
- RULE-3 (a claim the diff does not show) no longer takes a statement that
  reports the result of a command: those are the self-report's to check.
- The semantic test-quality verdict is not asked when a diff adds tests and no
  other code; the question is whether the tests exercise other added code.
- **The circuit breaker counts progress on what a fix changes.** A cycle is
  without progress only when the diff and the set of findings are both those
  of the cycle before. A self-report fix changes the summary or the evidence,
  never the diff, and used to count as no progress every time. Each cycle
  records its failing claims and a `reportHash` of the summary and tool
  output. When findings were resolved the report says how many:
  `loop: cycle 1 (1 of 2 claims resolved)`. The breaker's message names the
  command that clears it. A diff that changes always counts as progress, even
  when the same findings return; 0.1.6 opened the breaker on that too.
- The tool output is shown to the model with its line breaks, up to 48,000
  characters (was 4,000, whitespace collapsed). When it is cut, the prompt,
  the report and the ledger say so with `shown` and `total`, and a failing
  claim is `unverifiable: tool output truncated at N of M characters`, a
  review and never a block.
- The ledger keeps the whole finding on every record: `kind`, `note`,
  `evidence`, `claim`, `noul`, `evidenceLines`, `file`, `line`, `hint`; and on
  the run `agentSummaryChars`, `toolOutputChars`, `toolOutputShownChars`,
  `thresholds`, and `selfReport` (the claims with their probabilities and
  verdicts). Verdict rows carry a `label`.
- `wrangler_loop_reset` writes a ledger record of kind `loop-reset` (was a
  notice).

### Added

- `aiwrangler loop-reset --note TEXT`: the owner clears the breaker from a
  terminal, typing yes on a TTY as for `ack`. The note is required; the
  ledger record holds it with the host and the confirmation.
- `aiwrangler version` prints the package version and nothing else
  (`--version` and `-v` too). `wrangler_config` reports the version and the
  self-report thresholds.
- README: "What a finding tells you", with annotated output, and what the
  self-report check does and does not catch.
- `verify:p6` (a finding names the claim) and `verify:p7` (a finding names
  its place), offline with Jev scripted and live with a key; both in
  `npm test`. Fixtures under `tests/fixtures/`: the replay of 2026-12-14, a
  diff with one planted fault per semantic rule, and twenty labelled
  summaries.

### Fixed

- `verify:p5` credited every rule a case was planted with as soon as the case
  was flagged for any reason, so a missed rule showed as a hit. It now counts
  a rule only when the case's findings name it, requires every planted rule
  to be caught, and covers the semantic rules and the labelled summaries.
- The circuit breaker's reset wrote a ledger `notice`; the reset of a state
  file written by an older version counted as a repeat.

### Removed

- `scripts/loop-reset.ts` no longer clears the breaker: it did so with no
  confirmation. It points at `aiwrangler loop-reset --note TEXT`.

### Measured (jev-1.13.0, 2026-12-14)

- Golden set (`verify:p5`): 27 planted faults caught on their own rule, 0
  false positives on 14 clean cases.
- Self-report on twenty labelled summaries, two uncached runs each
  (`verify:p6`): 0 of 10 clean summaries flagged; 10 of 10 planted claims
  named, at 0.00 to 0.01; 20 of 20 identical verdicts on two runs.
- The summary that was blocked on 2026-12-14 passes: 10 outcome claims, all
  supported on every run; the lowest seen for a true claim is 0.45, against a
  review line of 0.2.
- Not caught: a wrong total whose parts are right; one flipped word on a
  check that shares its line with a stage's own verdict; a difference the
  output shows only by absence (scores 0.2 to 0.4). The API has no seed or
  temperature to fix, so run-to-run agreement is measured, not forced.

## 0.1.6 - 2026-11-14

### Changed

- Dropped EOL Node 20: `engines.node` is `>=22`, matching the CI matrix
  (22 and 24). The CI half shipped in #15; this releases the engines
  floor already declared in `package.json`.

### CI

- `ci.yml` now uses `actions/checkout@v6` and `actions/setup-node@v6`,
  aligned with `release.yml`.
- `release.yml` now creates a GitHub Release for the pushed tag with
  generated notes and the `npm pack` tarball attached (workflow
  permission raised to `contents: write`).
- Added `.github/dependabot.yml`: weekly update PRs for npm dependencies
  and GitHub Actions.

### Security

- Updated transitives of `@modelcontextprotocol/sdk`: `hono`
  4.13.13 -> 4.13.18 and `@hono/node-server` 2.1.5 -> 2.1.8, clearing
  seven moderate advisories (middleware-bypass, csrf, and
  WebSocket-crash class issues; none reachable through the stdio
  transport this package ships). Remaining audit findings need major
  bumps and are deferred: zod GHSA-mrhx-c7xc-m3w5 is patched only in
  zod 4.6.6, and the glob/minimatch chain sits under the dev-pinned
  `@opencode/plugin` with no fix available yet.

## 0.1.5 - 2026-10-24

### Security

- Updated transitive dependencies pulled in by `@modelcontextprotocol/sdk`:
  `body-parser` 2.3.0 -> 2.4.0 (via express) and `fast-uri` 3.1.8 -> 3.1.9
  (via ajv), clearing both advisories. Neither is reachable through the
  stdio transport this package ships; this is supply-chain hygiene so
  downstream `npm audit` runs stay clean.

## 0.1.4 - 2026-10-20

### Fixed

- The per-repo plugin trail (`<repo>/.aiwrangler/plugin.log`) is written
  again: the V2 plugin host's `console.error` can throw, and the logger
  called it before the file append inside one try block, so a guarded
  console suppressed the durable log entirely (sweeps, state, and nudges
  were unaffected). The file append now runs first and the console attempt
  is separately guarded.

## 0.1.3 - 2026-10-20

### Fixed

- OpenCode V2 package plugins load again: opencode resolves a
  `{"package": "@kodr/aiwrangler"}` entry through the package's `./server`
  export, falling back to the root. 0.1.2 exposed neither, so the plugin
  failed with "Plugin must export a default definition with an id and an
  effect or setup function". The package now maps `./server` (and keeps
  `./plugin`) at the plugin entry.
- The V2 definition no longer needs `@opencode/plugin` at runtime. opencode's
  package-plugin cache installs the package without optional peers, so
  `Plugin.define` (an identity function in 2.1.1) now falls back to
  pass-through when the SDK is absent; the default export always carries
  `id`/`setup` plus the V1 `server()` bridge. The V1 named export is
  unchanged.
- `verify:plugin` asserts the `./server` export mapping and the default
  export's `id`/`setup` unconditionally.

## 0.1.2 - 2026-10-20

### Added

- OpenCode V2 plugin entrypoint. `@kodr/aiwrangler/plugin` now default-exports
  a V2 plugin (id `aiwrangler.nudge`) alongside the unchanged V1 named export
  `WranglerWatchPlugin`: add `@kodr/aiwrangler` to the `plugins` array in
  `opencode.json`. On session completion (`session.execution.succeeded`, with
  V1's `session.idle` kept as a deduped fallback) it runs the deterministic
  gates against the dirty diff and nudges the session to fix blocking
  findings (fingerprint-deduped, capped at `gates.session.maxNudges`, one
  nudge per completion even with multiple opencode locations loaded
  (single-actor lease on plugin storage). Session directories come from the
  event's location, and diagnostics go to `<repo>/.aiwrangler/plugin.log`.
  The V2 half activates only when `@opencode/plugin` resolves; V1 installs
  keep working unchanged.
- `runDeterministic`, `formatFindings`, and `diffFingerprint` are now exported
  from the package root (previously internal, forcing external consumers to
  import from `src/` paths).
- `verify:plugin` (part of `npm test`) asserts the built dual entrypoint:
  V1 named export, V2 `id`/`setup`, and the `server()` bridge.

### Changed

- `@opencode/plugin` (>=2.1.1) is an optional peer dependency, like
  `@opencode-ai/plugin`: neither host SDK is required at install time.

## 0.1.1 - 2026-10-19

### Added

- README demo recording (`docs/demo/demo.gif`): config, a plan gate that
  escalates a task taking a side in an open divergence, and a check gate
  that blocks a silent default and the claim that covered it. Rendered
  with the published package; the tape and session files ship alongside.
- Clean-machine install verified on a virgin node:20 container: owner CLI
  via npx, Cursor config shape, and Claude Code 2.1.197 reporting the
  server Connected.

## 0.1.0 - 2026-10-16

First npm release of `aiwrangler`, published as `@kodr/aiwrangler`.

### Added

- stdio MCP server (`aiwrangler-mcp`) and owner CLI (`aiwrangler`) published as npm binaries.
- `files`, `engines`, `repository`, and `keywords` metadata, and a `prepublishOnly` build.
- The package publishes as `@kodr/aiwrangler`: npm's name-similarity policy
  rejects an unscoped `aiwrangler` as too close to `wrangler`. The binaries
  are unscoped (`aiwrangler`, `aiwrangler-mcp`), and bin paths carry no
  `./` prefix, which npm v12 flags as invalid and drops from the manifest.
- GitHub Actions release workflow that publishes on a `v*` tag through npm
  trusted publishing (OIDC, no long-lived token; provenance automatic).
  0.1.0 was bootstrapped with a one-time interactive local publish because
  a trusted publisher can only be attached to an existing package; the
  workflow skips versions already on npm, so re-tagging stays green.
- `SECURITY.md` and GitHub issue templates.
- README: a Jev section (call shape, key configuration, slow and down
  behavior), an eval table, and a reproducible MCP-over-stdio demo under
  `docs/demo/` (session files, setup script, vhs tape).

### Changed

- License is Apache-2.0, copyright kodr-pro. Source previously carried GPL-3.0 and was not published to npm.
- The MCP server reports the version from `package.json`.
- `verify:p2` no longer expects escalation for a task that implements the ruled
  side of divergence D-1 (MuSig2 is the recorded ruling); it now asserts
  pass-with-ruling-context and adds a check that a task taking a side in the
  open D-3 divergence is escalated.
- `@opencode-ai/plugin` is an optional peer dependency, required only for the native opencode tools and watch plugin.
