// Where a semantic finding is: the added line it is about.
//
// A semantic verdict is one probability for the whole diff. To name the line,
// code tags every added line with a short id and, only when a verdict fires,
// asks the model to choose among them. The choice offers no way out: the
// verdict already said that some line is it. A finding that cannot name its
// line is a review, never a block or a human review.

import type { Jev } from "../../jev/client.js"
import { rankLinesFor, type LineRequest, type TaggedLine, type Usage } from "./lines.js"

/** A chosen line is the place from this probability on. Below it no line is named. */
export const PLACE_MIN = 0.3

export interface PlaceView {
  /** The name of the document in the state the model reads. */
  key: string
  lines: TaggedLine[]
  /** For each tag, the repo and file its line is in, and the line as written. */
  files: Map<string, { repo: string; file: string; raw: string }>
}

export interface Place {
  repo: string
  file: string
  line: number | null
  /** The line as written. */
  text: string
  /** The probability the model gave this line. */
  probability: number
}

export interface PlaceRequest extends LineRequest {
  /** The view the line is chosen in. */
  where: string
}

const NO_USAGE: Usage = { inputTokens: 0, outputTokens: 0 }

/**
 * For each request, the added line it names, or nothing. Requests that share
 * a view are answered in one request to the model.
 */
export async function locateLines(
  jev: Jev,
  context: Record<string, unknown>,
  views: PlaceView[],
  requests: PlaceRequest[],
  opts: { signal?: AbortSignal } = {},
): Promise<{ places: Map<string, Place>; usage: Usage }> {
  const places = new Map<string, Place>()
  const answers = await Promise.all(
    views.map(async (view) => {
      const members = requests.filter((r) => r.where === view.key)
      const ranked = await rankLinesFor(jev, context, view.key, view.lines, members, null, opts)
      return { view, members, ranked }
    }),
  )
  const usage: Usage = { ...NO_USAGE }
  for (const { view, members, ranked } of answers) {
    usage.inputTokens += ranked.usage.inputTokens
    usage.outputTokens += ranked.usage.outputTokens
    for (const m of members) {
      const top = ranked.ranks.get(m.key)?.[0]
      if (!top || top.probability < PLACE_MIN) continue
      const line = view.lines.find((l) => l.tag === top.tag)
      const owner = view.files.get(top.tag)
      if (!line || !owner) continue
      places.set(m.key, { repo: owner.repo, file: owner.file, line: line.line, text: owner.raw, probability: top.probability })
    }
  }
  return { places, usage }
}
