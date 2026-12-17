// Read-only view of one recorded gate run for the owner: its findings with
// their place and evidence, the judged diff, whether the working tree is still
// that diff, and the exact commands to inspect it. Nothing here writes.
import { existsSync, readFileSync } from "node:fs"
import { join, relative, isAbsolute } from "node:path"
import { expandPath, loadConfig, type LoadedConfig } from "./config.js"
import { dirtySet, git, repoDirs } from "./git/diff.js"
import { parseDiffSnapshot, readDiffSnapshot, snapshotPath, type ParsedSnapshot, type SnapshotLine } from "./gates/check/snapshot.js"
import { Ledger, type AckLedgerEntry, type GateLedgerEntry, type LedgerEntry, type LedgerFinding, type LedgerVerdict } from "./ledger.js"
import { diffFingerprint, diffTextOf, legacyDiffTextOf, type LoopCycle } from "./loop.js"
import { readRuntimeOverridesFile } from "./overrides.js"

export type TreeState =
  | { state: "matches" }
  /** The tree is the checked diff, but the entry was hashed before 0.1.8 and the next check hashes differently. */
  | { state: "matches-legacy" }
  | { state: "changed"; currentHash: string }
  /** No dirty files: the change was committed or reverted. */
  | { state: "clean" }
  | { state: "unknown"; reason: string }

export interface ReviewFinding extends LedgerFinding {
  repo: string
  /** Position in the entry's findings, from 1. */
  index: number
  repoDir?: string
  /** Absolute path when the finding names a real file in a known repo. */
  absPath?: string
  verdict?: LedgerVerdict
  /** False for entries written before findings kept their note and evidence. */
  detailed: boolean
  /** An ack recorded on this diff after the check, covering this finding. The next check applies it. */
  ackedLater?: AckLedgerEntry
}

export interface Review {
  root: string
  loaded: LoadedConfig
  ledgerPath: string
  entry: GateLedgerEntry
  diffHash: string
  isLatest: boolean
  findings: ReviewFinding[]
  pending: ReviewFinding[]
  acknowledged: ReviewFinding[]
  block: ReviewFinding[]
  review: ReviewFinding[]
  repos: { repo: string; dir: string }[]
  snapshot: { path: string; present: boolean; parsed: ParsedSnapshot | null }
  tree: TreeState
  acks: AckLedgerEntry[]
  loop: { cycles: number; open: boolean; last?: LoopCycle }
  overridesNow: boolean
}

export type Resolved<T> = { ok: true; value: T } | { ok: false; message: string }

const HASH_INPUT = /^[0-9a-f]{8,64}$/

export function gateEntries(entries: LedgerEntry[]): GateLedgerEntry[] {
  return entries.filter((e): e is GateLedgerEntry => (e.kind === "check" || e.kind === "plan") && e.diffHash !== undefined)
}

/**
 * The gate run for a diff hash: the latest run when none is given, otherwise
 * the latest run whose hash starts with the given hex (8 to 64 characters).
 */
export function resolveDiffEntry(all: LedgerEntry[], diffHash?: string): Resolved<GateLedgerEntry> {
  const entries = gateEntries(all)
  if (diffHash === undefined) {
    const latest = entries.at(-1)
    if (!latest) return { ok: false, message: "aiwrangler: no gate run recorded yet; run wrangler_check first" }
    return { ok: true, value: latest }
  }
  const wanted = diffHash.trim().toLowerCase()
  if (!HASH_INPUT.test(wanted)) return { ok: false, message: "aiwrangler: invalid diffHash (8 to 64 hex characters)" }
  const matching = entries.filter((e) => e.diffHash!.startsWith(wanted))
  const distinct = new Set(matching.map((e) => e.diffHash))
  if (distinct.size === 0) return { ok: false, message: "aiwrangler: diffHash not found in ledger; run wrangler_check for that diff first" }
  if (distinct.size > 1) {
    return { ok: false, message: `aiwrangler: diffHash prefix ${wanted} is ambiguous (${[...distinct].map((h) => h!.slice(0, 16)).join(", ")}); give more characters` }
  }
  return { ok: true, value: matching.at(-1)! }
}

/** Whether the working tree is still the diff that was hashed. Runs git. */
export function treeStateOf(loaded: LoadedConfig, diffHash: string): TreeState {
  try {
    const diffs = dirtySet(loaded.config, loaded.root)
    if (diffs.length === 0) return { state: "clean" }
    const now = diffFingerprint(diffTextOf(diffs))
    if (now === diffHash) return { state: "matches" }
    if (diffFingerprint(legacyDiffTextOf(diffs)) === diffHash) return { state: "matches-legacy" }
    return { state: "changed", currentHash: now }
  } catch (err) {
    return { state: "unknown", reason: err instanceof Error ? err.message : String(err) }
  }
}

function repoOf(f: LedgerFinding): string {
  if (f.repo !== undefined) return f.repo
  if (f.file !== undefined) {
    const suffix = `/${f.file}:${f.line ?? "-"}`
    if (f.subject.endsWith(suffix)) return f.subject.slice(0, -suffix.length)
  }
  const slash = f.subject.indexOf("/")
  return slash > 0 ? f.subject.slice(0, slash) : f.subject
}

/** Older entries keep the place only as `repo/file:line` in `subject`; read it back for a known repo. */
function withPlace(f: LedgerFinding, repoNames: string[]): LedgerFinding {
  if (f.file !== undefined) return f
  const repo = [...repoNames].sort((a, b) => b.length - a.length).find((r) => f.subject.startsWith(r + "/"))
  if (repo === undefined) return f
  const rest = f.subject.slice(repo.length + 1)
  const colon = rest.lastIndexOf(":")
  if (colon <= 0) return f
  const lineText = rest.slice(colon + 1)
  const line = lineText === "-" ? null : Number(lineText)
  if (line !== null && !Number.isInteger(line)) return f
  return { ...f, repo, file: rest.slice(0, colon), line }
}

/** `(semantic)`, `(claims)`, `(commit message)` name no file. */
export function isRealFile(file: string | undefined): file is string {
  return file !== undefined && file.length > 0 && !file.startsWith("(")
}

export function verdictFor(entry: GateLedgerEntry, f: LedgerFinding): LedgerVerdict | undefined {
  const key = f.question ?? (f.rule === "SEVERITY" ? "severity" : undefined)
  if (key === undefined) return undefined
  return entry.verdicts?.find((v) => v.question === key)
}

function readLoop(loaded: LoadedConfig): { cycles: number; open: boolean; last?: LoopCycle } {
  const path = join(expandPath(loaded.config.cache.dir, loaded.root), "loop-state.json")
  try {
    if (!existsSync(path)) return { cycles: 0, open: false }
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { cycles?: LoopCycle[] }
    const cycles = Array.isArray(parsed.cycles) ? parsed.cycles : []
    const last = cycles.at(-1)
    const open = last !== undefined && last.topReasons.some((r) => r.startsWith("circuit breaker"))
    return { cycles: cycles.length, open, ...(last ? { last } : {}) }
  } catch {
    return { cycles: 0, open: false }
  }
}

export function loadReview(dir: string, opts: { diffHash?: string; tree?: boolean } = {}): Resolved<Review> {
  const loaded = loadConfig(dir)
  const ledger = new Ledger(loaded.config, loaded.root)
  const all: LedgerEntry[] = ledger.read()
  const resolved = resolveDiffEntry(all, opts.diffHash)
  if (!resolved.ok) return resolved
  const entry = resolved.value
  const diffHash = entry.diffHash!
  const latest = gateEntries(all).at(-1)
  const repos = repoDirs(loaded.config, loaded.root)
  const dirOf = new Map(repos.map((r) => [r.repo, r.dir]))
  const acks = all.filter((e): e is AckLedgerEntry => e.kind === "ack" && e.diffHash === diffHash)
  const acksAfter = acks.filter((a) => a.ts > entry.ts)

  const findings: ReviewFinding[] = (entry.findings ?? []).map((raw, i) => {
    const f = withPlace(raw, repos.map((r) => r.repo))
    const repo = repoOf(f)
    const repoDir = dirOf.get(repo)
    const verdict = verdictFor(entry, f)
    const later =
      f.severity === "human" && !f.acknowledged
        ? [...acksAfter].reverse().find((a) => a.rules.includes(f.rule) || a.rules.includes("*"))
        : undefined
    return {
      ...f,
      repo,
      index: i + 1,
      ...(repoDir !== undefined ? { repoDir } : {}),
      ...(repoDir !== undefined && isRealFile(f.file) ? { absPath: join(repoDir, f.file) } : {}),
      ...(verdict ? { verdict } : {}),
      detailed: f.note !== undefined || f.evidence !== undefined,
      ...(later ? { ackedLater: later } : {}),
    }
  })

  const snapText = readDiffSnapshot(loaded.config, loaded.root, diffHash)
  return {
    ok: true,
    value: {
      root: loaded.root,
      loaded,
      ledgerPath: ledger.filePath,
      entry,
      diffHash,
      isLatest: latest?.diffHash === diffHash,
      findings,
      pending: findings.filter((f) => f.severity === "human" && !f.acknowledged),
      acknowledged: findings.filter((f) => f.acknowledged === true),
      block: findings.filter((f) => f.severity === "block"),
      review: findings.filter((f) => f.severity === "review"),
      repos,
      snapshot: {
        path: snapshotPath(loaded.config, loaded.root, diffHash),
        present: snapText !== null,
        parsed: snapText !== null ? parseDiffSnapshot(snapText) : null,
      },
      tree: opts.tree === false ? { state: "unknown", reason: "not checked" } : treeStateOf(loaded, diffHash),
      acks,
      loop: readLoop(loaded),
      overridesNow: readRuntimeOverridesFile(loaded.config, loaded.root) !== null,
    },
  }
}

/** Group findings by rule, first appearance first. An ack is per rule and covers every place of it. */
export function byRule<T extends { rule: string }>(findings: T[]): { rule: string; findings: T[] }[] {
  const groups = new Map<string, T[]>()
  for (const f of findings) groups.set(f.rule, [...(groups.get(f.rule) ?? []), f])
  return [...groups].map(([rule, fs]) => ({ rule, findings: fs }))
}

// ---- excerpts -----------------------------------------------------------------

export interface ExcerptLine {
  kind: SnapshotLine["kind"]
  line?: number
  text: string
  /** The line the finding is about. */
  target: boolean
}

export interface Excerpt {
  source: "tree" | "snapshot"
  lines: ExcerptLine[]
}

function snapshotFileFor(review: Review, f: ReviewFinding) {
  return review.snapshot.parsed?.files.find((s) => s.repo === f.repo && s.path === f.file)
}

/**
 * The code around a finding's line. From the working tree when it is still the
 * checked diff (with the added lines marked from the snapshot), otherwise from
 * the snapshot, which is what the gate judged.
 */
export function excerptFor(review: Review, f: ReviewFinding, radius = 3): Excerpt | null {
  if (typeof f.line !== "number" || !isRealFile(f.file)) return null
  const target = f.line
  const snapFile = snapshotFileFor(review, f)
  const treeIsDiff = review.tree.state === "matches" || review.tree.state === "matches-legacy"
  if (treeIsDiff && f.absPath !== undefined && existsSync(f.absPath)) {
    try {
      const added = new Set<number>()
      for (const h of snapFile?.hunks ?? []) for (const l of h.lines) if (l.kind === "add" && l.line !== undefined) added.add(l.line)
      const text = readFileSync(f.absPath, "utf8").split("\n")
      const from = Math.max(1, target - radius)
      const to = Math.min(text.length, target + radius)
      const lines: ExcerptLine[] = []
      for (let n = from; n <= to; n++) {
        lines.push({ kind: added.has(n) ? "add" : "ctx", line: n, text: text[n - 1] ?? "", target: n === target })
      }
      if (lines.length > 0) return { source: "tree", lines }
    } catch {
      /* fall through to the snapshot */
    }
  }
  for (const h of snapFile?.hunks ?? []) {
    const at = h.lines.findIndex((l) => l.kind !== "del" && l.line === target)
    if (at < 0) continue
    const slice = h.lines.slice(Math.max(0, at - radius), at + radius + 1)
    return { source: "snapshot", lines: slice.map((l) => ({ ...l, target: l === h.lines[at] })) }
  }
  return null
}

// ---- commands -----------------------------------------------------------------

/** Quote for a POSIX shell when needed. */
export function shq(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

const trackedCache = new Map<string, Set<string>>()

/** Paths git tracks in a repo, of those given. */
export function trackedPaths(repoDir: string, paths: string[]): Set<string> {
  const key = repoDir + "\u0000" + paths.join("\u0000")
  const hit = trackedCache.get(key)
  if (hit) return hit
  const res = git(repoDir, ["ls-files", "--", ...paths])
  const out = new Set(res.code === 0 ? res.stdout.split("\n").filter(Boolean) : paths)
  trackedCache.set(key, out)
  return out
}

/** The `--dir` and `--diff-hash` flags a printed `aiwrangler` command needs to name this run. */
export function cliScope(review: Review, cwd = process.cwd()): string {
  const rel = relative(review.root, cwd)
  const inside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
  return `${inside ? "" : ` --dir ${shq(review.root)}`}${review.isLatest ? "" : ` --diff-hash ${review.diffHash.slice(0, 16)}`}`
}

export function gitDiffCommand(repoDir: string, path: string, tracked: boolean): string {
  return tracked ? `git -C ${shq(repoDir)} diff HEAD -- ${shq(path)}` : `git -C ${shq(repoDir)} diff --no-index -- /dev/null ${shq(path)}`
}

/** The exact commands that show a finding's change and open its line. */
export function inspectCommands(review: Review, f: ReviewFinding, cwd = process.cwd()): string[] {
  if (f.repoDir === undefined || !isRealFile(f.file)) {
    return [`aiwrangler diff${cliScope(review, cwd)}`]
  }
  const out: string[] = []
  if (review.tree.state === "clean") {
    out.push(`git -C ${shq(f.repoDir)} log -p -1 -- ${shq(f.file)}`)
  } else {
    out.push(gitDiffCommand(f.repoDir, f.file, trackedPaths(f.repoDir, [f.file]).has(f.file)))
  }
  out.push(`aiwrangler diff${cliScope(review, cwd)} --file ${shq(f.file)}`)
  if (f.absPath !== undefined) out.push(`\${EDITOR:-vi} ${typeof f.line === "number" ? `+${f.line} ` : ""}${shq(f.absPath)}`)
  return out
}

/** Per repo: one `git diff` for the tracked files of the run, one per untracked file. */
export function repoDiffCommands(review: Review, filter?: (repo: string, path: string) => boolean): { repo: string; dir: string; tracked: string[]; untracked: string[] }[] {
  const out: { repo: string; dir: string; tracked: string[]; untracked: string[] }[] = []
  const files = (review.entry.files ?? []).filter((f) => (filter ? filter(f.repo, f.path) : true))
  for (const r of review.repos) {
    const paths = files.filter((f) => f.repo === r.repo).map((f) => f.path)
    if (paths.length === 0) continue
    const tracked = trackedPaths(r.dir, paths)
    out.push({ repo: r.repo, dir: r.dir, tracked: paths.filter((p) => tracked.has(p)), untracked: paths.filter((p) => !tracked.has(p)) })
  }
  return out
}
