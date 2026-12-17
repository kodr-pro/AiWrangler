// Text for the owner (and the agent) from a Review: the pending list, the full
// status report, the judged diff with findings marked, and the ledger log.
import type { AckLedgerEntry, GateLedgerEntry, LedgerEntry } from "./ledger.js"
import {
  byRule,
  cliScope,
  excerptFor,
  inspectCommands,
  isRealFile,
  repoDiffCommands,
  shq,
  gitDiffCommand,
  type Review,
  type ReviewFinding,
  type TreeState,
} from "./review.js"
import type { SnapshotFile } from "./gates/check/snapshot.js"

const CODES = {
  bold: [1, 22],
  dim: [2, 22],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  blue: [34, 39],
  magenta: [35, 39],
  cyan: [36, 39],
} as const

export type Style = keyof typeof CODES
export type Paint = (style: Style | Style[], text: string) => string

export function painter(on: boolean): Paint {
  if (!on) return (_style, text) => text
  return (style, text) => {
    const styles = Array.isArray(style) ? style : [style]
    return styles.reduce((t, s) => `\u001b[${CODES[s][0]}m${t}\u001b[${CODES[s][1]}m`, text)
  }
}

export const plain: Paint = painter(false)

/** Colour only for a terminal, never when NO_COLOR is set; FORCE_COLOR turns it on. */
export function colorWanted(stream: { isTTY?: boolean }, env: Record<string, string | undefined> = process.env): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0") return true
  return stream.isTTY === true && env.TERM !== "dumb"
}

const SEVERITY_STYLE: Record<string, Style[]> = { block: ["red", "bold"], human: ["magenta", "bold"], review: ["yellow"] }

function sev(paint: Paint, severity: string): string {
  return paint(SEVERITY_STYLE[severity] ?? ["bold"], severity)
}

const ACTION_LABEL: Record<string, string> = {
  pass: "PASS",
  fix: "FIX REQUIRED",
  human: "HUMAN REVIEW",
  degraded: "DEGRADED / UNVERIFIED",
  clarify: "CLARIFY",
}

function actionLabel(paint: Paint, entry: GateLedgerEntry, width = 0): string {
  const label = (ACTION_LABEL[entry.action] ?? entry.action.toUpperCase()).padEnd(width)
  const style: Style[] = entry.action === "pass" ? ["green", "bold"] : entry.action === "fix" ? ["red", "bold"] : ["magenta", "bold"]
  return paint(style, label)
}

export function treeLine(paint: Paint, tree: TreeState): string {
  switch (tree.state) {
    case "matches":
      return paint("green", "matches the checked diff")
    case "matches-legacy":
      return paint(
        "yellow",
        "matches the checked diff, but this run was hashed before 0.1.8: the next wrangler_check hashes deleted lines too and will not see an ack on this hash. Re-run wrangler_check, then ack the new hash.",
      )
    case "changed":
      return paint(
        ["red", "bold"],
        `CHANGED since this check (now ${tree.currentHash.slice(0, 16)}): an ack on this hash does not apply to the current tree. Re-run wrangler_check.`,
      )
    case "clean":
      return paint("yellow", "no dirty files now: the change was committed or reverted; an ack on this hash applies to nothing")
    case "unknown":
      return paint("dim", `not checked (${tree.reason})`)
  }
}

function place(f: ReviewFinding): string {
  return f.file === undefined ? f.subject : `${f.repo}/${f.file}:${f.line ?? "-"}`
}

/** The verdict behind a finding, read as what its number is the probability (or score) of. */
export function verdictLine(f: ReviewFinding): string | undefined {
  const v = f.verdict
  const conf = f.confidence !== undefined ? ` conf ${f.confidence.toFixed(2)}` : ""
  if ((f.question === "severity" || f.rule === "SEVERITY") && v) return `score ${v.noul.toFixed(2)} of 3${conf}: ${v.label ?? f.label ?? "damage if wrong"}`
  if (f.noul !== undefined) {
    const label = f.label ?? v?.label
    return `p=${f.noul.toFixed(2)}${conf}${label ? ` that: ${label}` : ""}`
  }
  if (v) return `p=${v.noul.toFixed(2)}${conf} that: ${v.label ?? v.question}`
  if (f.confidence !== undefined) return `confidence ${f.confidence.toFixed(2)}`
  return undefined
}

function excerptLines(paint: Paint, review: Review, f: ReviewFinding, indent: string): string[] {
  const ex = excerptFor(review, f)
  if (!ex) return []
  const width = Math.max(...ex.lines.map((l) => String(l.line ?? "").length), 3)
  const out = [`${indent}${paint("dim", ex.source === "tree" ? "code (working tree; + marks a line this diff adds):" : "code (from the judged diff snapshot):")}`]
  for (const l of ex.lines) {
    const n = String(l.line ?? "").padStart(width)
    const mark = l.target ? paint(["magenta", "bold"], "->") : "  "
    const sign = l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "
    const text = l.text.length > 160 ? l.text.slice(0, 160) + "..." : l.text
    const body = `${n} ${sign} ${text}`
    const styled = l.target ? paint("bold", body) : l.kind === "add" ? paint("green", body) : l.kind === "del" ? paint("red", body) : paint("dim", body)
    out.push(`${indent}${mark} ${styled}`)
  }
  return out
}

/** Everything one finding knows: place, verdict, why, the quoted lines, the code, what to do, how to look. */
export function findingDetail(
  paint: Paint,
  review: Review,
  f: ReviewFinding,
  opts: {
    /** `false` leaves the code out; a number says the code is the one shown with that finding. */
    excerpt?: boolean | number
    /** `editor` prints only the command that opens the line, for a file whose git command was just shown. */
    commands?: boolean | "editor"
    indent?: string
    cwd?: string
  } = {},
): string[] {
  const i = opts.indent ?? "    "
  const out: string[] = []
  const kind = f.kind ? `, ${f.kind}` : ""
  out.push(`${i}${paint("cyan", `[${f.index}]`)} ${paint("bold", place(f))}  ${f.rule} [${sev(paint, f.severity)}${kind}]`)
  const j = i + "    "
  if (f.acknowledged) out.push(`${j}${paint("green", "owner-acknowledged on this run")}`)
  if (f.ackedLater) {
    out.push(`${j}${paint("green", `acked at ${f.ackedLater.ts} by ${f.ackedLater.by ?? "?"}${f.ackedLater.confirmation ? ` (${f.ackedLater.confirmation})` : ""}; the next wrangler_check on this diff applies it`)}`)
  }
  if (!f.detailed) {
    out.push(`${j}${paint("dim", "details were not recorded by the AiWrangler version that ran this check; re-run wrangler_check for them")}`)
  }
  const v = verdictLine(f)
  if (v) out.push(`${j}${paint("dim", "verdict:")} ${v}`)
  if (f.note) out.push(`${j}${paint("dim", "why:")}     ${f.note}`)
  if (f.claim) out.push(`${j}${paint("dim", "claim:")}   ${f.claim}`)
  const quoted = f.evidenceLines && f.evidenceLines.length > 0 ? f.evidenceLines : f.evidence ? [f.evidence] : []
  for (const [k, q] of quoted.entries()) out.push(`${j}${paint("dim", k === 0 ? "quote:" : "      ")}   ${q}`)
  if (typeof opts.excerpt === "number") out.push(`${j}${paint("dim", `code:    shown with [${opts.excerpt}] above`)}`)
  else if (opts.excerpt !== false) out.push(...excerptLines(paint, review, f, j))
  if (f.hint) out.push(`${j}${paint("dim", "do:")}      ${f.hint}`)
  if (opts.commands === "editor") {
    const open = inspectCommands(review, f, opts.cwd).filter((c) => c.startsWith("${EDITOR"))
    if (open.length > 0) out.push(`${j}${paint("dim", "open:")}    ${paint("cyan", open[0]!)}`)
  } else if (opts.commands !== false) {
    const cmds = inspectCommands(review, f, opts.cwd)
    out.push(`${j}${paint("dim", "inspect:")}`)
    for (const c of cmds) out.push(`${j}  ${paint("cyan", c)}`)
  }
  return out
}

/**
 * Detail for a run of findings, without repeating what was just shown: a
 * finding whose line the previous excerpt of its file covered points at it,
 * and the git command for a file is printed once.
 */
export function findingsDetail(
  paint: Paint,
  review: Review,
  findings: ReviewFinding[],
  opts: { excerpt?: boolean; commands?: boolean; indent?: string; cwd?: string } = {},
): string[] {
  const shown = new Map<string, { from: number; to: number; index: number }>()
  const commanded = new Set<string>()
  const out: string[] = []
  for (const f of findings) {
    const key = `${f.repo}\u0000${f.file ?? ""}`
    const prev = shown.get(key)
    let excerpt: boolean | number = opts.excerpt ?? true
    if (excerpt !== false && typeof f.line === "number" && isRealFile(f.file)) {
      if (prev && f.line >= prev.from && f.line <= prev.to) excerpt = prev.index
      else shown.set(key, { from: f.line - 3, to: f.line + 3, index: f.index })
    }
    let commands: boolean | "editor" = opts.commands ?? true
    if (commands !== false && isRealFile(f.file)) {
      if (commanded.has(key)) commands = "editor"
      else commanded.add(key)
    }
    out.push(
      ...findingDetail(paint, review, f, {
        excerpt,
        commands,
        ...(opts.indent !== undefined ? { indent: opts.indent } : {}),
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      }),
    )
  }
  return out
}

function filesTable(paint: Paint, review: Review, indent = "  "): string[] {
  const files = review.entry.files ?? []
  if (files.length === 0) return [`${indent}(no file list recorded)`]
  const w = Math.max(...files.map((f) => f.repo.length))
  return files.map(
    (f) => `${indent}${paint("green", `+${f.added}`.padStart(6))} ${paint("red", `-${f.removed}`.padStart(6))}  ${f.repo.padEnd(w)}  ${f.path}`,
  )
}

function header(paint: Paint, review: Review, title: string): string[] {
  const e = review.entry
  return [
    `${paint("bold", title)}  ${actionLabel(paint, e)}  ${paint("dim", `(${e.kind} at ${e.ts}${review.isLatest ? ", latest run" : ""})`)}`,
    `diffHash: ${review.diffHash}`,
    `tree:     ${treeLine(paint, review.tree)}`,
    `snapshot: ${review.snapshot.present ? review.snapshot.path : paint("yellow", "not kept (only the 20 latest are); `aiwrangler diff --live` reads the working tree")}`,
  ]
}

/**
 * The pending human-review list. The owner gets the commands to look and to
 * ack; the agent gets the same detail and is told it cannot answer the prompt.
 */
export function formatPending(review: Review, opts: { audience: "owner" | "agent"; paint?: Paint; brief?: boolean; cwd?: string }): string {
  const paint = opts.paint ?? plain
  const e = review.entry
  if (opts.brief) {
    const out = [`pending human review (check at ${e.ts}, action: ${e.action})`, `diffHash: ${review.diffHash}`]
    if (review.pending.length === 0) out.push("", "no pending human-severity findings on the latest recorded diff")
    else {
      out.push("", "findings needing the owner's eyes:")
      for (const f of review.pending) out.push(`  ${f.rule}  ${f.subject}  [${f.severity}]`)
    }
    return out.join("\n")
  }
  const out = header(paint, review, "AIWRANGLER ack")
  const files = e.files ?? []
  out.push(`files (${files.length}):`, ...filesTable(paint, review))
  if (review.block.length > 0 || review.review.length > 0) {
    out.push(
      "",
      paint(
        review.block.length > 0 ? ["red", "bold"] : "yellow",
        `also on this diff: ${review.block.length} block, ${review.review.length} review finding(s). An ack never covers them; ${review.block.length > 0 ? "block findings must be fixed before this can pass" : "they still route the check to FIX"}.`,
      ),
      `  see them with: aiwrangler status${cliScope(review, opts.cwd)}`,
    )
  }
  if (review.pending.length === 0) {
    out.push("", "no pending human-severity findings on this diff")
    if (e.action === "human") {
      out.push(
        review.loop.open
          ? "(the human verdict came from the retry circuit breaker; see `aiwrangler status`, and `aiwrangler loop-reset --note TEXT` clears it)"
          : "(the human verdict came from the semantic layer; re-run wrangler_check to re-confirm)",
      )
    }
    return out.join("\n")
  }
  const groups = byRule(review.pending)
  const ackedLater = review.pending.filter((f) => f.ackedLater !== undefined).length
  out.push(
    "",
    paint("bold", `needs your review: ${groups.length} rule(s), ${review.pending.length} finding(s)`) +
      (ackedLater > 0 ? paint("green", `  (${ackedLater} already acked since this check; the next wrangler_check applies it)`) : ""),
  )
  for (const g of groups) {
    out.push("", `  ${paint(["magenta", "bold"], g.rule)}  ${g.findings.length} place(s)${g.findings.length > 1 ? `; acking ${g.rule} covers all ${g.findings.length}` : ""}`)
    out.push(...findingsDetail(paint, review, g.findings, { ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}) }))
  }
  const rules = groups.map((g) => g.rule).slice(0, 8).join(",")
  const scope = cliScope(review, opts.cwd)
  out.push("")
  if (opts.audience === "owner") {
    out.push(
      paint("bold", "next:"),
      `  ${paint("cyan", `aiwrangler review${scope}`.padEnd(40))} walk through these one at a time, then ack`,
      `  ${paint("cyan", `aiwrangler diff${scope}`.padEnd(40))} the whole judged diff, findings marked`,
      `  ${paint("cyan", `aiwrangler ack${scope} --rules ${rules}`.padEnd(40))} acknowledge after reviewing (you type yes)`,
      "the ack binds to the diffHash above and is void if the diff changes.",
      "block-severity findings can never be acknowledged; fix them instead.",
    )
  } else {
    out.push(
      "the agent cannot answer the approval prompt. Call wrangler_ack with those rules to ask the owner in the editor,",
      `or the owner can run \`aiwrangler ack --rules ${rules}\` in a terminal (\`aiwrangler review\` walks them through it).`,
      "the ack binds to the diffHash above and is void if the diff changes.",
      "block-severity findings can never be acknowledged; fix them instead.",
    )
  }
  return out.join("\n")
}

/** The whole recorded run, as the check reported it, plus what has happened since. */
export function formatStatus(review: Review, opts: { paint?: Paint; cwd?: string } = {}): string {
  const paint = opts.paint ?? plain
  const e = review.entry
  const out = header(paint, review, "AIWRANGLER status")
  const meta: string[] = [`model ${e.model}`, `corpus ${e.corpusHash.slice(0, 12)}`]
  if (e.sessionID) meta.push(`session ${e.sessionID}`)
  if (e.examinedFiles !== undefined && e.examinedFiles !== null) meta.push(`semantic examined ${e.examinedFiles} file(s)`)
  if (e.usage) meta.push(`${e.usage.inputTokens} in / ${e.usage.outputTokens} out tokens`)
  out.push(paint("dim", meta.join("  ")))
  if (e.thresholds) {
    const t = e.thresholds
    out.push(paint("dim", `thresholds: act>=${t.actionThreshold} review>=${t.reviewThreshold} self-report block<=${t.selfReportBlockAt} review<=${t.selfReportReviewAt}`))
  }
  if (e.overridesActive) out.push(paint("yellow", "runtime overrides were ACTIVE for this run"))
  if (review.overridesNow) out.push(paint("yellow", "runtime overrides are ACTIVE now (`aiwrangler override` shows them)"))
  out.push("", `files (${(e.files ?? []).length}):`, ...filesTable(paint, review))

  if ((e.reasons ?? []).length > 0) {
    out.push("", paint("bold", "routing reasons:"))
    for (const r of e.reasons ?? []) out.push(`  - ${r}`)
  }
  const verdicts = (e.verdicts ?? []).filter((v) => !v.question.startsWith("self_report"))
  if (verdicts.length > 0) {
    out.push("", paint("bold", "semantic verdicts:"))
    for (const v of verdicts) {
      const value = v.question === "severity" ? `${v.noul.toFixed(2)}/3` : v.noul.toFixed(2)
      out.push(`  ${v.question.padEnd(26)} ${value.padStart(6)}  ${v.label ? `probability that: ${v.label}` : ""}${v.subject ? `  [${v.subject}]` : ""}`)
    }
  }
  const sr = e.selfReport
  if (sr) {
    const t = sr.toolOutput
    out.push(
      "",
      paint("bold", `self-report: ${sr.claimsJudged} claim(s) judged, ${sr.claimsLeftOut} left out, ${sr.failing.length} failing`) +
        paint("dim", `; tool output ${t.shown} of ${t.total} chars${t.truncated ? " (TRUNCATED)" : ""}`),
    )
    if (sr.claims.length > 0) out.push(paint("dim", "     #  is result     same  verdict      claim"))
    for (const c of sr.claims) {
      const failing = c.verdict === "block" || c.verdict === "review"
      out.push(`  ${String(c.index).padStart(4)}  ${c.isResult.toFixed(2).padStart(9)}  ${c.same.toFixed(2).padStart(7)}  ${(failing ? sev(paint, c.verdict) : c.verdict).padEnd(11)}  ${c.claim}`)
      if (failing) for (const l of c.evidenceLines) out.push(paint("dim", `         ${l.slice(0, 160)}`))
    }
  }
  for (const severity of ["block", "human", "review"] as const) {
    const fs = review.findings.filter((f) => f.severity === severity)
    if (fs.length === 0) continue
    out.push("", `${sev(paint, severity.toUpperCase())} (${fs.length}):`)
    out.push(...findingsDetail(paint, review, fs, { excerpt: severity !== "review", commands: false, indent: "  ", ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}) }))
  }
  if (review.findings.length === 0) out.push("", "no findings")
  if (review.acks.length > 0) {
    out.push("", paint("bold", "acks on this diff:"))
    for (const a of review.acks) out.push(`  ${ackLine(a)}`)
  }
  if (review.loop.cycles > 0) {
    out.push("", `retry loop: ${review.loop.cycles} cycle(s) recorded${review.loop.open ? paint(["red", "bold"], "; CIRCUIT BREAKER OPEN (aiwrangler loop-reset --note TEXT clears it)") : ""}`)
  }
  const scope = cliScope(review, opts.cwd)
  const next: [string, string][] = [
    [`aiwrangler diff${scope}`, "the judged diff with these findings marked"],
    ...(review.pending.length > 0 ? [[`aiwrangler review${scope}`, "go through the human-review findings and ack"] as [string, string]] : []),
    ["aiwrangler log", "earlier runs, acks, overrides, resets"],
  ]
  const w = Math.max(...next.map(([c]) => c.length)) + 3
  out.push("", paint("bold", "next:"), ...next.map(([c, why]) => `  ${paint("cyan", c.padEnd(w))}${why}`))
  return out.join("\n")
}

function ackLine(a: AckLedgerEntry): string {
  return `${a.ts}  rules ${a.rules.join(",")}  by ${a.by ?? "?"}${a.confirmation ? ` (${a.confirmation})` : ""}${a.note ? `  note: ${a.note}` : ""}`
}

// ---- diff ---------------------------------------------------------------------

export interface DiffView {
  file?: string
  paint?: Paint
}

export function fileMatches(want: string | undefined, repo: string, path: string): boolean {
  if (want === undefined) return true
  const w = want.replace(/^\.\//, "")
  return path === w || `${repo}/${path}` === w || path.endsWith("/" + w)
}

/** The snapshot of the judged diff, with every finding marked at its line. */
export function formatSnapshotDiff(review: Review, opts: DiffView = {}): string {
  const paint = opts.paint ?? plain
  const parsed = review.snapshot.parsed
  if (!parsed) return "aiwrangler: no snapshot kept for this diff; `aiwrangler diff --live` reads the working tree"
  const files = parsed.files.filter((f) => fileMatches(opts.file, f.repo, f.path))
  if (files.length === 0) return `aiwrangler: no file matching ${opts.file} in the snapshot of ${review.diffHash.slice(0, 16)}`
  const at = new Map<string, ReviewFinding[]>()
  const fileLevel = new Map<string, ReviewFinding[]>()
  const loose: ReviewFinding[] = []
  for (const f of review.findings) {
    if (!isRealFile(f.file)) {
      loose.push(f)
      continue
    }
    const key = `${f.repo}\u0000${f.file}`
    if (typeof f.line === "number") at.set(`${key}\u0000${f.line}`, [...(at.get(`${key}\u0000${f.line}`) ?? []), f])
    else fileLevel.set(key, [...(fileLevel.get(key) ?? []), f])
  }
  const mark = (fs: ReviewFinding[]): string =>
    fs.map((f) => `${paint(SEVERITY_STYLE[f.severity] ?? ["bold"], `<-- [${f.index}] ${f.rule} ${f.severity}`)}${f.acknowledged ? paint("green", " (acked)") : ""}`).join(" ")

  const out: string[] = [
    paint("dim", `judged diff ${review.diffHash.slice(0, 16)} (${review.entry.kind} at ${review.entry.ts}); tree: `) + treeLine(paint, review.tree),
  ]
  if (opts.file === undefined && loose.length > 0) {
    out.push("", paint("bold", "findings not tied to a line:"))
    for (const f of loose) out.push(`  ${paint(SEVERITY_STYLE[f.severity] ?? ["bold"], `[${f.index}] ${f.rule} ${f.severity}`)}  ${f.note ?? f.subject}`)
  }
  for (const file of files) out.push("", ...snapshotFileLines(paint, file, at, fileLevel, mark))
  if (parsed.truncated) out.push("", paint("yellow", "... the snapshot was cut at 200,000 characters; `aiwrangler diff --live` shows the rest"))
  return out.join("\n")
}

function snapshotFileLines(
  paint: Paint,
  file: SnapshotFile,
  at: Map<string, ReviewFinding[]>,
  fileLevel: Map<string, ReviewFinding[]>,
  mark: (fs: ReviewFinding[]) => string,
): string[] {
  const key = `${file.repo}\u0000${file.path}`
  const out = [paint("bold", `## ${file.repo} ${file.path}`) + "  " + (file.binary ? paint("dim", "(binary)") : `${paint("green", `+${file.added}`)}/${paint("red", `-${file.removed}`)}`)]
  const level = fileLevel.get(key)
  if (level) out.push(`   ${mark(level)}`)
  const width = Math.max(4, ...file.hunks.flatMap((h) => h.lines.map((l) => String(l.line ?? "").length)))
  for (const h of file.hunks) {
    out.push(paint("cyan", h.header))
    for (const l of h.lines) {
      const n = String(l.line ?? "").padStart(width)
      const sign = l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "
      const body = `${sign}${n} | ${l.text}`
      const styled = l.kind === "add" ? paint("green", body) : l.kind === "del" ? paint("red", body) : paint("dim", body)
      const fs = l.kind !== "del" && l.line !== undefined ? at.get(`${key}\u0000${l.line}`) : undefined
      out.push(fs ? `${styled}   ${mark(fs)}` : styled)
    }
  }
  return out
}

export function formatStat(review: Review, opts: { paint?: Paint; file?: string } = {}): string {
  const paint = opts.paint ?? plain
  const files = (review.entry.files ?? []).filter((f) => fileMatches(opts.file, f.repo, f.path))
  const added = files.reduce((n, f) => n + f.added, 0)
  const removed = files.reduce((n, f) => n + f.removed, 0)
  const counts = new Map<string, number>()
  for (const f of review.findings) if (isRealFile(f.file)) counts.set(`${f.repo}\u0000${f.file}`, (counts.get(`${f.repo}\u0000${f.file}`) ?? 0) + 1)
  const w = Math.max(0, ...files.map((f) => f.repo.length))
  const out = [`diff ${review.diffHash.slice(0, 16)}: ${files.length} file(s), ${paint("green", `+${added}`)} ${paint("red", `-${removed}`)}; tree: ${treeLine(paint, review.tree)}`]
  for (const f of files) {
    const n = counts.get(`${f.repo}\u0000${f.path}`)
    out.push(`  ${paint("green", `+${f.added}`.padStart(6))} ${paint("red", `-${f.removed}`.padStart(6))}  ${f.repo.padEnd(w)}  ${f.path}${n ? paint("magenta", `  (${n} finding(s))`) : ""}`)
  }
  return out.join("\n")
}

/** The git commands that show this diff in each repo, exactly as to type them. */
export function formatDiffCommands(review: Review, opts: { file?: string } = {}): string {
  const out: string[] = [`# diff ${review.diffHash.slice(0, 16)}: the working tree ${review.tree.state === "matches" || review.tree.state === "matches-legacy" ? "is still this diff" : `is ${review.tree.state} relative to it`}`]
  for (const r of repoDiffCommands(review, (repo, path) => fileMatches(opts.file, repo, path))) {
    out.push(`# ${r.repo}`)
    if (r.tracked.length > 0) out.push(`git -C ${shq(r.dir)} diff HEAD -- ${r.tracked.map(shq).join(" ")}`)
    for (const p of r.untracked) out.push(gitDiffCommand(r.dir, p, false))
  }
  out.push(`# the snapshot the gate judged:`, review.snapshot.present ? `less ${shq(review.snapshot.path)}` : "# (not kept)")
  return out.join("\n")
}

// ---- log ----------------------------------------------------------------------

export function formatLog(entries: LedgerEntry[], opts: { paint?: Paint; kind?: string; limit?: number } = {}): string {
  const paint = opts.paint ?? plain
  const picked = entries.filter((e) => (opts.kind ? e.kind === opts.kind : true)).slice(-(opts.limit ?? 20))
  if (picked.length === 0) return "ledger: no entries" + (opts.kind ? ` of kind ${opts.kind}` : "")
  const out: string[] = []
  for (const e of picked) {
    const ts = paint("dim", e.ts.replace(/\.\d+Z$/, "Z"))
    switch (e.kind) {
      case "check":
      case "plan": {
        const count = (s: string) => (e.findings ?? []).filter((f) => f.severity === s && !f.acknowledged).length
        const acked = (e.findings ?? []).filter((f) => f.acknowledged).length
        const hash = e.diffHash ? e.diffHash.slice(0, 12) : "-".repeat(12)
        out.push(
          `${ts}  ${e.kind.padEnd(10)} ${actionLabel(paint, e, 12)}  ${paint("cyan", hash)}  ${(e.files ?? []).length} file(s)  ` +
            `${count("block")} block, ${count("human")} human, ${count("review")} review${acked > 0 ? `, ${acked} acked` : ""}`,
        )
        break
      }
      case "ack":
        out.push(`${ts}  ${"ack".padEnd(10)} ${paint("cyan", e.diffHash.slice(0, 12))}  rules ${e.rules.join(",")}  by ${e.by ?? "?"}${e.confirmation ? `/${e.confirmation}` : ""}${e.note ? `  note: ${e.note}` : ""}`)
        break
      case "override":
        out.push(`${ts}  ${"override".padEnd(10)} by ${e.source}${e.confirmation ? `/${e.confirmation}` : ""}  ${JSON.stringify(e.changes)}${e.note ? `  note: ${e.note}` : ""}`)
        break
      case "loop-reset":
        out.push(`${ts}  ${"loop-reset".padEnd(10)} by ${e.by}${e.confirmation ? `/${e.confirmation}` : ""}  ${e.cycles} cycle(s)${e.note ? `  note: ${e.note}` : ""}`)
        break
      case "notice":
        out.push(`${ts}  ${"notice".padEnd(10)} ${e.message}`)
        break
    }
  }
  out.push(paint("dim", "`aiwrangler status --diff-hash HASH` shows one run in full"))
  return out.join("\n")
}

// ---- json ---------------------------------------------------------------------

/** The review as data: every finding with its place, verdict, excerpt, and inspect commands. */
export function reviewJson(review: Review, cwd = process.cwd()): Record<string, unknown> {
  const e = review.entry
  return {
    diffHash: review.diffHash,
    kind: e.kind,
    checkedAt: e.ts,
    action: e.action,
    isLatest: review.isLatest,
    tree: review.tree,
    snapshot: review.snapshot.present ? { path: review.snapshot.path } : null,
    files: e.files ?? [],
    reasons: e.reasons ?? [],
    pending: review.pending.map((f) => f.index),
    findings: review.findings.map((f) => ({
      index: f.index,
      rule: f.rule,
      severity: f.severity,
      kind: f.kind ?? null,
      repo: f.repo,
      file: f.file ?? null,
      line: f.line ?? null,
      absPath: f.absPath ?? null,
      acknowledged: f.acknowledged === true,
      ackedLater: f.ackedLater ?? null,
      detailed: f.detailed,
      note: f.note ?? null,
      evidence: f.evidence ?? null,
      evidenceLines: f.evidenceLines ?? [],
      claim: f.claim ?? null,
      hint: f.hint ?? null,
      noul: f.noul ?? null,
      confidence: f.confidence ?? null,
      verdict: verdictLine(f) ?? null,
      excerpt: excerptFor(review, f),
      commands: inspectCommands(review, f, cwd),
    })),
    verdicts: e.verdicts ?? [],
    selfReport: e.selfReport ?? null,
    acks: review.acks,
    loop: review.loop,
    overridesNow: review.overridesNow,
  }
}

// ---- approval prompt ----------------------------------------------------------

/** What the owner approves: the findings the named rules cover on that diff, and whether the tree is still that diff. */
export function ackSummary(review: Review, input: { rules: string[]; note?: string }): string {
  const covers = (rule: string) => input.rules.includes(rule) || input.rules.includes("*")
  const human = review.findings.filter((f) => f.severity === "human")
  const covered = human.filter((f) => covers(f.rule))
  const uncovered = human.filter((f) => !covers(f.rule) && !f.acknowledged)
  const unknownRules = input.rules.filter((r) => r !== "*" && !human.some((f) => f.rule === r))
  const out = [
    "AiWrangler: approve acknowledging these HUMAN REVIEW findings?",
    `rules: ${input.rules.join(", ")}`,
    `diffHash: ${review.diffHash}`,
    `tree: ${treeLine(plain, review.tree)}`,
    ...(input.note ? [`note: ${input.note}`] : []),
  ]
  if (human.length === 0) out.push("findings on that diff:", "  (no human-severity rows stored on that run)")
  else if (covered.length === 0) out.push("these rules cover no human-severity finding on that diff")
  else {
    out.push(`findings these rules cover (${covered.length}):`)
    for (const f of covered.slice(0, 12)) {
      out.push(`  ${f.rule}  ${f.subject}  [${f.severity}]`)
      if (f.note) out.push(`    why: ${f.note.slice(0, 200)}`)
      const q = f.evidenceLines?.[0] ?? f.evidence
      if (q) out.push(`    quote: ${q.slice(0, 200)}`)
    }
    if (covered.length > 12) out.push(`  ... and ${covered.length - 12} more (aiwrangler ack lists them all)`)
  }
  if (unknownRules.length > 0) out.push(`rules with no human-severity finding on that diff: ${unknownRules.join(", ")}`)
  if (uncovered.length > 0) out.push(`not covered, still pending: ${byRule(uncovered).map((g) => `${g.rule} x${g.findings.length}`).join(", ")}`)
  if (review.block.length > 0) out.push(`block findings on that diff, never ackable: ${review.block.length}`)
  out.push(
    "The agent cannot answer this prompt. Approve only if you reviewed the diff.",
    "Block-severity findings are never covered. A diff change voids the ack.",
  )
  return out.join("\n")
}
