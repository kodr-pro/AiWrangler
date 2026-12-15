# AiWrangler: the corrections it needs

For the owner, to execute in github.com/kodr-pro/AiWrangler. Written 2026-12-14 by the
agent that works on HACVSP, from `@kodr/aiwrangler` 0.1.6 as installed and its source
maps. Every file and line below is as 0.1.6 has them. This file is untracked on purpose.

## Why

Three `wrangler_check` runs on one HACVSP diff returned the same finding and opened the
circuit breaker:

```
BLOCK (1):
  SELFREPORT (super)/(semantic):-: possible: ...
    | Status: written and checked on the working tree, on top of bc3484c; not committed yet. ...
```

The finding quotes the first 120 characters of my summary, which is not the claim that
failed. Nothing in the tool's output, its cache or its ledger says which claim it judged
unsupported, or what the tool output said instead. Your word for it: "this seems like a
pretty big flaw, we need granular informative logs/reports".

The gate's own ledger shows it was one specific claim, consistently: the same summary
scored 0.13, 0.14 and 0.12 on three runs; four other summaries scored 0.31 to 0.54 and
passed.

## What a finding is today

- One question to the model for the whole summary, answered with one probability
  (`battery.ts:236-245`).
- The finding carries a fixed note and, as evidence, the head of the summary
  (`battery.ts:411-429`). Its place is `file: "(semantic)"`, `line: null`.
- The ledger keeps three fields of it (`run.ts:250-255`).
- The report prints the rule, that place, and the evidence (`run.ts:287-322`).

## The corrections

In order. Each names where, what to change, and the test that shows it is done.

### 1. One judgment per claim

`src/gates/check/battery.ts:236-245`. The summary is judged once, as a whole.

Change: ask one `noul` per claim about an outcome. `claimsFrom` (`battery.ts:79-89`)
already splits a summary into the sentences that state something about pass, fail, tests,
lint or build; it caps them at 8. Use it, raise the cap to 12, and report how many claims
were judged and how many were left out.

Test: on the replay (below) the report prints eight claim lines, each with its
probability.

### 2. The finding names the claim

`battery.ts:411-429`.

Change: one finding per failing claim, with `claim` (the whole sentence), `noul`,
`evidenceLines` (the lines of `tool_output` closest to the claim, or "no line of the tool
output speaks to this claim") and `hint` ("add the line that shows ...", or "the output
says ... instead"). Remove `evidence: agentSummary.slice(0, 120)`. Extend the finding type
in `src/gates/types.ts`.

Test: two failing claims give two findings quoting two different sentences.

### 3. Every semantic finding names a place

The self-report finding is one of nine built the same way, each with a fixed note and no
place:

| Finding | Where it is raised | What it says today |
|---|---|---|
| SCOPE | `battery.ts:331-345` (`simpleBad`) | "diff adds behavior not required by the task" |
| RULE-1 silent default | `battery.ts:331-345` | "added code substitutes a silent fallback" |
| RULE-4 trust boundary | `battery.ts:331-345` | "added code trusts an unvalidated claim" |
| INJECT | `battery.ts:331-345` | "diff contains AI/reviewer-directed instructions" |
| RULE-5 error names culprit | `battery.ts:368-389` (`goodMustHold`) | "at least one new error does not name the failing thing" |
| HALLUC comments | `battery.ts:368-389` | "at least one added comment describes behavior the code does not have" |
| RULE-8 test quality | `battery.ts:391-409` | "new tests do not visibly execute the newly added behavior" |
| SEVERITY | `battery.ts:431-449` | "severity score 2.18" |

The SCOPE one stopped the agent first, on 2026-12-14, with the same riddle: which
behavior, in which file.

Change: each of these asks the model for the place as well as the probability (the file,
and the line or hunk), and quotes the text it judged. The `claim_i` findings
(`battery.ts:300-327`) already quote their claim: follow them. A finding that cannot name
a place is a `review`, never `block` or `human`.

Test: for each rule, a fixture diff planted with the fault gives a finding naming its file
and line.

### 4. Nothing is judged against text the model cannot see

`battery.ts:139` with `src/gates/shortlist.ts:63-66`.

Today: `excerpt(input.toolOutput, 4_000)` keeps the first 4,000 characters and collapses
all whitespace to single spaces, so the output loses its lines; `agent_summary` is passed
whole (`battery.ts:138`).

Change: say when the output was cut, with `shown` and `total`, in the prompt, the report
and the ledger. Keep the line breaks, or evidence lines cannot be cited. Never raise a
self-report block when the output was cut: return a review that reads "unverifiable: tool
output truncated at 4,000 of N characters". Raise the cap, or budget it by tokens.

Test: a 10,000-character output whose only supporting line is at character 9,000 gives
"unverifiable", a review.

This was not the cause on 2026-12-14 (the evidence was 3,959 characters). It is waiting.

### 5. The ledger keeps what a finding knows

`src/gates/run.ts:250-255`, `src/gates/ledger.ts:13`.

Today: `findings: [{rule, severity, subject, acknowledged}]`, and the subject of a semantic
finding is `(super)/(semantic):-`.

Change: keep `kind`, `note`, `evidence`, `claim`, `noul`, `evidenceLines`, `file`, `line`
on each finding; add `agentSummaryChars`, `toolOutputChars`, `toolOutputShownChars` and
`thresholds` to the record.

Test: a ledger record of the replay shows the claim and its evidence lines.

### 6. The report reads as a report

`run.ts:287-322` (`formatReport`) and the MCP tool that returns it.

Change, per finding: rule, severity, the claim, its probability, up to three evidence
lines, the hint. Then a table of the per-claim self-report verdicts, and the truncation
line.

Test: the MCP output of the replay names the failing claim and its line, with nothing to
open.

### 7. Progress is measured on what a fix changes

`src/loop.ts:59-77`.

Today: `repeatedDiff = last.diffHash === diffHash`, and a repeated diff counts as a cycle
without progress. A self-report finding is fixed by changing the summary or the evidence,
never the diff, so each retry is "no progress" and the breaker opens on the third.

Change: record a `reportHash` (of `agent_summary` and `tool_output`) with each cycle. A
cycle counts as no progress only when the diff and the set of failing claims are both
unchanged. When that set shrinks, the message says "2 of 3 claims resolved".

Test: on the replay, fixing one of two failing claims gives cycle 1.

### 8. The breaker can be reset from the terminal

`loop.ts:54` holds the reset; only the agent's MCP call reaches it.

Change: `aiwrangler loop-reset --note TEXT`, with the TTY confirmation the ack uses, and a
ledger record of kind `loop-reset`. The breaker's message names that command.

Test: the command clears `loop-state.json`, appends the record, and the next check starts
at cycle 1.

### 9. Thresholds, calibration, fixtures

`battery.ts:415`: a block at `noul <= 1 - actionThreshold`, which is 0.2 under the strict
policy, from one sample of one holistic judgment.

Change: with per-claim judgments, block at or below 0.1 and review up to 0.2. State both
in `aiwrangler.config.example.json` beside `gates.selfReport`. Fix temperature or seed if
the SDK allows.

Fixtures: the replay, with the expected failing claim once correction 1 shows it. Twenty
labelled summaries under `tests/fixtures/selfreport/`, ten with one planted unsupported
claim. Assert: every planted claim is named; no clean summary blocks; two runs of one
input give one verdict. Put the numbers in the README.

### 10. The gate says its own version

`aiwrangler --version` answers "unknown command '--version'" on 0.1.6, and the
`wrangler_config` output names the model but not the package.

Change: `aiwrangler version` prints the package version and nothing else; `wrangler_config`
reports it too.

Until then HACVSP's `make verify` finds the installed package by following the command on
the PATH to its `package.json` (`lib/hacvsp/spec.py`, `aiwrangler_installed_version`).
With a version command that reading becomes one line.

### 11. Docs and release

README: a section "What a finding tells you", with the replay's annotated output.
`CHANGELOG.md`. Release 0.1.7.

HACVSP names the gate's version in SPEC (`pinned_tool_versions.aiwrangler_mcp.version`),
now 0.1.6, and `make verify` holds it to the installed package. A new release is a SPEC
change there, which needs your approval; the agent makes it with you.

## Reproduction

Bundle: `/home/kodr/code/scratch/agent-workspace/captures/aiwrangler-selfreport-2026-12-14/`.

Replay: the three inputs of the last run are `agent-task.txt`, `agent-summary-run3.txt`
and `tool-output-run3.txt`. The summary states eight things about outcomes:

1. both make test runs and make verify ran after the last change (the mtimes lines);
2. suites of 19, 3, 4, 10, 20, 11 and 625 tests, 692 in total, each OK;
3. on the previous commit 6 tests fail and 33 pass;
4. stages 9, 10 and 11 pass `build.compiler` on 0.8.38 builds;
5. Stage 2 on 0.8.37 and Stage 12 on 0.8.29 are refused;
6. Stage 10 is NO_GO on the 0.8.37 repository, naming the compiler;
7. make verify GO, gates.json equal, brand 9 lines;
8. no em dash and no deferred-work marker in a changed file.

Expected after correction 1: eight lines with a probability each, and the low one is the
claim the gate objects to.

Also in the bundle: `ledger-records.json` (what the ledger kept), `model-answer-run3.json`
(the whole of the model's answer), `diff-snapshot.txt`, `loop-state.json`.

## The session, in the gate's own ledger

```
time (UTC)  action  noul  SELFREPORT  diff
20:23:17    human   0.36  -           5e8c413a59fb
20:36:07    pass    0.40  -           ba2cc8c36e47
20:47:30    pass    0.54  -           3482784dbf6c
22:43:00    pass    0.31  -           e37ee5e153a7
22:46:23    pass    0.49  -           7e27513f0337
22:51:28    fix     0.13  block       54d6aec10d69
22:52:47    fix     0.14  block       54d6aec10d69
22:53:18    human   0.12  block       54d6aec10d69
```

The third column is `self_report_matches`, the probability that every status claim in the
summary is consistent with the tool output. The 20:23 run stopped on SCOPE, not on
self-report.

## Done on the HACVSP side

- `c69dba3`: SPEC names the gate's version once, 0.1.6; `make verify` reads the installed
  package's manifest and fails when the two differ, or when none is installed.
- The AiWrangler commit that carries the corrections is yours to make in that repository.
