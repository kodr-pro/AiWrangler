import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Config } from "../../config.js"
import { expandPath } from "../../config.js"
import type { RepoDiff } from "../../types.js"

const SNAPSHOT_CAP = 200_000
const KEEP_SNAPSHOTS = 20

export function snapshotsDir(config: Config, root: string): string {
  return join(expandPath(config.cache.dir, root), "diffs")
}

export function renderDiffSnapshot(diffs: RepoDiff[]): string {
  const out: string[] = [
    `snapshot generated ${new Date().toISOString()}; added and context lines carry their new-file line number, deleted lines their old-file line number`,
  ]
  for (const d of diffs) {
    for (const f of d.files) {
      if (f.binary) {
        out.push(`## ${d.repo} ${f.path} (binary)`)
        continue
      }
      let added = 0
      let removed = 0
      for (const h of f.hunks) {
        for (const l of h.lines) {
          if (l.kind === "add") added++
          else if (l.kind === "del") removed++
        }
      }
      out.push(`## ${d.repo} ${f.path} (+${added}/-${removed})`)
      for (const h of f.hunks) {
        out.push(h.header)
        for (const l of h.lines) {
          if (l.kind === "add") out.push(`+${l.newLine ?? "?"}| ${l.text}`)
          else if (l.kind === "del") out.push(`-${l.oldLine ?? ""}| ${l.text}`)
          else out.push(` ${l.newLine ?? "?"}| ${l.text}`)
        }
      }
    }
  }
  let text = out.join("\n")
  if (text.length > SNAPSHOT_CAP) {
    text = text.slice(0, SNAPSHOT_CAP) + `\n... [snapshot truncated at ${SNAPSHOT_CAP} chars]`
  }
  return text
}

export function writeDiffSnapshot(config: Config, root: string, diffHash: string, diffs: RepoDiff[]): string | null {
  if (diffs.length === 0) return null
  const dir = snapshotsDir(config, root)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${diffHash}.txt`)
  const tmp = path + ".tmp"
  writeFileSync(tmp, renderDiffSnapshot(diffs) + "\n", "utf8")
  renameSync(tmp, path)
  pruneSnapshots(dir)
  return path
}

function pruneSnapshots(dir: string): void {
  let entries: string[]
  try {
    entries = readdirSync(dir).filter((n) => n.endsWith(".txt"))
  } catch {
    return
  }
  if (entries.length <= KEEP_SNAPSHOTS) return
  const withTimes = entries
    .map((name) => {
      try {
        return { name, mtime: statSync(join(dir, name)).mtimeMs }
      } catch {
        return null
      }
    })
    .filter((e): e is { name: string; mtime: number } => e !== null)
    .sort((a, b) => b.mtime - a.mtime)
  for (const old of withTimes.slice(KEEP_SNAPSHOTS)) {
    try {
      unlinkSync(join(dir, old.name))
    } catch {
      /* best effort */
    }
  }
}

export function snapshotPath(config: Config, root: string, diffHash: string): string {
  return join(snapshotsDir(config, root), `${diffHash}.txt`)
}

export function readDiffSnapshot(config: Config, root: string, diffHash: string): string | null {
  if (!/^[0-9a-f]{16,64}$/.test(diffHash)) return null
  const path = snapshotPath(config, root, diffHash)
  if (!existsSync(path)) return null
  try {
    return readFileSync(path, "utf8")
  } catch {
    return null
  }
}

export interface SnapshotLine {
  kind: "add" | "del" | "ctx"
  /** New-file line for added and context lines; old-file line for deleted ones. Absent when the snapshot did not record it. */
  line?: number
  text: string
}

export interface SnapshotHunk {
  header: string
  lines: SnapshotLine[]
}

export interface SnapshotFile {
  repo: string
  path: string
  binary: boolean
  added: number
  removed: number
  hunks: SnapshotHunk[]
}

export interface ParsedSnapshot {
  files: SnapshotFile[]
  truncated: boolean
}

const FILE_HEADER = /^## (\S+) (.+?) \((?:\+(\d+)\/-(\d+)|binary)\)$/
const BODY_LINE = /^([+\- ])(\d*|\?)\| ?(.*)$/

/** Read a snapshot back into files, hunks, and lines. Older snapshots have no context lines and no old line numbers. */
export function parseDiffSnapshot(text: string): ParsedSnapshot {
  const files: SnapshotFile[] = []
  let file: SnapshotFile | null = null
  let hunk: SnapshotHunk | null = null
  let truncated = false
  for (const raw of text.split("\n")) {
    if (raw.startsWith("... [snapshot truncated")) {
      truncated = true
      continue
    }
    const header = raw.match(FILE_HEADER)
    if (header) {
      file = {
        repo: header[1]!,
        path: header[2]!,
        binary: header[3] === undefined,
        added: Number(header[3] ?? 0),
        removed: Number(header[4] ?? 0),
        hunks: [],
      }
      files.push(file)
      hunk = null
      continue
    }
    if (!file) continue
    if (raw.startsWith("@@")) {
      hunk = { header: raw, lines: [] }
      file.hunks.push(hunk)
      continue
    }
    const body = raw.match(BODY_LINE)
    if (!body || !hunk) continue
    const kind = body[1] === "+" ? "add" : body[1] === "-" ? "del" : "ctx"
    const n = Number(body[2])
    hunk.lines.push({ kind, ...(body[2] && Number.isInteger(n) ? { line: n } : {}), text: body[3] ?? "" })
  }
  return { files, truncated }
}
