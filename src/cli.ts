#!/usr/bin/env node
// Owner CLI: look at what the gate judged (ack list, review, diff, status, log,
// config), and the human-only writes (acks, runtime overrides, the retry
// breaker). In Cursor and opencode the MCP server asks in the editor instead.
// --yes is rejected: a flag is not a human.
//
//   aiwrangler ack [--dir DIR] [--rules RULE[,RULE...]] [--note TEXT] [--diff-hash HEX] [--brief] [--json]
//   aiwrangler review [--dir DIR] [--diff-hash HEX] [--note TEXT]
//   aiwrangler diff [--dir DIR] [--diff-hash HEX] [--file PATH] [--live | --stat | --commands]
//   aiwrangler status [--dir DIR] [--diff-hash HEX] [--json]
//   aiwrangler log [--dir DIR] [--kind KIND] [-n N]
//   aiwrangler config [--dir DIR]
//   aiwrangler override [--dir DIR] [--set JSON] [--clear] [--note TEXT]
//   aiwrangler loop-reset [--dir DIR] --note TEXT
//   aiwrangler version
import { spawnSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { createInterface } from "node:readline"
import { resolve } from "node:path"
import type { Readable, Writable } from "node:stream"
import { pathToFileURL } from "node:url"
import { parseArgs, type ParseArgsConfig } from "node:util"
import { confirmHuman, NON_TTY_REFUSAL, YES_FLAG_REFUSAL } from "./confirm.js"
import {
  acknowledgeFindings,
  configReport,
  listPendingAck,
  loopResetGate,
  planAck,
  planLoopReset,
  planOverride,
  reportOverrides,
  resolveGateDir,
  writeOverrides,
} from "./core.js"
import { loadConfig } from "./config.js"
import { git } from "./git/diff.js"
import { Ledger } from "./ledger.js"
import { RuntimeOverridesSchema, type RuntimeOverrides } from "./overrides.js"
import {
  colorWanted,
  fileMatches,
  findingsDetail,
  formatDiffCommands,
  formatLog,
  formatPending,
  formatSnapshotDiff,
  formatStat,
  formatStatus,
  painter,
  reviewJson,
  treeLine,
  type Paint,
} from "./present.js"
import { byRule, loadReview, repoDiffCommands, shq, type Review } from "./review.js"
import { packageVersion } from "./version.js"

export interface CliIO {
  input: Readable & { isTTY?: boolean }
  output: Writable & { isTTY?: boolean }
  error: Writable
}

const HELP = `aiwrangler: the owner's view of what the gate judged, and the writes only a human may make.

Inside Cursor or opencode, prefer the MCP tools: a write asks you in the
editor (elicitation) or a desktop dialog. This CLI is the terminal path.
It asks you to type yes on a TTY. --yes does not authorize a write.

Look (read-only):
  aiwrangler ack [--dir DIR] [--diff-hash HEX] [--brief] [--json]
  aiwrangler review [--dir DIR] [--diff-hash HEX] [--note TEXT]
  aiwrangler diff [--dir DIR] [--diff-hash HEX] [--file PATH] [--live | --stat | --commands]
  aiwrangler status [--dir DIR] [--diff-hash HEX] [--json]
  aiwrangler log [--dir DIR] [--kind check|plan|ack|override|loop-reset|notice] [-n N]
  aiwrangler config [--dir DIR]
  aiwrangler version

Write (you type yes):
  aiwrangler ack [--dir DIR] --rules RULE[,RULE...] [--note TEXT] [--diff-hash HEX]
  aiwrangler override [--dir DIR] [--set JSON] [--clear] [--note TEXT]
  aiwrangler loop-reset [--dir DIR] --note TEXT

ack with no --rules lists each pending human finding: its place, verdict,
the line it quotes, the code around it, what to do, and the exact commands
to inspect it. It also says whether the working tree is still the diff that
was checked.
review walks through those findings one rule at a time (diff, open in
$EDITOR, ack or skip), then asks you to type yes once.
diff shows the diff the gate judged with every finding marked at its line;
--live reads the working tree with git, --stat lists the files, --commands
prints the git commands that show it.
status reprints the whole recorded run: verdicts, self-report claims, every
finding, acks, and the retry breaker.
log lists earlier runs, acks, overrides, and breaker resets.
--diff-hash takes the full hash or a unique prefix of 8 or more characters;
without it the latest run is used. Long output goes through $PAGER on a
terminal (--no-pager turns that off); --no-color or NO_COLOR turns off colour.

override with no --set or --clear reports active overrides.
loop-reset clears the retry circuit breaker and records why.
version prints the package version.
Acks bind to the diff hash and void when the diff changes, deletions included.
Overrides expire on the next PASS verdict.
`

function isGateError(text: string): boolean {
  return /^aiwrangler\b/.test(text)
}

function emit(stream: Writable, text: string): void {
  stream.write(text.endsWith("\n") ? text : text + "\n")
}

function parseRules(values: string[] | undefined): string[] {
  if (!values) return []
  return values
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
}

function readFlags(argv: string[], options: ParseArgsConfig["options"]): ReturnType<typeof parseArgs> {
  return parseArgs({ args: argv, options, strict: true, allowPositionals: false })
}

const VIEW_FLAGS = {
  dir: { type: "string" },
  "diff-hash": { type: "string" },
  "no-color": { type: "boolean", default: false },
  "no-pager": { type: "boolean", default: false },
  help: { type: "boolean", default: false },
} as const satisfies ParseArgsConfig["options"]

type Flags = ReturnType<typeof parseArgs>["values"]

function str(flags: Flags, name: string): string | undefined {
  const v = flags[name]
  return typeof v === "string" ? v : undefined
}

function flagsOr(argv: string[], options: ParseArgsConfig["options"], io: CliIO): Flags | number {
  let flags: ReturnType<typeof parseArgs>
  try {
    flags = readFlags(argv, options)
  } catch (err) {
    emit(io.error, `aiwrangler: ${err instanceof Error ? err.message : String(err)}`)
    emit(io.error, HELP)
    return 1
  }
  if (flags.values.help === true) {
    emit(io.output, HELP)
    return 0
  }
  return flags.values
}

function paintFor(flags: Flags, io: CliIO): Paint {
  return painter(flags["no-color"] !== true && colorWanted(io.output))
}

/** Long output goes through the pager when it is the real terminal; anything else is written as is. */
function page(io: CliIO, flags: Flags, text: string): void {
  const rows = process.stdout.rows ?? 40
  const real = io.output === process.stdout && process.stdout.isTTY === true
  if (real && flags["no-pager"] !== true && text.split("\n").length > rows - 2) {
    const pager = process.env.PAGER && process.env.PAGER.trim() ? process.env.PAGER : "less"
    const res = spawnSync(pager, {
      shell: true,
      input: text.endsWith("\n") ? text : text + "\n",
      stdio: ["pipe", "inherit", "inherit"],
      env: { ...process.env, LESS: process.env.LESS ?? "FRX" },
    })
    if (!res.error && res.status === 0) return
  }
  emit(io.output, text)
}

function loadOr(io: CliIO, dir: string, diffHash: string | undefined): Review | null {
  try {
    const loaded = loadReview(dir, { ...(diffHash !== undefined ? { diffHash } : {}) })
    if (!loaded.ok) {
      emit(io.error, loaded.message)
      return null
    }
    return loaded.value
  } catch (err) {
    emit(io.error, `aiwrangler: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

async function runAck(argv: string[], io: CliIO): Promise<number> {
  const flags = flagsOr(
    argv,
    {
      ...VIEW_FLAGS,
      rules: { type: "string", multiple: true },
      note: { type: "string" },
      brief: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
    },
    io,
  )
  if (typeof flags === "number") return flags
  if (flags.yes === true) {
    emit(io.error, YES_FLAG_REFUSAL)
    return 1
  }
  const dir = resolveGateDir(str(flags, "dir"))
  const ruleArgs = Array.isArray(flags.rules) ? flags.rules.filter((r): r is string => typeof r === "string") : undefined
  const rules = parseRules(ruleArgs)
  const note = str(flags, "note")
  const diffHash = str(flags, "diff-hash")
  if (ruleArgs === undefined) {
    if (note !== undefined) {
      emit(io.error, "aiwrangler: --note requires --rules; nothing was recorded")
      return 1
    }
    if (flags.json === true) {
      const review = loadOr(io, dir, diffHash)
      if (!review) return 1
      emit(io.output, JSON.stringify(reviewJson(review), null, 2))
      return 0
    }
    const text = listPendingAck(dir, {
      audience: "owner",
      ...(flags.brief === true ? { brief: true } : {}),
      ...(diffHash !== undefined ? { diffHash } : {}),
      paint: paintFor(flags, io),
    })
    if (isGateError(text)) {
      emit(io.error, text)
      return 1
    }
    page(io, flags, text)
    return 0
  }
  if (flags.brief === true || flags.json === true) {
    emit(io.error, "aiwrangler: --brief and --json apply to the list, not to --rules; nothing was recorded")
    return 1
  }
  if (rules.length === 0) {
    emit(io.error, 'aiwrangler: --rules must name at least one rule id (or "*"); nothing was recorded')
    return 1
  }
  const planned = planAck(dir, { rules, ...(note !== undefined ? { note } : {}), ...(diffHash !== undefined ? { diffHash } : {}) })
  if (!planned.ok) {
    emit(io.error, planned.message)
    return 1
  }
  const confirmed = await confirmHuman({
    prompt: planned.summary + "\nType yes to confirm: ",
    input: io.input,
    output: io.output,
  })
  if (!confirmed.ok) {
    emit(io.error, confirmed.message)
    return 1
  }
  const text = acknowledgeFindings(dir, {
    rules: planned.rules,
    diffHash: planned.diffHash,
    confirmation: confirmed.confirmation,
    by: "cli",
    ...(planned.note !== undefined ? { note: planned.note } : {}),
  })
  emit(isGateError(text) ? io.error : io.output, text)
  return isGateError(text) ? 1 : 0
}

/** Lines from the terminal, queued, so answers typed ahead are never dropped between prompts. */
function lineReader(input: Readable, output: Writable) {
  const rl = createInterface({ input, terminal: false })
  const queue: string[] = []
  const waiting: ((line: string | null) => void)[] = []
  let closed = false
  rl.on("line", (line) => {
    const next = waiting.shift()
    if (next) next(line)
    else queue.push(line)
  })
  rl.on("close", () => {
    closed = true
    for (const w of waiting.splice(0)) w(null)
  })
  return {
    ask(prompt: string): Promise<string | null> {
      output.write(prompt)
      if (queue.length > 0) return Promise.resolve(queue.shift()!)
      if (closed) return Promise.resolve(null)
      return new Promise((resolve) => waiting.push(resolve))
    },
    pause: () => rl.pause(),
    resume: () => rl.resume(),
    close: () => rl.close(),
  }
}

function liveDiff(review: Review, file: string | undefined, color: boolean): string {
  const out: string[] = []
  const colorFlag = color ? "--color=always" : "--no-color"
  for (const r of repoDiffCommands(review, (repo, path) => fileMatches(file, repo, path))) {
    if (r.tracked.length > 0) out.push(git(r.dir, ["diff", colorFlag, "HEAD", "--", ...r.tracked]).stdout.trimEnd())
    for (const p of r.untracked) out.push(git(r.dir, ["diff", colorFlag, "--no-index", "--", "/dev/null", p]).stdout.trimEnd())
  }
  return out.filter((t) => t.length > 0).join("\n")
}

async function runReview(argv: string[], io: CliIO): Promise<number> {
  const flags = flagsOr(argv, { ...VIEW_FLAGS, note: { type: "string" }, yes: { type: "boolean", default: false } }, io)
  if (typeof flags === "number") return flags
  if (flags.yes === true) {
    emit(io.error, YES_FLAG_REFUSAL)
    return 1
  }
  if (io.input.isTTY !== true) {
    emit(io.error, "aiwrangler: review is interactive and needs a terminal; `aiwrangler ack` lists the same findings. " + NON_TTY_REFUSAL)
    return 1
  }
  const dir = resolveGateDir(str(flags, "dir"))
  const review = loadOr(io, dir, str(flags, "diff-hash"))
  if (!review) return 1
  const color = flags["no-color"] !== true && colorWanted(io.output)
  const paint = painter(color)
  if (review.pending.length === 0) {
    emit(io.output, formatPending(review, { audience: "owner", paint }))
    return 0
  }
  const groups = byRule(review.pending)
  emit(
    io.output,
    [
      `${paint("bold", "AIWRANGLER review")}  ${review.pending.length} finding(s) under ${groups.length} rule(s) on diff ${review.diffHash.slice(0, 16)}`,
      `tree: ${treeLine(paint, review.tree)}`,
      ...(review.block.length > 0 ? [paint(["red", "bold"], `${review.block.length} block finding(s) on this diff are never ackable; this diff cannot pass until they are fixed`)] : []),
      paint("dim", "an ack is per rule: it covers every place the rule flagged on this diff. Nothing is recorded until you type yes at the end."),
    ].join("\n"),
  )
  const reader = lineReader(io.input, io.output)
  const marked: string[] = []
  try {
    let quit = false
    for (const [gi, g] of groups.entries()) {
      if (quit) break
      emit(io.output, ["", paint(["magenta", "bold"], `rule ${gi + 1} of ${groups.length}: ${g.rule}`) + `  ${g.findings.length} place(s)`].join("\n"))
      emit(io.output, findingsDetail(paint, review, g.findings).join("\n"))
      for (;;) {
        const raw = await reader.ask(`\n${g.rule}: [a]ck  [s]kip  [d]iff  [o]pen in editor (o N for finding [N])  [q]uit > `)
        if (raw === null) {
          quit = true
          break
        }
        const answer = raw.trim().toLowerCase()
        if (answer === "a" || answer === "ack") {
          marked.push(g.rule)
          emit(io.output, paint("green", `marked ${g.rule}`))
          break
        }
        if (answer === "" || answer === "s" || answer === "skip") break
        if (answer === "q" || answer === "quit") {
          quit = true
          break
        }
        if (answer === "d" || answer === "diff") {
          const files = [...new Set(g.findings.map((f) => f.file).filter((p): p is string => p !== undefined && !p.startsWith("(")))]
          const show = (file?: string): string =>
            review.snapshot.present ? formatSnapshotDiff(review, { paint, ...(file !== undefined ? { file } : {}) }) : liveDiff(review, file, color)
          const parts = files.length > 0 ? files.map((file) => show(file)) : [show()]
          reader.pause()
          page(io, flags, parts.join("\n\n"))
          reader.resume()
          continue
        }
        const open = answer.match(/^o(?:pen)?\s*(\d+)?$/)
        if (open) {
          const pick = open[1] !== undefined ? g.findings.find((f) => f.index === Number(open[1])) : g.findings.find((f) => f.absPath !== undefined)
          if (!pick || pick.absPath === undefined) {
            emit(io.output, "no file to open for that finding")
            continue
          }
          const editor = process.env.VISUAL || process.env.EDITOR || "vi"
          const command = `${editor} ${typeof pick.line === "number" ? `+${pick.line} ` : ""}${shq(pick.absPath)}`
          if (io.input !== process.stdin) {
            emit(io.output, `run: ${command}`)
            continue
          }
          reader.pause()
          spawnSync(command, { shell: true, stdio: "inherit" })
          reader.resume()
          continue
        }
        emit(io.output, "answer a, s, d, o, or q")
      }
    }
    if (marked.length === 0) {
      emit(io.output, "\nno rule marked; nothing was recorded")
      return 0
    }
    let note = str(flags, "note")
    if (note === undefined) {
      const typed = await reader.ask("\nnote for the ledger (what you checked; enter to skip): ")
      if (typed !== null && typed.trim().length > 0) note = typed.trim()
    }
    const planned = planAck(dir, { rules: marked, diffHash: review.diffHash, ...(note !== undefined ? { note } : {}) })
    if (!planned.ok) {
      emit(io.error, planned.message)
      return 1
    }
    const confirmed = await confirmHuman({
      prompt: "\n" + planned.summary + "\nType yes to confirm: ",
      input: io.input,
      output: io.output,
      ask: (prompt) => reader.ask(prompt),
    })
    if (!confirmed.ok) {
      emit(io.error, confirmed.message)
      return 1
    }
    const text = acknowledgeFindings(dir, {
      rules: planned.rules,
      diffHash: planned.diffHash,
      confirmation: confirmed.confirmation,
      by: "cli",
      ...(planned.note !== undefined ? { note: planned.note } : {}),
    })
    emit(isGateError(text) ? io.error : io.output, text)
    return isGateError(text) ? 1 : 0
  } finally {
    reader.close()
  }
}

async function runDiff(argv: string[], io: CliIO): Promise<number> {
  const flags = flagsOr(
    argv,
    {
      ...VIEW_FLAGS,
      file: { type: "string" },
      live: { type: "boolean", default: false },
      stat: { type: "boolean", default: false },
      commands: { type: "boolean", default: false },
    },
    io,
  )
  if (typeof flags === "number") return flags
  if ([flags.live, flags.stat, flags.commands].filter((v) => v === true).length > 1) {
    emit(io.error, "aiwrangler: pass only one of --live, --stat, --commands")
    return 1
  }
  const review = loadOr(io, resolveGateDir(str(flags, "dir")), str(flags, "diff-hash"))
  if (!review) return 1
  const paint = paintFor(flags, io)
  const file = str(flags, "file")
  if (flags.stat === true) {
    emit(io.output, formatStat(review, { paint, ...(file !== undefined ? { file } : {}) }))
    return 0
  }
  if (flags.commands === true) {
    emit(io.output, formatDiffCommands(review, { ...(file !== undefined ? { file } : {}) }))
    return 0
  }
  if (flags.live === true || !review.snapshot.present) {
    const note =
      flags.live === true
        ? `working tree diff for the files of run ${review.diffHash.slice(0, 16)}; tree: ${treeLine(paint, review.tree)}`
        : `no snapshot kept for ${review.diffHash.slice(0, 16)}; showing the working tree instead. tree: ${treeLine(paint, review.tree)}`
    const body = liveDiff(review, file, flags["no-color"] !== true && colorWanted(io.output))
    page(io, flags, [paint("dim", note), body.length > 0 ? body : "(git shows no difference for those files now)"].join("\n"))
    return 0
  }
  const text = formatSnapshotDiff(review, { paint, ...(file !== undefined ? { file } : {}) })
  if (isGateError(text)) {
    emit(io.error, text)
    return 1
  }
  page(io, flags, text)
  return 0
}

async function runStatus(argv: string[], io: CliIO): Promise<number> {
  const flags = flagsOr(argv, { ...VIEW_FLAGS, json: { type: "boolean", default: false } }, io)
  if (typeof flags === "number") return flags
  const review = loadOr(io, resolveGateDir(str(flags, "dir")), str(flags, "diff-hash"))
  if (!review) return 1
  if (flags.json === true) {
    emit(io.output, JSON.stringify(reviewJson(review), null, 2))
    return 0
  }
  page(io, flags, formatStatus(review, { paint: paintFor(flags, io) }))
  return 0
}

const LOG_KINDS = ["check", "plan", "ack", "override", "loop-reset", "notice"]

async function runLog(argv: string[], io: CliIO): Promise<number> {
  const flags = flagsOr(
    argv,
    {
      dir: { type: "string" },
      kind: { type: "string" },
      limit: { type: "string", short: "n" },
      "no-color": { type: "boolean", default: false },
      "no-pager": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    io,
  )
  if (typeof flags === "number") return flags
  const kind = str(flags, "kind")
  if (kind !== undefined && !LOG_KINDS.includes(kind)) {
    emit(io.error, `aiwrangler: --kind must be one of ${LOG_KINDS.join(", ")}`)
    return 1
  }
  const limitRaw = str(flags, "limit")
  const limit = limitRaw === undefined ? 20 : Number(limitRaw)
  if (!Number.isInteger(limit) || limit <= 0) {
    emit(io.error, "aiwrangler: -n must be a positive whole number")
    return 1
  }
  try {
    const loaded = loadConfig(resolveGateDir(str(flags, "dir")))
    const entries = new Ledger(loaded.config, loaded.root).read()
    page(io, flags, formatLog(entries, { paint: paintFor(flags, io), limit, ...(kind !== undefined ? { kind } : {}) }))
    return 0
  } catch (err) {
    emit(io.error, `aiwrangler: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
}

async function runConfig(argv: string[], io: CliIO): Promise<number> {
  const flags = flagsOr(argv, { dir: { type: "string" }, help: { type: "boolean", default: false } }, io)
  if (typeof flags === "number") return flags
  try {
    emit(io.output, configReport(resolveGateDir(str(flags, "dir"))))
    return 0
  } catch (err) {
    emit(io.error, `aiwrangler: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
}

async function runOverride(argv: string[], io: CliIO): Promise<number> {
  const flags = flagsOr(
    argv,
    {
      dir: { type: "string" },
      set: { type: "string" },
      clear: { type: "boolean", default: false },
      note: { type: "string" },
      yes: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    io,
  )
  if (typeof flags === "number") return flags
  if (flags.yes === true) {
    emit(io.error, YES_FLAG_REFUSAL)
    return 1
  }
  const dir = resolveGateDir(str(flags, "dir"))
  const note = str(flags, "note")
  const setRaw = str(flags, "set")
  const clear = flags.clear === true
  if (clear && setRaw !== undefined) {
    emit(io.error, "aiwrangler: pass only one of --set or --clear; nothing was changed")
    return 1
  }
  if (!clear && setRaw === undefined) {
    if (note !== undefined) {
      emit(io.error, "aiwrangler: --note applies to --set or --clear; nothing was changed")
      return 1
    }
    const text = reportOverrides(dir)
    emit(isGateError(text) ? io.error : io.output, text)
    return isGateError(text) ? 1 : 0
  }
  let set: RuntimeOverrides | undefined
  if (setRaw !== undefined) {
    let raw: unknown
    try {
      raw = JSON.parse(setRaw)
    } catch (err) {
      emit(io.error, `aiwrangler: --set must be JSON (${err instanceof Error ? err.message : String(err)})`)
      return 1
    }
    const parsed = RuntimeOverridesSchema.safeParse(raw)
    if (!parsed.success) {
      emit(io.error, `aiwrangler: invalid overrides: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`)
      return 1
    }
    set = parsed.data
  }
  const planned = planOverride(dir, {
    ...(clear ? { clear: true } : {}),
    ...(set !== undefined ? { set } : {}),
    ...(note !== undefined ? { note } : {}),
  })
  if (!planned.ok) {
    emit(io.error, planned.message)
    return 1
  }
  if (planned.kind === "noop") {
    emit(io.output, planned.message)
    return 0
  }
  const confirmed = await confirmHuman({
    prompt: planned.summary + "\nType yes to confirm: ",
    input: io.input,
    output: io.output,
  })
  if (!confirmed.ok) {
    emit(io.error, confirmed.message)
    return 1
  }
  const text = writeOverrides(dir, {
    confirmation: confirmed.confirmation,
    by: "cli",
    ...(planned.kind === "clear" ? { clear: true } : { set: planned.set }),
    ...(planned.note !== undefined ? { note: planned.note } : {}),
  })
  emit(isGateError(text) ? io.error : io.output, text)
  return isGateError(text) ? 1 : 0
}

async function runLoopReset(argv: string[], io: CliIO): Promise<number> {
  const flags = flagsOr(
    argv,
    {
      dir: { type: "string" },
      note: { type: "string" },
      yes: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    io,
  )
  if (typeof flags === "number") return flags
  if (flags.yes === true) {
    emit(io.error, YES_FLAG_REFUSAL)
    return 1
  }
  const note = str(flags, "note")
  // A reset overrides the gate's judgment that the agent is stuck; the ledger says why.
  if (note === undefined || note.trim().length === 0) {
    emit(io.error, "aiwrangler: loop-reset needs --note TEXT saying why the breaker is cleared; nothing was reset")
    return 1
  }
  const dir = resolveGateDir(str(flags, "dir"))
  const planned = planLoopReset(dir, note)
  if (!planned.ok) {
    emit(io.error, planned.message)
    return 1
  }
  const confirmed = await confirmHuman({
    prompt: planned.summary + "\nType yes to confirm: ",
    input: io.input,
    output: io.output,
  })
  if (!confirmed.ok) {
    emit(io.error, confirmed.message)
    return 1
  }
  const text = loopResetGate(dir, { by: "cli", note: planned.note, confirmation: confirmed.confirmation })
  emit(isGateError(text) ? io.error : io.output, text)
  return isGateError(text) ? 1 : 0
}

const COMMANDS: Record<string, (argv: string[], io: CliIO) => Promise<number>> = {
  ack: runAck,
  review: runReview,
  diff: runDiff,
  status: runStatus,
  show: runStatus,
  log: runLog,
  config: runConfig,
  override: runOverride,
  "loop-reset": runLoopReset,
}

export async function runCli(argv: string[], io?: Partial<CliIO>): Promise<number> {
  const full: CliIO = {
    input: io?.input ?? process.stdin,
    output: io?.output ?? process.stdout,
    error: io?.error ?? process.stderr,
  }
  const [cmd, ...rest] = argv
  if (cmd === undefined || cmd === "--help" || cmd === "-h" || cmd === "help") {
    emit(full.output, HELP)
    return cmd === undefined ? 1 : 0
  }
  // The package version and nothing else: HACVSP's make verify reads it in one line.
  if (cmd === "version" || cmd === "--version" || cmd === "-v") {
    try {
      emit(full.output, packageVersion())
      return 0
    } catch (err) {
      emit(full.error, `aiwrangler: ${err instanceof Error ? err.message : String(err)}`)
      return 1
    }
  }
  const run = COMMANDS[cmd]
  if (run) return run(rest, full)
  emit(full.error, `aiwrangler: unknown command '${cmd}'`)
  emit(full.error, HELP)
  return 1
}

function isDirectRun(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(resolve(entry))).href
  } catch {
    return false
  }
}

if (isDirectRun()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code)
    })
    .catch((err) => {
      process.stderr.write(`aiwrangler: fatal: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    })
}
