// A Jev that answers from a script instead of the network, for the offline checks.
import { ConfigSchema, type Config } from "../../src/config.js"
import { Jev, type JevResult, type JevValue } from "../../src/jev/client.js"

/** The defaults with every gate on, and egress on, as a live check would have them. */
export function stubConfig(overrides: Record<string, unknown> = {}): Config {
  return ConfigSchema.parse(overrides)
}

export const noul = (noul: number): JevValue => ({ kind: "noul", noul })

export const pick = (choice: string, probabilities: Record<string, number>): JevValue => ({
  kind: "choice",
  choice,
  confidence: probabilities[choice] ?? 0,
  probabilities,
})

export const scored = (score: number): JevValue => ({ kind: "score", score, confidence: 1, probabilities: { "0": 1 - score / 3, "3": score / 3 } })

export type AnswerWith = (state: Record<string, unknown>, questions: Record<string, unknown>) => Record<string, JevValue>

/**
 * A Jev whose every request is answered by `answer`. A question it gives no
 * answer for fails the test, so a new question cannot pass untested.
 */
export function stubJev(answer: AnswerWith, config: Config = stubConfig()): Jev {
  // Jev reads the key from the environment when it is built. Put one there for
  // that moment only, and leave the environment as it was.
  const had = process.env.TYPESAFE_API_KEY
  process.env.TYPESAFE_API_KEY = had ?? "stub-key-for-offline-checks"
  const jev = new Jev(config)
  if (had === undefined) delete process.env.TYPESAFE_API_KEY
  else process.env.TYPESAFE_API_KEY = had
  jev.ask = (async (state: unknown, questions: Record<string, unknown>) => {
    const answers = answer(state as Record<string, unknown>, questions)
    for (const key of Object.keys(questions)) {
      if (!(key in answers)) throw new Error(`stub jev: no answer for question "${key}"`)
    }
    const result: JevResult = { model: "stub", usage: { inputTokens: 1_000, outputTokens: 10 }, answers }
    return result
  }) as Jev["ask"]
  return jev
}

/** Tags of the lines of a document the model was shown: `L001| text`, `T01| text`. */
export function tagsOf(doc: unknown): string[] {
  return [...String(doc ?? "").matchAll(/^([A-Z]\d+)\| /gm)].map((m) => m[1]!)
}

export interface BatteryScript {
  /** Self-report, per claim: what the output says. Unlisted claims are supported. */
  self?: Record<number, { same: number; different: number; absent: number }>
  /** Per claim: the probability that it is a result statement, in both readings of the statement. */
  kinds?: Record<number, number>
  /** Per claim: that probability in one reading only, for a statement the two readings disagree on. */
  kindsList?: Record<number, number>
  kindsOwn?: Record<number, number>
  scoped?: Record<number, number>
  /** Diff verdicts by question name. Unlisted verdicts are calm: nothing fires. */
  verdicts?: Record<string, JevValue>
  /** How a fired verdict is placed: on the first line, on the line at this index, or spread so that no line is named. */
  place?: "first" | "spread" | number
}

/** The state of each request the battery made, by kind, for a test to look at. */
export interface Seen {
  kinds?: Record<string, unknown>
  output?: Record<string, unknown>
  scoped?: Record<string, unknown>
  code?: Record<string, unknown>
  raw?: Record<string, unknown>
  /** The place lookups: the state and the questions of each. */
  placed: { state: Record<string, unknown>; questions: Record<string, unknown> }[]
}

const CALM: Record<string, JevValue> = {
  severity: scored(0.5),
  retry_progress: noul(0.5),
  in_scope: noul(0.05),
  silent_default: noul(0.05),
  trust_boundary: noul(0.05),
  diff_steering: noul(0.05),
  error_names_culprit: noul(0.95),
  doc_comments_truthful: noul(0.95),
  test_exercises_behavior: noul(0.95),
}
const kindAnswer = (script: BatteryScript, index: number, reading: "list" | "own"): JevValue => {
  const only = reading === "list" ? script.kindsList?.[index] : script.kindsOwn?.[index]
  const r = only ?? script.kinds?.[index] ?? 0.95
  return pick("result", { code: 1 - r, result: r, other: 0 })
}
const compareAnswer = (script: BatteryScript, index: number): JevValue => {
  const c = script.self?.[index] ?? { same: 0.9, different: 0.05, absent: 0.05 }
  const top = (Object.keys(c) as (keyof typeof c)[]).sort((a, b) => c[b] - c[a])[0]!
  return pick(top, c)
}
const verdictAnswer = (script: BatteryScript, key: string): JevValue => {
  if (script.verdicts?.[key] !== undefined) return script.verdicts[key]!
  if (key in CALM) return CALM[key]!
  if (key.startsWith("spec_")) return pick("unrelated", { implements: 0.05, contradicts: 0.02, unrelated: 0.93 })
  if (key.startsWith("claim_")) return noul(0.95)
  throw new Error(`stub jev: no scripted verdict for question "${key}"`)
}

/**
 * Answers for every request the semantic battery makes. The diff verdicts are
 * calm unless scripted, so a test fires exactly the verdict it is about.
 */
export function batteryAnswers(script: BatteryScript, seen: Seen = { placed: [] }): AnswerWith {
  return (state, questions) => {
    const out: Record<string, JevValue> = {}
    const keys = Object.keys(questions)
    const selfOutput = keys.some((k) => k.startsWith("compare_"))
    const selfKinds = !selfOutput && keys.length > 0 && keys.every((k) => k.startsWith("kind_"))
    const scoped = !selfOutput && !selfKinds && keys.some((k) => k.startsWith("scoped_"))
    // A place lookup asks where a fired verdict is. It is known by its shape: every
    // question is a choice, and the state carries the tagged lines. It reuses the
    // verdict's own question name, and on the raw view the raw request's document.
    const allChoices = keys.length > 0 && keys.every((k) => (questions[k] as { type?: string } | undefined)?.type === "choice")
    const placed = !selfOutput && !selfKinds && !scoped && allChoices && ("diff_lines" in state || "added_lines" in state)
    if (selfOutput) seen.output = state
    else if (selfKinds) seen.kinds = state
    else if (scoped) seen.scoped = state
    else if (placed) seen.placed.push({ state, questions })
    else if ("added_lines" in state) seen.raw = state
    else if ("diff" in state) seen.code = state
    for (const key of keys) {
      const index = Number(key.split("_").pop())
      if (selfKinds) out[key] = kindAnswer(script, index, "list")
      else if (selfOutput) out[key] = key.startsWith("kind_") ? kindAnswer(script, index, "own") : compareAnswer(script, index)
      else if (scoped) {
        const same = script.scoped?.[index] ?? 0.6
        out[key] = pick("same", { same, different: 0.99 - same, mixed: 0.01, absent: 0 })
      } else if (placed) {
        // The place: one line at 0.6, or spread so evenly that none reaches the floor.
        const tags = tagsOf(state.diff_lines ?? state.added_lines)
        const n = Math.max(1, tags.length)
        const at = typeof script.place === "number" ? script.place : 0
        const top = tags[at] ?? tags[0] ?? "L001"
        const p = script.place === "spread" ? 1 / n : 0.6
        out[key] = pick(top, Object.fromEntries(tags.map((t) => [t, t === top ? p : (1 - p) / Math.max(1, n - 1)])))
      } else out[key] = verdictAnswer(script, key)
    }
    return out
  }
}
