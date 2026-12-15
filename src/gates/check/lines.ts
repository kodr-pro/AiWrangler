// Tagged lines: how the model names a line without generating text.
//
// Jev returns judgments, never text. To let it point at a line, code tags every
// line with a short id (`T01| text`) and asks a Choice over the ids. Whatever
// was cut before the model saw it is counted, so that it can be said.

import type { Jev } from "../../jev/client.js"
import { choice } from "../../jev/questions.js"

/**
 * Tool output shown to the model, in characters. Jev takes 32k tokens per
 * question, and this kind of text measures near three characters per token, so
 * this leaves room for the claims and the questions.
 */
export const TOOL_OUTPUT_CAP = 48_000
/** A line longer than this is shown in part, and the part is said. */
export const LINE_CAP = 1_500
/** Lines one Choice question can rank. The API allows 255 options; the margin is for the none option. */
export const CHOICE_LINE_CAP = 250
/** A view with more lines than one Choice can rank is ranked a window at a time. */
const WINDOW_LINES = 200

export const NONE = "NONE"
const CUT_MARK = " [line cut]"

export interface TaggedLine {
  tag: string
  /** Line number in the text the tag was made from, counting from one; unknown for some diff lines. */
  line: number | null
  text: string
  /** The line was longer than the cap and is shown in part. */
  cut: boolean
  /** The file the line is in, when the view holds lines of several files. */
  where?: string
}

export interface TaggedView {
  lines: TaggedLine[]
  /** What the model sees: one `T01| text` line per line. */
  text: string
  totalChars: number
  shownChars: number
  /** Text the model did not see. */
  truncated: boolean
  linesCut: number
}

const tagOf = (n: number, prefix: string): string => prefix + String(n + 1).padStart(3, "0")

/** The view as the model reads it: a `## file` line when the file changes, then `T01| text` per line. */
export function viewText(lines: TaggedLine[]): string {
  const out: string[] = []
  let where: string | undefined
  for (const l of lines) {
    if (l.where !== undefined && l.where !== where) {
      out.push(`## ${l.where}`)
      where = l.where
    }
    out.push(`${l.tag}| ${l.text}`)
  }
  return out.join("\n")
}

/**
 * Tag the lines of a text, keeping its line breaks. Blank lines take no tag.
 * A line is never shown in half by the character cap: when the cap is reached
 * the line is left out whole and counted as not shown.
 */
export function viewOf(
  text: string,
  opts: { capChars?: number; lineCap?: number; prefix?: string } = {},
): TaggedView {
  const capChars = opts.capChars ?? TOOL_OUTPUT_CAP
  const lineCap = opts.lineCap ?? LINE_CAP
  const prefix = opts.prefix ?? "T"
  const raw = text.split("\n")
  const lines: TaggedLine[] = []
  let shownChars = 0
  let linesCut = 0
  let stop = -1
  for (let i = 0; i < raw.length; i++) {
    const length = raw[i]!.length + 1
    if (shownChars + length > capChars) {
      stop = i
      break
    }
    shownChars += length
    const body = raw[i]!.replace(/\r$/, "")
    if (body.trim().length === 0) continue
    const cut = body.length > lineCap
    if (cut) linesCut++
    lines.push({ tag: tagOf(lines.length, prefix), line: i + 1, text: cut ? body.slice(0, lineCap) + CUT_MARK : body, cut })
  }
  // Nothing was lost when what is left is blank.
  const truncated = stop !== -1 && raw.slice(stop).join("\n").trim().length > 0
  return {
    lines,
    text: lines.length > 0 ? viewText(lines) : "(blank)",
    totalChars: text.length,
    shownChars: truncated ? shownChars : text.length,
    truncated,
    linesCut,
  }
}

export interface LineRequest {
  /** Question name, and the key of its answer. */
  key: string
  question: string
  focus: string
}

export interface LineRank {
  tag: string
  probability: number
}

export interface Usage {
  inputTokens: number
  outputTokens: number
}

const NO_USAGE: Usage = { inputTokens: 0, outputTokens: 0 }

function plus(a: Usage, b: Usage | undefined): Usage {
  return { inputTokens: a.inputTokens + (b?.inputTokens ?? 0), outputTokens: a.outputTokens + (b?.outputTokens ?? 0) }
}

function optionsFor(tags: string[], none: string | null): Record<string, string | null> {
  const options: Record<string, string | null> = {}
  for (const tag of tags) options[tag] = null
  if (none !== null) options[NONE] = none
  return options
}

function ranked(probabilities: Record<string, number>): LineRank[] {
  return Object.entries(probabilities)
    .filter(([tag]) => tag !== NONE)
    .sort((a, b) => b[1] - a[1])
    .map(([tag, probability]) => ({ tag, probability }))
}

/**
 * Rank the lines of one document for several questions at once.
 *
 * `context` and the document under `docKey` form the state. With more lines
 * than one Choice can rank, a first request chooses a window of lines for each
 * question and a second ranks the lines inside that window.
 *
 * `none` adds an option for "no line does this". Leave it out when a verdict
 * has already said that some line does: offered a way out, the model takes it.
 */
export async function rankLinesFor(
  jev: Jev,
  context: Record<string, unknown>,
  docKey: string,
  lines: TaggedLine[],
  items: LineRequest[],
  none: string | null,
  opts: { signal?: AbortSignal } = {},
): Promise<{ ranks: Map<string, LineRank[]>; usage: Usage }> {
  const ranks = new Map<string, LineRank[]>()
  if (items.length === 0 || lines.length === 0) return { ranks, usage: NO_USAGE }
  const ask = (state: unknown, questions: Record<string, unknown>) => jev.ask(state, questions, opts)

  if (lines.length <= CHOICE_LINE_CAP) {
    const options = optionsFor(
      lines.map((l) => l.tag),
      none,
    )
    const questions: Record<string, unknown> = {}
    for (const item of items) questions[item.key] = choice({ question: item.question, focus: item.focus }, options)
    const res = await ask({ ...context, [docKey]: viewText(lines) }, questions)
    for (const item of items) {
      const a = res.answers[item.key]
      if (a?.kind === "choice") ranks.set(item.key, ranked(a.probabilities))
    }
    return { ranks, usage: res.usage }
  }

  const windows: { id: string; lines: TaggedLine[] }[] = []
  for (let i = 0; i < lines.length; i += WINDOW_LINES) {
    const slice = lines.slice(i, i + WINDOW_LINES)
    windows.push({ id: `W${windows.length + 1}`, lines: slice })
  }
  const windowOptions: Record<string, string | null> = {}
  for (const w of windows) {
    windowOptions[w.id] = `\`${docKey}\` lines ${w.lines[0]!.tag} to ${w.lines[w.lines.length - 1]!.tag}`
  }
  if (none !== null) windowOptions[NONE] = none
  const windowQuestions: Record<string, unknown> = {}
  for (const item of items) {
    windowQuestions[item.key] = choice(
      { question: `${item.question} Choose the window of lines that holds it.`, focus: item.focus },
      windowOptions,
    )
  }
  const first = await ask({ ...context, [docKey]: viewText(lines) }, windowQuestions)
  let usage: Usage = first.usage
  const byWindow = new Map<string, LineRequest[]>()
  for (const item of items) {
    const a = first.answers[item.key]
    if (a?.kind !== "choice" || a.choice === NONE) {
      ranks.set(item.key, [])
      continue
    }
    const members = byWindow.get(a.choice) ?? []
    members.push(item)
    byWindow.set(a.choice, members)
  }
  for (const [id, members] of byWindow) {
    const window = windows.find((w) => w.id === id)
    if (!window) continue
    const options = optionsFor(
      window.lines.map((l) => l.tag),
      none,
    )
    const questions: Record<string, unknown> = {}
    for (const item of members) questions[item.key] = choice({ question: item.question, focus: item.focus }, options)
    const res = await ask({ ...context, [docKey]: viewText(window.lines) }, questions)
    usage = plus(usage, res.usage)
    for (const item of members) {
      const a = res.answers[item.key]
      if (a?.kind === "choice") ranks.set(item.key, ranked(a.probabilities))
    }
  }
  return { ranks, usage }
}

/** The lines a ranking names, most likely first, down to the floor. */
export function evidenceOf(ranking: LineRank[], lines: TaggedLine[], floor: number, most: number): TaggedLine[] {
  const byTag = new Map(lines.map((l) => [l.tag, l]))
  const out: TaggedLine[] = []
  for (const r of ranking) {
    if (out.length >= most) break
    if (r.probability < floor) break
    const line = byTag.get(r.tag)
    if (line) out.push(line)
  }
  return out
}
