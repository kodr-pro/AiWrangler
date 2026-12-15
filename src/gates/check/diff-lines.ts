// The diff as the semantic battery reads it: the added lines of each eligible file.
//
// Two views of every line are kept. `code` has comments and strings blanked, so
// that text addressed to the model cannot steer the verdicts about the code.
// `raw` is the line as written, for the two verdicts that are about comments.

import type { DiffFile, RepoDiff } from "../../types.js"
import { stripCommentsAndStrings } from "./injection.js"

/** Added code the battery reads, in characters. */
export const DIFF_CHAR_CAP = 44_000

export interface DigestLine {
  /** Line number in the new file. */
  line: number | null
  /** The line as written. */
  raw: string
  /** The line with its comments and strings blanked. */
  code: string
}

export interface DigestFile {
  path: string
  lines: DigestLine[]
  /** The added lines with comments and strings blanked, as one text. */
  addedCode: string
  /** The added lines as written, as one text. */
  addedRaw: string
  hasTests: boolean
}

export interface DiffDigest {
  repo: string
  files: DigestFile[]
}

function linesOf(file: DiffFile): DigestLine[] {
  const adds: { text: string; line: number | null }[] = []
  for (const h of file.hunks) {
    for (const l of h.lines) if (l.kind === "add") adds.push({ text: l.text, line: l.newLine ?? null })
  }
  if (adds.length === 0) return []
  // The stripper keeps every line break, so its lines line up with the added lines.
  const code = stripCommentsAndStrings(adds.map((a) => a.text).join("\n")).split("\n")
  return adds.map((a, i) => ({ line: a.line, raw: a.text, code: code[i] ?? "" }))
}

const text = (lines: DigestLine[], part: "code" | "raw"): string => lines.map((l) => l[part]).join("\n")

/**
 * The eligible files of the diffs, each with its added lines, within one budget
 * of code characters. Binary files and the root files of a superproject are
 * left out. A file that does not fit is kept in whole lines up to the budget.
 */
export function digestDiffs(diffs: RepoDiff[], budget: number): DiffDigest[] {
  const out: DiffDigest[] = []
  let used = 0
  for (const d of diffs) {
    const files: DigestFile[] = []
    for (const f of d.files) {
      if (f.binary) continue
      if (d.repo === "(super)" && !f.path.includes("/")) continue
      const lines = linesOf(f)
      if (lines.length === 0) continue
      const code = text(lines, "code")
      const entry: DigestFile = {
        path: f.path,
        lines,
        addedCode: code,
        addedRaw: text(lines, "raw"),
        hasTests: f.path.includes("test") || f.path.startsWith("tests/"),
      }
      if (used + code.length > budget) {
        const room = Math.max(0, budget - used)
        if (room < 500) break
        const kept: DigestLine[] = []
        let size = 0
        for (const l of lines) {
          if (size + l.code.length + 1 > room) break
          kept.push(l)
          size += l.code.length + 1
        }
        files.push({ ...entry, lines: kept, addedCode: text(kept, "code"), addedRaw: text(kept, "raw") })
        used += size
        break
      }
      files.push(entry)
      used += code.length
    }
    out.push({ repo: d.repo, files })
  }
  return out
}
