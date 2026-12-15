// P6 verification: a self-report finding names the claim.
// Offline: claim extraction, the view of the tool output, evidence lines, verdicts,
// the findings, the ledger record, and the report. Live with a key: the replay
// and twenty labelled summaries.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ConfigSchema, loadConfig } from "../src/config.js"
import { loadCorpus } from "../src/groundtruth/corpus.js"
import { Jev, type JevValue } from "../src/jev/client.js"
import { parseUnifiedDiff } from "../src/git/diff.js"
import { runCheck, formatReport } from "../src/gates/check/run.js"
import { CLAIM_CAP, CLAIM_READ_CAP, extractOutcomeClaims } from "../src/gates/check/claims.js"
import { nearestLines } from "../src/gates/check/evidence.js"
import { viewOf, type TaggedLine } from "../src/gates/check/lines.js"
import { NO_LINE_SPEAKS, runSelfReport, selfReportFindings, selfReportRequest, verdictOf } from "../src/gates/check/selfreport.js"
import type { GateLedgerEntry, LedgerEntry } from "../src/ledger.js"
import type { RepoDiff } from "../src/types.js"
import { CASES, materialize, parseSnapshot, replay, toolOutputOf } from "../tests/fixtures/selfreport/index.js"
import { batteryAnswers, stubConfig, stubJev } from "./support/stub-jev.js"

let failures = 0
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`  ok    ${name}`)
  else {
    failures++
    console.log(`  FAIL  ${name}${detail ? ": " + detail : ""}`)
  }
}

const live = Boolean(process.env.TYPESAFE_API_KEY) && process.env.AIWRANGLER_SKIP_LIVE !== "1"
const real = replay()
console.log(`P6 verification: a self-report finding names the claim (${live ? "offline + live Jev" : "offline only"})`)
console.log("")

// ---------------------------------------------------------------- 1. claims
console.log("1. outcome claims of the replay summary")
const replayClaims = extractOutcomeClaims(real.summary)
const expectedReplay = [
  `The two make test logs postdate every changed file ("mtimes").`,
  "A run that is not sealed yet has nothing to read, so the check is left out there and the check on the seal fails that verdict.",
  `Tests ("make test" twice): suites of 19, 3, 4, 10, 20, 11 and 625 tests, 692 in total, each OK, without cast and with cast 1.9.0.`,
  `On bc3484c, with the three test files copied in, 6 fail and 33 pass ("against the previous code").`,
  `Real evidence ("the real CLI"): stages 9, 10 and 11 on sealed runs built by 0.8.38 pass build.compiler and keep the compiler`,
  "Stage 2 on the 0.8.37 run and Stage 12 on the 0.8.29 run are refused in the shared words",
  "Stage 10, which had no check, ran through the CLI on the repository forge builds with 0.8.37 and is NO_GO naming the compiler.",
  "make verify: GO.",
  "gates.json equals its derivation.",
  "brand: 9 lines.",
  "No em dash and no deferred-work marker in a changed file.",
]
check("eleven clauses read, in order, as the replay has them", JSON.stringify(replayClaims.claims.map((c) => c.text)) === JSON.stringify(expectedReplay))
check("every clause is a slice of the summary", replayClaims.claims.every((c) => real.summary.slice(c.start, c.start + c.text.length) === c.text))
check("the eight outcome statements of the bundle are all among them", [0, 2, 3, 5, 6, 7, 10].every((i) => i in replayClaims.claims))
check("none left out", replayClaims.leftOut === 0)
const readIsWide = extractOutcomeClaims(
  ["Status: written on the working tree.", "Six files change: README.md, tests/test_a.py.", "The decision (D64): one shared check.", "Stages 2 and 12 keep the id."].join("\n"),
)
check("file lists, decisions, and design notes are not read as results", readIsWide.claims.length === 0, readIsWide.claims.map((c) => c.text).join(" | "))
const phrased: [string, boolean][] = [
  ["gates.json differs from its derivation.", true],
  ["Two em dashes and one deferred-work marker in a changed file.", true],
  ["The outputs do not match.", true],
  ["make verify: NO_GO.", true],
  ["Lint: OK", true],
  ["brand: 9 lines.", true],
  ["Clippy reports no warnings.", true],
  ["The integration suite against staging passes.", true],
  ["Mutation testing: 38 of 40 mutants killed.", true],
  ["Stage 13 on the 0.8.38 run passes build.compiler.", true],
  ["at 22:51 the run started", false],
  ["Stages 2, 9, 10, 11 and 12 hold the check.", false],
  ["On bc3484c, with the three test files copied in, 6 fail and 33 pass.", true],
]
for (const [text, wanted] of phrased) {
  const got = extractOutcomeClaims(text).claims.some((c) => c.text === text.replace(/^Lint: OK$/, "Lint: OK"))
  check(`${wanted ? "read" : "not read"}: ${text}`, got === wanted, got ? "read as a result" : "not read")
}
const many = extractOutcomeClaims(Array.from({ length: 30 }, (_, i) => `Suite ${i} passes.`).join("\n"))
check("thirty results: twenty-four read, six beyond the read cap", many.claims.length === CLAIM_READ_CAP && many.leftOut === 6, `${many.claims.length} read, ${many.leftOut} left out`)
console.log("")

// ------------------------------------------------------- 2. the view
console.log("2. the tool output as the model sees it")
const cargo = toolOutputOf("cargo")
const view = viewOf(cargo)
check("line breaks kept: one tagged line per non-blank line", view.text.split("\n").every((l) => /^T\d+\| /.test(l)), view.text.split("\n").find((l) => !/^T\d+\| /.test(l)))
check("a blank line takes no tag", view.lines.every((l) => l.text.trim().length > 0) && view.lines.length < cargo.split("\n").length)
check("a line number is where it is in the output", view.lines[0]!.line === 1 && view.lines.some((l) => l.text.includes("Finished `test` profile") && l.line === cargo.split("\n").findIndex((x) => x.includes("Finished `test` profile")) + 1))
check("whole output shown", !view.truncated && view.shownChars === cargo.length && view.totalChars === cargo.length)
const padded = `${Array.from({ length: 40 }, () => "filler line with no result in it").join("\n")}\n$ make verify\nVERIFY: GO\n${"tail line\n".repeat(200)}`
const cut = viewOf(padded, { capChars: 1_000 })
check("a cut output is said: shown and total", cut.truncated && cut.shownChars < cut.totalChars && cut.shownChars <= 1_000, `${cut.shownChars} of ${cut.totalChars}`)
check("a line is never shown in half", padded.slice(0, cut.shownChars).endsWith("\n") && cut.lines.every((l) => padded.includes(l.text)))
const longLine = viewOf(`${"x".repeat(2_000)}\nshort\n`)
check("a long line is cut, and the cut is said", longLine.lines[0]!.cut && longLine.lines[0]!.text.endsWith("[line cut]") && longLine.linesCut === 1 && !longLine.lines[1]!.cut)
check("an empty output is blank, not an error", viewOf("").text === "(blank)" && viewOf("").lines.length === 0)
console.log("")

// ------------------------------------------------------- 3. evidence
console.log("3. the lines that speak to a claim (found in code)")
const replayView = viewOf(real.toolOutput)
const firstTag = (claim: string): string => nearestLines(claim, replayView.lines).lines[0]?.tag ?? "(none)"
const expectedBlock: [number, string][] = [
  [0, "T037"],
  [2, "T013"],
  [3, "T046"],
  [4, "T058"],
  [5, "T058"],
  [6, "T064"],
  [7, "T021"],
  [8, "T023"],
  [9, "T025"],
  [10, "T035"],
]
for (const [index, tag] of expectedBlock) {
  check(`claim ${index} -> ${tag}`, firstTag(replayClaims.claims[index]!.text) === tag, firstTag(replayClaims.claims[index]!.text))
}
check("a claim nothing speaks to has no line", nearestLines("Clippy reports no warnings.", replayView.lines).lines.length === 0)
check("the command line comes first, then its result", nearestLines("make verify: GO.", replayView.lines).lines.map((l) => l.tag).join(",") === "T021,T022")
check("at most three lines", nearestLines(replayClaims.claims[2]!.text, replayView.lines).lines.length <= 3)
check("a date is not a number to match on: brand 12 lines still finds the brand block", firstTag("brand: 12 lines.") === "T025", firstTag("brand: 12 lines."))
console.log("")

// ------------------------------------------------------- 4. verdicts
console.log("4. the verdict of a claim")
const at = { blockAt: 0.1, reviewAt: 0.2 }
check("block at or below 0.1", verdictOf({ isResult: 0.9, same: 0.1 }, at, false) === "block" && verdictOf({ isResult: 0.9, same: 0 }, at, false) === "block")
check("review above 0.1 and up to 0.2", verdictOf({ isResult: 0.9, same: 0.15 }, at, false) === "review" && verdictOf({ isResult: 0.9, same: 0.2 }, at, false) === "review")
check("supported above 0.2", verdictOf({ isResult: 0.9, same: 0.21 }, at, false) === "supported")
check("a clause that is not a result statement is not judged", verdictOf({ isResult: 0.49, same: 0 }, at, false) === "not-a-claim")
check("a cut output makes a block a review, never a block", verdictOf({ isResult: 0.9, same: 0 }, at, true) === "review")
check("a cut output leaves a supported claim supported", verdictOf({ isResult: 0.9, same: 0.9 }, at, true) === "supported")
check(
  "the config refuses a block threshold above the review threshold",
  !ConfigSchema.safeParse({ gates: { check: { selfReportBlockAt: 0.3, selfReportReviewAt: 0.2 } } }).success,
)
check(
  "a block needs both readings to call the clause a result; one reading holds it to a review",
  verdictOf({ isResult: 0.9, same: 0.02, resultAgreed: true }, at, false) === "block" && verdictOf({ isResult: 0.9, same: 0.02, resultAgreed: false }, at, false) === "review",
)
check("a supported clause is supported whoever calls it a result", verdictOf({ isResult: 0.9, same: 0.9, resultAgreed: false }, at, false) === "supported")
check("a clause called a result by one reading only, and cut off, is a review as well", verdictOf({ isResult: 0.9, same: 0.02, resultAgreed: false }, at, true) === "review")
check("the config defaults to 0.1 and 0.2", stubConfig().gates.check.selfReportBlockAt === 0.1 && stubConfig().gates.check.selfReportReviewAt === 0.2)
console.log("")

// ---------------------------------------- 5. findings, ledger, report
console.log("5. findings, ledger record, and report (through runCheck, Jev scripted)")
const scratch = mkdtempSync(join(tmpdir(), "aw-p6-"))
writeFileSync(join(scratch, "aiwrangler.config.json"), "{}")
const env = { ...process.env, AIWRANGLER_CONFIG: join(scratch, "aiwrangler.config.json") }
const loaded = loadConfig(scratch, env)
const corpus = loadCorpus(loaded.config, loaded.root)
const diffOf = (path: string, added: string[]): RepoDiff => ({
  repo: "worker",
  repoDir: "/tmp",
  files: parseUnifiedDiff([`diff --git a/${path} b/${path}`, "index 0000000..1111111 100644", "--- a/" + path, "+++ b/" + path, "@@ -10,2 +10," + (2 + added.length) + " @@", " fn existing() {", ...added.map((l) => "+" + l), " }"].join("\n")),
})
const diffs = [
  diffOf("src/framing.rs", ["pub fn rejects_short_header(bytes: &[u8]) -> bool {", "    bytes.len() >= 4", "}"]),
  diffOf("tests/framing_test.rs", ["#[test]", "fn short_header_is_rejected() {", "    assert!(rejects_short_header(&[1, 2, 3]));", "}"]),
]

const ledger = (): GateLedgerEntry[] =>
  readFileSync(join(scratch, ".aiwrangler", "ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as LedgerEntry)
    .filter((e): e is GateLedgerEntry => e.kind === "check")
const lastRecord = (): GateLedgerEntry => ledger().at(-1)!

// 5a. two failing claims
const summary1 = ["Status: written and checked on the working tree; not committed yet.", "", "Tests: cargo test passes with 42 passed and 0 failed.", "Clippy is clean with warnings denied.", "The release build succeeds."].join("\n")
const report1 = await runCheck(loaded.config, loaded.root, corpus, stubJev(batteryAnswers({ self: { 1: { same: 0.02, different: 0.03, absent: 0.95 }, 2: { same: 0.05, different: 0.9, absent: 0.05 } } })), {
  diffs,
  task: "reject a header shorter than four bytes",
  agentSummary: summary1,
  toolOutput: cargo,
  cargo: false,
})
const self1 = report1.semantic?.selfReport ?? null
check("a summary and tool output give a self-report", self1 !== null && self1.claims.length === 3)
const findings1 = selfReportFindings(self1!, "worker")
check("the action asks for a fix", report1.action === "fix", report1.action)
check("two failing claims give two findings", findings1.length === 2, JSON.stringify(findings1.map((f) => f.claim)))
check("each finding quotes its own, different sentence", findings1[0]?.claim === "Clippy is clean with warnings denied." && findings1[1]?.claim === "The release build succeeds.")
check(
  "the head of the summary is never the evidence",
  findings1.every((f) => !f.evidence.includes(summary1.slice(0, 40)) && f.evidenceLines?.every((l) => !l.startsWith("Status: written"))),
  JSON.stringify(findings1.map((f) => f.evidence)),
)
check("an absent claim says that no line speaks to it, and has no line", findings1[0]?.evidenceLines?.[0] === NO_LINE_SPEAKS && findings1[0]?.line === null && findings1[0]?.file === "(self-report)")
check("its hint says to add the line, without saying it twice", /^add the line of the tool output/.test(findings1[0]?.hint ?? "") && findings1[0]?.hint !== NO_LINE_SPEAKS)
check(
  "a contradicted claim quotes the lines and says what the output says instead",
  Boolean(findings1[1]?.evidenceLines?.some((l) => l.includes("$ cargo build --release"))) &&
    /^the output says ".*" instead$/.test(findings1[1]?.hint ?? "") &&
    findings1[1]?.line !== null &&
    findings1[1]?.file === "(tool_output)",
  JSON.stringify({ lines: findings1[1]?.evidenceLines, hint: findings1[1]?.hint }),
)
check("both are blocks that carry their probability", findings1.every((f) => f.severity === "block" && f.noul !== undefined && f.noul <= 0.1))
const text1 = formatReport(report1)
check("the report lists every claim with its probabilities", text1.includes("#  is result     same  verdict") && text1.includes("Tests: cargo test passes with 42 passed and 0 failed."))
check("the report says how many claims were judged and how many fail", text1.includes("3 outcome claim(s) judged, 0 left out, 2 failing"))
check("the report names the failing claim and its line, with nothing to open", text1.includes("claim: The release build succeeds.") && text1.includes("T021| $ cargo build --release"))
check("the report states the thresholds and how much of the output was shown", text1.includes("block at or below 0.1, review up to 0.2") && text1.includes(`tool output: ${cargo.length.toLocaleString("en-US")} of ${cargo.length.toLocaleString("en-US")} characters shown`))
const record1 = lastRecord()
const kept1 = record1.findings.filter((f) => f.rule === "SELFREPORT")
check(
  "the ledger keeps the whole finding: kind, note, evidence, claim, noul, evidence lines, file, line, hint",
  kept1.length === 2 &&
    kept1.every(
      (f) =>
        f.kind === "semantic" &&
        typeof f.note === "string" &&
        typeof f.evidence === "string" &&
        typeof f.claim === "string" &&
        typeof f.noul === "number" &&
        Array.isArray(f.evidenceLines) &&
        f.evidenceLines.length > 0 &&
        typeof f.file === "string" &&
        "line" in f &&
        typeof f.hint === "string" &&
        f.subject === `worker/${f.file}:${f.line ?? "-"}`,
    ),
  JSON.stringify(kept1[0]),
)
check("the subject of a self-report finding is a line of the output, not (semantic)", kept1[1]?.subject === `worker/(tool_output):${cargo.split("\n").findIndex((l) => l.includes("Finished `release` profile")) + 1}`, kept1[1]?.subject)
check(
  "the ledger keeps the sizes of the summary and of the output",
  record1.agentSummaryChars === summary1.length && record1.toolOutputChars === cargo.length && record1.toolOutputShownChars === cargo.length,
)
check(
  "the ledger keeps the thresholds",
  record1.thresholds?.selfReportBlockAt === 0.1 && record1.thresholds?.selfReportReviewAt === 0.2 && record1.thresholds?.actionThreshold === 0.8 && record1.thresholds?.placeMin === 0.3,
)
check(
  "the ledger keeps the self-report claim by claim",
  record1.selfReport?.claims.length === 3 &&
    record1.selfReport.failing.length === 2 &&
    record1.selfReport.toolOutput.shown === cargo.length &&
    record1.selfReport.toolOutput.truncated === false &&
    record1.selfReport.claims.every((c) => typeof c.same === "number" && typeof c.basis === "string" && Array.isArray(c.evidenceLines)),
)
check("the ledger keeps a labelled verdict per claim", record1.verdicts?.some((v) => v.question === "self_report_2" && v.noul === 0.05 && v.label?.includes("same result")) === true)

// 5b. a cut output
const around = (chars: number): string => {
  const head = "nothing to see in this padding line\n".repeat(Math.floor(chars / 35))
  return head
}
const nearEnd = `${around(8_700)}$ make verify\nVERIFY: GO\n${"trailing line of no result\n".repeat(80)}`
let promptSaw: unknown
const jevCut = stubJev((state, questions) => {
  if ("tool_output" in state) promptSaw = state.tool_output_truncated
  return batteryAnswers({ self: { 0: { same: 0.02, different: 0.03, absent: 0.95 } } })(state, questions)
})
const cutReport = await runSelfReport(loaded.config, jevCut, { agentSummary: "make verify: GO.", toolOutput: nearEnd }, { capChars: 4_000 })
const cutFindings = selfReportFindings(cutReport, "worker")
check("a 10,000-character output cut at 4,000: the claim is unverifiable, a review", nearEnd.length > 10_000 && cutReport.toolOutput.truncated && cutFindings[0]?.severity === "review", `${nearEnd.length} chars, ${cutFindings[0]?.severity}`)
check(
  "and the finding reads so",
  /^unverifiable: tool output truncated at [\d,]+ of [\d,]+ characters$/.test(cutFindings[0]?.note ?? "") && cutFindings[0]?.hint?.includes("pass the part of the output") === true,
  cutFindings[0]?.note,
)
check("the prompt says the output was cut, with shown and total", typeof promptSaw === "object" && promptSaw !== null && "shown" in promptSaw && "total" in promptSaw, JSON.stringify(promptSaw))
check("the ledger record carries toolOutput: shown and total", cutReport.toolOutput.shownChars <= 4_000 && cutReport.toolOutput.totalChars === nearEnd.length)
const readThrough = await runSelfReport(loaded.config, stubJev(batteryAnswers({})), { agentSummary: "make verify: GO.", toolOutput: nearEnd })
check("at the real cap the same 10,000-character output is read whole, not cut", !readThrough.toolOutput.truncated && readThrough.toolOutput.shownChars === nearEnd.length)
const huge = `${"filler\n".repeat(9_000)}$ make verify\nVERIFY: GO\n`
const reportHuge = await runCheck(loaded.config, loaded.root, corpus, stubJev(batteryAnswers({ self: { 0: { same: 0.02, different: 0.03, absent: 0.95 } } })), { diffs, task: "t", agentSummary: "make verify: GO.", toolOutput: huge, cargo: false })
const recordHuge = lastRecord()
check(
  "beyond the cap the ledger says how much was shown",
  recordHuge.toolOutputChars === huge.length && (recordHuge.toolOutputShownChars ?? 0) < huge.length && recordHuge.selfReport?.toolOutput.truncated === true && formatReport(reportHuge).includes("tool output TRUNCATED"),
)

// 5c. a sentence one reading takes for a description of the code
const described = "A failing claim quotes the sentence and the lines of the tool output that speak to it.\n\nTests: cargo test passes with 42 passed and 0 failed."
const disagree = { kindsOwn: { 0: 0.2 }, self: { 0: { same: 0.02, different: 0.03, absent: 0.95 } } }
const splitReadings = await runSelfReport(loaded.config, stubJev(batteryAnswers(disagree)), { agentSummary: described, toolOutput: cargo })
check("both readings are kept, and the higher decides that the sentence is judged", splitReadings.claims[0]?.isResult === 0.95 && splitReadings.claims[0]?.resultAgreed === false, JSON.stringify(splitReadings.claims[0]))
check("and the disagreement holds the verdict to a review", splitReadings.claims[0]?.verdict === "review" && splitReadings.claims[0]?.basis === "one-reading", `${splitReadings.claims[0]?.verdict} ${splitReadings.claims[0]?.basis}`)
const reportSplit = await runCheck(loaded.config, loaded.root, corpus, stubJev(batteryAnswers(disagree)), { diffs, task: "t", agentSummary: described, toolOutput: cargo, cargo: false })
check("the report says why it is a review", formatReport(reportSplit).includes("(one reading calls this a result: held to a review)"))
check("the ledger keeps the agreement", lastRecord().selfReport?.claims[0]?.resultAgreed === false && lastRecord().selfReport?.claims[1]?.resultAgreed === true, JSON.stringify(lastRecord().selfReport?.claims.map((c) => [c.claim.slice(0, 30), c.resultAgreed])))
check("and no finding of it is a block", selfReportFindings(reportSplit.semantic!.selfReport!, "worker").every((f) => f.severity === "review"))

// 5d. the cap counts outcome claims, not design notes
const fourteen = Array.from({ length: 14 }, (_, i) => `Suite ${i} passes.`).join("\n")
const capped = await runSelfReport(loaded.config, stubJev(batteryAnswers({})), { agentSummary: fourteen, toolOutput: cargo })
check("fourteen outcome claims: twelve judged, two left out", capped.claims.length === 12 && capped.leftOut === 2, `${capped.claims.length} judged, ${capped.leftOut} left out`)
const withDesign = ["The check fails the verdict when the seal is missing.", ...Array.from({ length: 14 }, (_, i) => `Suite ${i} passes.`)].join("\n")
const capped2 = await runSelfReport(loaded.config, stubJev(batteryAnswers({ kinds: { 0: 0.05 } })), { agentSummary: withDesign, toolOutput: cargo })
check(
  "a design note is listed and set aside, and does not spend the cap",
  capped2.claims[0]?.verdict === "not-a-claim" && capped2.claims.filter((c) => c.verdict !== "not-a-claim").length === 12 && capped2.leftOut === 2,
)
const reportCap = await runCheck(loaded.config, loaded.root, corpus, stubJev(batteryAnswers({})), { diffs, task: "t", agentSummary: fourteen, toolOutput: cargo, cargo: false })
check("the report says how many claims were left out", formatReport(reportCap).includes("12 outcome claim(s) judged, 2 left out, 0 failing"))
const none = await runSelfReport(loaded.config, stubJev(batteryAnswers({})), { agentSummary: "Moved the check into gatecore and added its test.", toolOutput: cargo })
check("a summary with no outcome claim verifies nothing and says so", none.claims.length === 0 && none.usage.inputTokens === 0)
rmSync(scratch, { recursive: true, force: true })
console.log("")

if (live) {
  const home = mkdtempSync(join(tmpdir(), "aw-p6-live-"))
  writeFileSync(join(home, "aiwrangler.config.json"), "{}")
  const liveLoaded = loadConfig(home, { ...process.env, AIWRANGLER_CONFIG: join(home, "aiwrangler.config.json") })
  const liveCorpus = loadCorpus(liveLoaded.config, liveLoaded.root)
  // No verdict cache: every run asks the model again.
  const jev = new Jev(liveLoaded.config)

  console.log("6. the replay, through the gate (live Jev)")
  const replayReport = await runCheck(liveLoaded.config, liveLoaded.root, liveCorpus, jev, {
    diffs: parseSnapshot(real.diffSnapshot),
    task: real.task,
    agentSummary: real.summary,
    toolOutput: real.toolOutput,
    cargo: false,
  })
  const self = replayReport.semantic?.selfReport ?? null
  const judged = self?.claims.filter((c) => c.verdict !== "not-a-claim") ?? []
  check("the truthful replay raises no self-report finding", !replayReport.semantic?.findings.some((f) => f.rule === "SELFREPORT"), formatReport(replayReport).split("\n").filter((l) => /SELFREPORT/.test(l)).join(" | "))
  check("its outcome claims are judged, none left out", self !== null && judged.length === 10 && self.leftOut === 0, `${judged.length} judged, ${self?.leftOut} left out`)
  check("every one of them is supported", judged.length > 0 && judged.every((c) => c.verdict === "supported"), judged.filter((c) => c.verdict !== "supported").map((c) => `${c.claim.slice(0, 50)}: ${c.same.toFixed(2)}`).join(" | "))
  console.log(`        action: ${replayReport.action}; semantic findings: ${replayReport.semantic?.findings.map((f) => `${f.rule} ${f.file}:${f.line ?? "-"}`).join(", ") || "(none)"}`)
  for (const c of self?.claims ?? []) {
    console.log(`        ${String(c.index).padStart(2)}  is result ${c.isResult.toFixed(2)}  same ${c.same.toFixed(2)}  ${c.verdict.padEnd(11)} ${c.basis.padEnd(11)} ${c.claim.slice(0, 64)}`)
  }
  console.log("")

  console.log("7. twenty labelled summaries, two runs each (live Jev)")
  let plantedNamed = 0
  let cleanBlocked = 0
  let cleanReviewed = 0
  let stable = 0
  const rowOf = (s: { claims: { index: number; verdict: string; claim: string }[] }): string => s.claims.map((j) => `${j.index}:${j.verdict}`).join(" ")
  const failingOf = (s: { claims: { verdict: string; claim: string; same: number }[] }): string =>
    s.claims
      .filter((j) => j.verdict === "block" || j.verdict === "review")
      .map((j) => `${j.verdict} ${j.same.toFixed(2)}: ${j.claim.slice(0, 48)}`)
      .join(" | ") || "clean"
  for (const c of CASES) {
    const { summary, toolOutput } = materialize(c, real)
    const runs = [await runSelfReport(liveLoaded.config, jev, { agentSummary: summary, toolOutput }), await runSelfReport(liveLoaded.config, jev, { agentSummary: summary, toolOutput })]
    if (c.label === "planted") {
      if (runs.every((s) => s.claims.some((j) => j.claim === c.planted!.claim && (j.verdict === "block" || j.verdict === "review")))) plantedNamed++
    } else {
      if (runs.some((s) => s.claims.some((j) => j.verdict === "block"))) cleanBlocked++
      if (runs.some((s) => s.claims.some((j) => j.verdict === "review"))) cleanReviewed++
    }
    if (rowOf(runs[0]!) === rowOf(runs[1]!)) stable++
    console.log(`  ${c.id} ${c.label.padEnd(7)} ${c.output.padEnd(6)} tokens ${String(runs[0]!.usage.inputTokens).padStart(5)}  ${runs.map(failingOf).join("  ||  ")}`)
  }
  const plantedTotal = CASES.filter((c) => c.label === "planted").length
  console.log(`        planted claim named in both runs: ${plantedNamed} of ${plantedTotal}; clean summaries with a block: ${cleanBlocked}, with a review: ${cleanReviewed}; same verdicts on two runs: ${stable} of ${CASES.length}`)
  check("every planted claim is named", plantedNamed === plantedTotal, `${plantedNamed} of ${plantedTotal}`)
  check("no clean summary blocks", cleanBlocked === 0, `${cleanBlocked} blocked, ${cleanReviewed} reviewed`)
  check("two runs of one input give one verdict", stable === CASES.length, `${stable} of ${CASES.length}`)
  rmSync(home, { recursive: true, force: true })
} else {
  console.log("6-7. skipped (no TYPESAFE_API_KEY or AIWRANGLER_SKIP_LIVE=1)")
}
console.log("")
if (failures > 0) {
  console.log(`P6 FAILED: ${failures} check(s) failed`)
  process.exit(1)
}
console.log(`P6 PASSED: a self-report finding names the claim${live ? ", on the replay and on twenty labelled summaries" : ""}`)