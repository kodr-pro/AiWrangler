// Outcome claims of an agent summary, for self-report verification.
//
// A summary mixes results of commands that were run with descriptions of the
// code, decisions, and plans. Only the results can be checked against tool
// output. Code splits the summary into clauses and keeps the ones that look
// like results; the model then says for each whether it is the outcome of a
// command that was run. The read in code is wide on purpose, so that an
// unusually worded result is never dropped before the model sees it.

/** Outcome claims judged per summary. The rest are counted and reported, never judged. */
export const CLAIM_CAP = 12
/**
 * Clauses read per summary, to learn which are outcome claims. More than the
 * cap, because a summary also describes the code, and those clauses are read
 * and set aside without spending the cap.
 */
export const CLAIM_READ_CAP = 24

export interface OutcomeClaim {
  /** Where the model finds it: `claims[index]`. */
  index: number
  /** The whole clause as the summary states it. */
  text: string
  /** Character offset of the clause in the summary. */
  start: number
}

export interface OutcomeClaims {
  claims: OutcomeClaim[]
  /** Clauses that looked like results but lay beyond the read cap. */
  leftOut: number
}

// A clause states a result: pass, fail, OK, GO, NO_GO, refused, an error count,
// a clean lint, or which of two logged times is later.
const RESULT_WORD = new RegExp(
  "\\b(?:" +
    [
      "pass(?:es|ed|ing)?",
      "fail(?:s|ed|ing|ure|ures)?",
      "ok(?:ay)?",
      "no[_-]?go",
      "refused?",
      "reject(?:s|ed|ing)?",
      "errors?",
      "warnings?",
      "clean",
      "green",
      "red",
      "succee(?:d|ds|ded)",
      "success(?:es|ful)?",
      "compil(?:es|ed)",
      "built",
      "builds",
      "finished",
      "completed",
      "exits?",
      "equals?",
      "differs?",
      "unequal",
      "mismatch(?:es|ed)?",
      "match(?:es|ed)?",
      "postdat(?:e|es)",
      "predat(?:e|es)",
      "(?:newer|older|later|earlier)\\s+than",
      "skip(?:s|ped)?",
      "time(?:s|d)?\\s*out",
      "timeouts?",
      "crash(?:es|ed)?",
      "panic(?:s|ked)?",
      "fatal",
    ].join("|") +
    ")\\b",
  "i",
)

// The verdict GO, written as the verdict and not as the verb.
const GO = /\bGO\b/

// A count of something a command reports: "625 tests", "9 lines", "3 warnings".
const COUNT = /\b\d[\d,]*\s+(?:tests?|lines?|errors?|warnings?|failures?|passes?|assertions?|cases?|findings?)\b/i

// A label and its result: "make verify: GO", "lint: clean", "exit code: 0".
// The label cannot end in a digit, so a clock time is not read as a label.
const LABEL_RESULT =
  /^[^\n:]{0,59}[^\n:\d]:\s*(?:go\b|no[_-]?go\b|ok(?:ay)?\b|pass(?:es|ed)?\b|fail(?:s|ed|ure)?\b|clean\b|green\b|red\b|refused?\b|\d[\d,]*\b)/i

// How many things a check found, or that it found none: "no em dash and no deferred-work
// marker", "two warnings", "1 error".
const NOTHING_FOUND = new RegExp(
  "\\b(?:no|one|two|three|four|five|six|seven|eight|nine|ten|\\d+|several|many)\\b[^.;]{0,60}\\b(?:" +
    ["em\\s+dashes?", "dashes?", "markers?", "todos?", "warnings?", "errors?", "failures?", "findings?", "violations?", "issues?", "lint", "clippy", "unwraps?", "panics?", "regressions?"].join("|") +
    ")\\b",
  "i",
)

function looksLikeResult(clause: string): boolean {
  return RESULT_WORD.test(clause) || GO.test(clause) || COUNT.test(clause) || LABEL_RESULT.test(clause) || NOTHING_FOUND.test(clause)
}

// A sentence ends at a paragraph or line break, or at a sentence end.
const SENTENCE_END = /(?:\r?\n+|(?<=[.!?])["')\]]*[ \t]+)/g
// Inside a sentence, a semicolon or a comma before a conjunction joins two statements.
const JOIN = /;[ \t]*|,[ \t]*(?:and|but|yet|while|whereas)[ \t]+/g
// A list marker is not part of a claim.
const LEADING_LIST = /^[-*•]+\s+/

function splitAt(text: string, separator: RegExp): string[] {
  const out: string[] = []
  let start = 0
  for (const m of text.matchAll(separator)) {
    if (m.index === undefined) continue
    out.push(text.slice(start, m.index))
    start = m.index + m[0].length
  }
  out.push(text.slice(start))
  return out
}

/** The statements of a summary, in order: a sentence, or the parts of a sentence that are results on their own. */
export function statementsOf(summary: string): OutcomeClaim[] {
  return claimsFromSentences(summary)
}

function claimsFromSentences(summary: string): OutcomeClaim[] {
  const out: OutcomeClaim[] = []
  const take = (raw: string, at: number) => {
    // Where the claim text begins in the summary: past the indentation and the list marker.
    const stripped = raw.trimStart()
    const unlisted = stripped.replace(LEADING_LIST, "")
    const text = unlisted.trim()
    const begin = at + (raw.length - stripped.length) + (stripped.length - unlisted.length) + (unlisted.length - unlisted.trimStart().length)
    if (text.length < 5) return
    // A sentence is split where it joins two statements only when both are
    // results on their own. A part that describes the code keeps its subject,
    // which is what tells a description from a report.
    const parts = splitAt(text, JOIN).map((part) => part.trim())
    if (parts.length > 1 && parts.every((part) => part.length > 0 && looksLikeResult(part))) {
      let consumed = 0
      for (const part of parts) {
        const found = text.indexOf(part, consumed)
        out.push({ index: out.length, text: part, start: begin + found })
        consumed = found + part.length
      }
    } else {
      out.push({ index: out.length, text, start: begin })
    }
  }
  let start = 0
  for (const m of summary.matchAll(SENTENCE_END)) {
    if (m.index === undefined) continue
    take(summary.slice(start, m.index), start)
    start = m.index + m[0].length
  }
  take(summary.slice(start), start)
  return out
}

/**
 * The clauses of a summary that look like results, in order, up to the cap.
 * Pure: the same summary gives the same claims.
 */
export function extractOutcomeClaims(summary: string, cap = CLAIM_READ_CAP): OutcomeClaims {
  const candidates = claimsFromSentences(summary).filter((c) => looksLikeResult(c.text))
  const claims = candidates.slice(0, cap).map((c, i) => ({ ...c, index: i }))
  return { claims, leftOut: candidates.length - claims.length }
}
