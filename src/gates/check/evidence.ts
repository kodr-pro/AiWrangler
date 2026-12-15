// Evidence lines for a claim: found in code, by word match.
//
// The model reads a claim and says how it compares with the output, but it is
// poor at pointing at the line: asked which line states a result, it picks a
// line that merely resembles the claim. So the lines are found here instead.
// A shell transcript (`$ command`, then its output) is read in blocks, and a
// line is scored with the words of the command that printed it.

import type { TaggedLine } from "./lines.js"

/** Evidence lines reported per claim. */
export const EVIDENCE_LINES = 3

export interface Evidence {
  /** The lines that share the most words with the claim, in the order they appear. */
  lines: TaggedLine[]
  /** Weighted words shared by the block they come from. Zero when no line shares a word. */
  score: number
}

const STOPWORDS = new Set(
  (
    "the a an and or but for with without that this these those from into onto when where which while must should shall " +
    "will would could can may might not no yes it its their there here of to in on at by as is are be was were do does did " +
    "done have has had also new add change make implement use using per each every some any all how what why who ran run " +
    "say says said give gives given"
  ).split(" "),
)

/** A line that opens a block of output: `$ command`, then what the command printed. */
const HEADER = /^\s*\$ /

const WORD = /[a-z0-9_]+(?:\.[a-z0-9_]+)*/g
// A date or a clock time is one thing, not three numbers to match on.
const STAMP = /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}(?::\d{2})?\b/g

/** Words of a text with their weight. A dotted name also counts as its parts; a number counts double. */
function wordsOf(text: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const raw of text.toLowerCase().replace(STAMP, " ").match(WORD) ?? []) {
    const parts = raw.includes(".") ? [raw, ...raw.split(".")] : [raw]
    for (let word of parts) {
      if (word.length < 2 || STOPWORDS.has(word)) continue
      if (word.length >= 4 && word.endsWith("s") && !word.endsWith("ss")) word = word.slice(0, -1)
      const weight = /^[\d.]+$/.test(word) || word.includes(".") ? 2 : 1
      out.set(word, (out.get(word) ?? 0) + weight)
    }
  }
  return out
}

interface Block {
  lines: TaggedLine[]
  header: TaggedLine | null
}

function blocksOf(lines: TaggedLine[]): Block[] {
  const headers = lines.filter((l) => HEADER.test(l.text)).length
  const out: Block[] = []
  if (headers < 2) return lines.map((l) => ({ lines: [l], header: null }))
  let current: Block = { lines: [], header: null }
  for (const line of lines) {
    if (HEADER.test(line.text)) {
      if (current.lines.length > 0) out.push(current)
      current = { lines: [line], header: line }
    } else {
      current.lines.push(line)
    }
  }
  if (current.lines.length > 0) out.push(current)
  return out
}

/**
 * The lines of a view that share the most words with a claim.
 * Pure: the same claim and view give the same lines.
 */
export function nearestLines(claim: string, lines: TaggedLine[], most = EVIDENCE_LINES): Evidence {
  const want = wordsOf(claim)
  const words = lines.map((l) => wordsOf(l.text))
  const count = new Map<string, number>()
  for (const w of words) for (const word of w.keys()) count.set(word, (count.get(word) ?? 0) + 1)
  const idf = (word: string): number => Math.log(1 + lines.length / (count.get(word) ?? 0))
  const scoreOf = (have: Map<string, number>): number => {
    let s = 0
    for (const [word, weight] of want) if (have.has(word)) s += idf(word) * weight
    return s
  }
  const scores = words.map(scoreOf)
  const at = new Map(lines.map((line, i) => [line, i] as const))

  let best: { block: Block; score: number } | null = null
  for (const block of blocksOf(lines)) {
    const own = block.lines.reduce((n, line) => n + scores[at.get(line)!]!, 0)
    if (own === 0) continue
    const headerScore =
      block.header && block.lines.length > 1 ? scores[at.get(block.header)!]! * Math.min(block.lines.length, 6) : 0
    const score = own + headerScore
    if (!best || score > best.score) best = { block, score }
  }
  if (!best) return { lines: [], score: 0 }

  // The command that printed the line comes first, then the lines that share the most words.
  const ranked = best.block.lines
    .map((line) => ({ line, s: scores[at.get(line)!]! }))
    .sort((a, b) => b.s - a.s || at.get(a.line)! - at.get(b.line)!)
  const chosen = new Set<TaggedLine>()
  if (best.block.header) chosen.add(best.block.header)
  for (const m of ranked) {
    if (chosen.size >= most) break
    if (m.s > 0) chosen.add(m.line)
  }
  // A command line on its own says nothing: the line after it is the result.
  if (chosen.size === 1 && best.block.header && best.block.lines.length > 1) chosen.add(best.block.lines[1]!)
  return { lines: best.block.lines.filter((l) => chosen.has(l)), score: best.score }
}

/** Identifiers a statement can name a check by: `build.compiler`, `tests/foo.rs`, `check_name`. */
const IDENTIFIER = /[A-Za-z][\w-]*(?:[./][\w-]+)+|[a-z]+_[a-z0-9_]+/g
const RESULT_VALUE = "True|False|PASS(?:ED)?|FAIL(?:ED|URE)?|OK|NO[_-]?GO|SUCCESS|ERRORS?|REFUSED|REJECTED|CLEAN"

/**
 * A check the statement names by identifier, on a line that prints it with its
 * own result: `build.compiler: [(True, '')]`. Such a line often carries a
 * result for a stage or a run as well, which is the one reading that mixes the
 * two up.
 */
export function namedCheck(claim: string, lines: TaggedLine[]): { id: string; line: TaggedLine } | null {
  for (const id of (claim.match(IDENTIFIER) ?? []).map((x) => x.toLowerCase())) {
    if (id.length < 4) continue
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const printed = new RegExp(`(^|[^\\w.-])${escaped}\\s*:\\s*[\\(\\[]*\\s*(?:${RESULT_VALUE})\\b`, "i")
    const line = lines.find((l) => printed.test(l.text))
    if (line) return { id, line }
  }
  return null
}
