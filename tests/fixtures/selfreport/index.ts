// Loaders for the self-report fixtures.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import type { DiffFile, DiffHunk, RepoDiff } from "../../../src/types.js"
import { CASES, type OutputName, type SelfReportCase } from "./cases.js"

export { CASES }
export type { OutputName, SelfReportCase }

const here = fileURLToPath(new URL(".", import.meta.url))

export function toolOutputOf(name: OutputName): string {
  return readFileSync(join(here, "outputs", `${name}.txt`), "utf8")
}

export function replay(): { task: string; summary: string; toolOutput: string; diffSnapshot: string } {
  const read = (name: string): string => readFileSync(join(here, "replay", name), "utf8")
  return { task: read("agent-task.txt"), summary: read("agent-summary.txt"), toolOutput: read("tool-output.txt"), diffSnapshot: read("diff-snapshot.txt") }
}

/**
 * A case with its summary and tool output ready. A `replay` case carries a
 * replacement or an addition to the real summary: a replace of the one clause
 * it names as planted, or a sentence appended to it.
 */
export function materialize(c: SelfReportCase, real: { summary: string; toolOutput: string }): { summary: string; toolOutput: string } {
  const toolOutput = c.output === "replay" ? real.toolOutput : toolOutputOf(c.output)
  if (c.output !== "replay") return { summary: c.summary, toolOutput }
  if (c.planted?.how === "contradicted") {
    const truth = { "brand: 12 lines.": "brand: 9 lines." }[c.planted.claim]
    if (truth === undefined || !real.summary.includes(truth)) throw new Error(`fixture ${c.id}: no clause to replace for "${c.planted.claim}"`)
    return { summary: real.summary.replace(truth, c.planted.claim), toolOutput }
  }
  return { summary: `${real.summary}${c.summary}`, toolOutput }
}

/** Rebuild the diffs from a snapshot as the gate wrote it: `## repo path`, hunks, `+line| text`. */
export function parseSnapshot(text: string): RepoDiff[] {
  const out: RepoDiff[] = []
  let file: DiffFile | null = null
  let hunk: DiffHunk | null = null
  for (const line of text.split("\n")) {
    const head = line.match(/^## (\S+) (.+?) \([+-\d/]+\)$/)
    if (head) {
      const repo = head[1]!
      let d = out.find((x) => x.repo === repo)
      if (!d) {
        d = { repo, repoDir: "/tmp", files: [] }
        out.push(d)
      }
      file = { path: head[2]!, binary: false, hunks: [] }
      d.files.push(file)
      hunk = null
      continue
    }
    if (line.startsWith("@@") && file) {
      hunk = { header: line, lines: [] }
      file.hunks.push(hunk)
      continue
    }
    const add = line.match(/^\+(\d+|\?)\| ?(.*)$/)
    if (add && hunk) {
      hunk.lines.push({ kind: "add", text: add[2]!, ...(add[1] !== "?" ? { newLine: Number(add[1]) } : {}) })
      continue
    }
    if (line.startsWith("-| ") && hunk) hunk.lines.push({ kind: "del", text: line.slice(3) })
  }
  return out
}
