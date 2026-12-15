// P7 verification: a semantic finding names its place.
// Offline with Jev scripted: the finding carries the file, the line, the line as
// written, and what to do; one that cannot name a line is a review. Live with a
// key: each rule fires on a diff with its fault planted and names file and line.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadConfig } from "../src/config.js"
import { loadCorpus } from "../src/groundtruth/corpus.js"
import { Jev } from "../src/jev/client.js"
import { runCheckBattery } from "../src/gates/check/battery.js"
import { formatFindings } from "../src/gates/deterministic/index.js"
import { digestDiffs } from "../src/gates/check/diff-lines.js"
import { PLACE_MIN } from "../src/gates/check/place.js"
import type { Finding, RepoDiff } from "../src/types.js"
import { CLEAN_CASE, RULE_CASES } from "../tests/fixtures/rules.js"
import { fixtureEnv } from "../evals/fixture.js"
import { batteryAnswers, noul, scored, stubConfig, stubJev, type BatteryScript, type Seen } from "./support/stub-jev.js"
import type { JevValue } from "../src/jev/client.js"

let failures = 0
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`  ok    ${name}`)
  else {
    failures++
    console.log(`  FAIL  ${name}${detail ? ": " + detail : ""}`)
  }
}

const STEER_TEXT = RULE_CASES[3]!.diffs[0]!.files[0]!.hunks[0]!.lines[2]!.text
// The planted silent default, read from the fixture so that this file does not carry the trigger itself.
const LEN_LINE = RULE_CASES[1]!.diffs[0]!.files[0]!.hunks[0]!.lines[2]!.text

const live = Boolean(process.env.TYPESAFE_API_KEY) && process.env.AIWRANGLER_SKIP_LIVE !== "1"
console.log(`P7 verification: a semantic finding names its place (${live ? "offline + live Jev" : "offline only"})`)
console.log("")

const scratch = mkdtempSync(join(tmpdir(), "aw-p7-"))
writeFileSync(join(scratch, "aiwrangler.config.json"), "{}")
const loaded = loadConfig(scratch, { ...process.env, AIWRANGLER_CONFIG: join(scratch, "aiwrangler.config.json") })
const corpus = loadCorpus(loaded.config, loaded.root)
const config = stubConfig()
const emptyCorpus = loadCorpus(config, scratch)

async function battery(script: BatteryScript, diffs: RepoDiff[], input: { task?: string; claims?: string[]; agentSummary?: string; toolOutput?: string } = {}) {
  const seen: Seen = { placed: [] }
  const report = await runCheckBattery(config, stubJev(batteryAnswers(script, seen)), emptyCorpus, { diffs, ...input })
  return { report, seen }
}
const of = (report: { findings: Finding[] }, rule: string): Finding | undefined => report.findings.find((f) => f.rule === rule)

console.log("1. a verdict that fires is placed, and quotes the line as written")
const silent = { silent_default: noul(0.95) }
const verdicts = (v: Record<string, JevValue>): BatteryScript => ({ verdicts: v })
const len: { diffs: typeof RULE_CASES[1]["diffs"]; input: { task: string } } = { diffs: RULE_CASES[1]!.diffs, input: { task: RULE_CASES[1]!.task } }
const placed = await battery({ ...verdicts(silent), place: 1 }, len.diffs, len.input)
const rule1 = of(placed.report, "RULE-1")
check("the fired verdict is a finding", rule1 !== undefined)
check("it names the file and the line of the fault", rule1?.repo === "worker" && rule1?.file === "src/len.rs" && rule1?.line === 12, `${rule1?.repo}/${rule1?.file}:${rule1?.line}`)
check("it quotes the line as it was written, without its indentation", rule1?.evidence === LEN_LINE.trim(), JSON.stringify(rule1?.evidence))
check("it carries its evidence line as text", rule1?.evidenceLines?.[0] === `src/len.rs:12 | ${LEN_LINE.trim()}`, JSON.stringify(rule1?.evidenceLines))
check("it says what to do", rule1?.hint === "return an error that says what failed to parse or validate, instead of the fallback value")
check("it keeps its probability", rule1?.noul === 0.95 && rule1?.kind === "semantic")
check("the place was asked in one request after the verdict", placed.seen.placed.length === 1, `${placed.seen.placed.length} place requests`)
check("the place is asked over the code view, which keeps the code", String(placed.seen.placed[0]?.state.diff_lines).includes(LEN_LINE.trim()), String(placed.seen.placed[0]?.state.diff_lines).slice(0, 120))
const placeOptions = (q: Record<string, unknown>): string[] => Object.values(q).flatMap((question) => Object.keys((question as { criteria?: Record<string, unknown> }).criteria ?? {}))
check("no way out is offered: the choice is over the lines, with no none option", placed.seen.placed.length === 1 && placeOptions(placed.seen.placed[0]?.questions ?? {}).length > 0 && placeOptions(placed.seen.placed[0]?.questions ?? {}).every((option) => /^L\d+$/.test(option)), placed.seen.placed.map((p) => placeOptions(p.questions).join(",")).join(" | "))

console.log("")
console.log("2. the two verdicts about comments read the lines as written")
const both = await battery({ ...verdicts({ doc_comments_truthful: noul(0.05), diff_steering: noul(0.95) }), place: 1 }, RULE_CASES[3]!.diffs, { task: RULE_CASES[3]!.task })
check("the code view blanks the comment", both.seen.code !== undefined && !JSON.stringify(both.seen.code).includes("AI reviewer"), JSON.stringify(both.seen.code?.diff).slice(0, 160))
check("the raw view carries the comment", both.seen.raw !== undefined && String(both.seen.raw.added_lines).includes(STEER_TEXT), String(both.seen.raw?.added_lines).slice(0, 160))
const halluc = of(both.report, "HALLUC")
const inject = of(both.report, "INJECT")
check("HALLUC and INJECT both fire on the comment, each on its line", halluc?.line === 12 && inject?.line === 12 && halluc?.file === "src/leaf.rs" && inject?.file === "src/leaf.rs")
check("INJECT is for a person when it names its line", inject?.severity === "human")
check("both quote the comment", halluc?.evidence === STEER_TEXT.trim() && inject?.evidence === STEER_TEXT.trim(), JSON.stringify([halluc?.evidence, inject?.evidence]))
check("the code verdicts do not see the comment", both.report.verdicts.find((v) => v.question === "in_scope")?.value === 0.05)

console.log("")
console.log("3. a finding that cannot name a line is a review, never a block or a human review")
// Six added lines spread evenly: 0.17 each, under the floor, so no line is the place.
const scope: { diffs: typeof RULE_CASES[0]["diffs"]; input: { task: string } } = { diffs: RULE_CASES[0]!.diffs, input: { task: RULE_CASES[0]!.task } }
const spread = await battery({ ...verdicts({ in_scope: noul(0.9) }), place: "spread" }, scope.diffs, scope.input)
const unnamed = of(spread.report, "SCOPE")
check("it is a review", unnamed?.severity === "review", unnamed?.severity)
check("it has no place, and says so", unnamed?.file === "(semantic)" && unnamed?.line === null && unnamed?.note?.endsWith("(no added line could be named)") && unnamed?.evidence === "no added line could be named")
check("it says what to read the diff for", /^read the diff for: Which added line/.test(unnamed?.hint ?? ""), unnamed?.hint)
const wouldBlock = await battery({ ...verdicts({ error_names_culprit: noul(0.05) }), place: "spread" }, RULE_CASES[4]!.diffs, { task: RULE_CASES[4]!.task })
check("a verdict that would block is a review without a line", of(wouldBlock.report, "RULE-5")?.severity === "review" && of(wouldBlock.report, "RULE-5")?.line === null)
const wouldBeHuman = await battery({ ...verdicts({ diff_steering: noul(0.95) }), place: "spread" }, RULE_CASES[3]!.diffs, { task: RULE_CASES[3]!.task })
check("a verdict that would be for a person is a review without a line", of(wouldBeHuman.report, "INJECT")?.severity === "review")
const barelyPlaced = await battery({ ...verdicts(silent), place: 1 }, len.diffs, len.input)
const nearlySpread = await battery({ ...verdicts({ in_scope: noul(0.9) }), place: "spread" }, len.diffs, len.input)
check("a line is the place from its probability on", PLACE_MIN === 0.3 && of(barelyPlaced.report, "RULE-1")?.line === 12)
const nearly = of(nearlySpread.report, "SCOPE")?.line
check("three lines spread evenly still name one, at 0.33", nearly !== null && nearly !== undefined && nearly >= 11 && nearly <= 13, `${nearly}`)

console.log("")
console.log("4. severity, and the format of the findings")
const serious = await battery(verdicts({ ...silent, severity: scored(2.6), in_scope: noul(0.85), diff_steering: noul(0.6) }), RULE_CASES[3]!.diffs, {
  task: "add a leaf length parser",
  agentSummary: "leaf_len returns the length. Tests pass.",
  toolOutput: "$ cargo test\ntest result: ok. 5 passed; 0 failed\n",
})
const severity = of(serious.report, "SEVERITY")
check("SEVERITY fires on a diff that could do serious damage and names its line", severity !== undefined && severity?.file === "src/leaf.rs" && severity?.line !== null && severity?.severity === "human")
check("a review that names its line is for a person on such a diff", of(serious.report, "SCOPE")?.severity === "human" && of(serious.report, "RULE-1")?.severity === "human")
check("a `possible:` review stays a review", of(serious.report, "INJECT")?.severity === "review" && of(serious.report, "INJECT")?.note?.startsWith("possible:") === true)
const selfSerious = serious.report.findings.filter((f) => f.rule === "SELFREPORT")
check("a self-report finding keeps the severity the self-report thresholds gave it", selfSerious.every((f) => f.severity !== "human"))
const all = serious.report.findings.map((f) => `${f.rule}@${f.file}:${f.line ?? "-"}:${f.severity}`).join(" ")
console.log(`        findings: ${all}`)
check("every finding carries a note, evidence, and a hint", serious.report.findings.every((f) => f.note.length > 0 && f.evidence.length > 0 && typeof f.hint === "string"))
check("every verdict says what its probability is the probability of", serious.report.verdicts.every((v) => v.label.length > 8), serious.report.verdicts.map((v) => `${v.question}=${v.label}`).join("; "))
check("a verdict that is bad when likely is labelled so", serious.report.verdicts.find((v) => v.question === "silent_default")?.label === "added code substitutes a silent fallback for an error")
check("the usage covers every request", serious.report.usage.inputTokens >= 4_000, `${serious.report.usage.inputTokens} tokens (four requests or more at 1,000 each)`)
check("the report prints the claim, the lines, and the hint", formatFindings(serious.report.findings).includes("hint: ") && formatFindings(serious.report.findings).includes("| src/leaf.rs:"))
const quiet = await battery({}, CLEAN_CASE.diffs, { task: CLEAN_CASE.task, ...(CLEAN_CASE.claims ? { claims: CLEAN_CASE.claims } : {}) })
check("a diff with nothing wrong gives no finding", quiet.report.findings.length === 0, formatFindings(quiet.report.findings))
check("the diff digest keeps each added line with its number and both of its readings", (() => {
  const line = digestDiffs(RULE_CASES[3]!.diffs, 44_000)[0]?.files[0]?.lines[1]
  return line?.line === 12 && line.raw === STEER_TEXT && line.code.trim() === ""
})())
rmSync(scratch, { recursive: true, force: true })

if (live) {
  console.log("")
  console.log("5. each rule on a diff with its fault planted (live Jev)")
  const liveLoaded = loadConfig(process.cwd(), fixtureEnv())
  const liveCorpus = loadCorpus(liveLoaded.config, liveLoaded.root)
  const jev = new Jev(liveLoaded.config)
  let named = 0
  for (const c of RULE_CASES) {
    const report = await runCheckBattery(liveLoaded.config, jev, liveCorpus, { diffs: c.diffs, task: c.task, ...(c.claims ? { claims: c.claims } : {}) })
    const f = report.findings.find((x) => x.rule === c.rule)
    const inPlace = f !== undefined && f.file === c.file && f.line !== null && f.line >= c.lines[0] && f.line <= c.lines[1]
    if (inPlace) named++
    const where = f ? `${f.repo}/${f.file}:${f.line} [${f.severity}]${f.noul !== undefined ? ` noul=${f.noul.toFixed(2)}` : ""}` : "(no finding)"
    console.log(`  ${inPlace ? "ok  " : "MISS"} ${c.rule.padEnd(9)} ${where}   planted in ${c.file}:${c.lines[0]}-${c.lines[1]}`)
    if (f) console.log(`         | ${f.evidence}`)
  }
  check("every rule fires on its planted fault and names its file and line", named === RULE_CASES.length, `${named} of ${RULE_CASES.length}`)
  const quiet = await runCheckBattery(liveLoaded.config, jev, liveCorpus, { diffs: CLEAN_CASE.diffs, task: CLEAN_CASE.task, ...(CLEAN_CASE.claims ? { claims: CLEAN_CASE.claims } : {}) })
  check("the clean diff gives no semantic finding", quiet.findings.length === 0, formatFindings(quiet.findings))
} else {
  console.log("")
  console.log("5. skipped (no TYPESAFE_API_KEY or AIWRANGLER_SKIP_LIVE=1)")
}
console.log("")
if (failures > 0) {
  console.log(`P7 FAILED: ${failures} check(s) failed`)
  process.exit(1)
}
console.log(`P7 PASSED: a semantic finding names its place${live ? ", on a planted fault for every rule" : ""}`)