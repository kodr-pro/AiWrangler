import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { sha256Hex } from "./hash.js"
import type { RepoDiff } from "./types.js"

export interface LoopCycle {
  ts: string
  diffHash: string
  /** Hash of the agent summary and the tool output the self-report judged. */
  reportHash?: string
  action: string
  /** One key per finding that has to be fixed. A cycle without progress has the same keys as the one before. */
  failKeys?: string[]
  topReasons: string[]
}

export interface LoopState {
  cycles: LoopCycle[]
}

export interface LoopVerdict {
  cycle: number
  repeatedDiff: boolean
  sameFindings: boolean
  escalate: boolean
  /** Set when an earlier diff saw more findings: how many of them are gone. */
  resolved?: { gone: number; before: number }
  reason?: string
}

/** What the owner types to clear the breaker. Named in the breaker's message. */
export const LOOP_RESET_COMMAND = "aiwrangler loop-reset --note TEXT"

export function diffFingerprint(diffText: string): string {
  return sha256Hex(diffText)
}

/**
 * The text a diff hash is taken over: per file its repo, old and new path, and
 * every added and deleted line. A change to what a diff removes changes the
 * hash, so an ack never carries over to a diff that deletes something else.
 */
export function diffTextOf(diffs: RepoDiff[]): string {
  const out: string[] = ["aiwrangler-diff v2"]
  for (const d of diffs) {
    for (const f of d.files) {
      out.push(`file\u0000${d.repo}\u0000${f.oldPath ?? ""}\u0000${f.path}\u0000${f.binary ? "binary" : "text"}`)
      for (const h of f.hunks) {
        for (const l of h.lines) {
          if (l.kind === "add") out.push("+" + l.text)
          else if (l.kind === "del") out.push("-" + l.text)
        }
      }
    }
  }
  return out.join("\n")
}

/** The text hashed before 0.1.8: paths and added lines only. Read to recognize older ledger entries. */
export function legacyDiffTextOf(diffs: RepoDiff[]): string {
  return diffs
    .flatMap((d) => d.files.map((f) => f.path + "\n" + f.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "add").map((l) => l.text)).join("\n")))
    .join("\n")
}

/** Fingerprint of what the self-report judged: the summary and the tool output. */
export function reportFingerprint(agentSummary: string, toolOutput: string): string {
  return sha256Hex(JSON.stringify([agentSummary, toolOutput]))
}

const sameSet = (a: string[], b: string[]): boolean => a.length === b.length && a.every((k, i) => k === b[i])

export class LoopTracker {
  private path: string
  private state: LoopState

  constructor(statePath: string) {
    this.path = statePath
    this.state = { cycles: [] }
    if (existsSync(statePath)) {
      try {
        const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Partial<LoopState>
        this.state = { cycles: Array.isArray(parsed.cycles) ? parsed.cycles : [] }
      } catch {
        this.state = { cycles: [] }
      }
    }
  }

  get history(): LoopCycle[] {
    return this.state.cycles
  }

  record(cycle: LoopCycle): void {
    this.state.cycles = [...this.state.cycles.slice(-9), cycle]
    mkdirSync(dirname(this.path), { recursive: true })
    writeFileSync(this.path, JSON.stringify(this.state), "utf8")
  }

  reset(): void {
    this.state = { cycles: [] }
    mkdirSync(dirname(this.path), { recursive: true })
    writeFileSync(this.path, JSON.stringify(this.state), "utf8")
  }

  /**
   * A cycle is without progress only when the diff and the set of findings are
   * both those of the cycle before. A changed diff, or any finding gained,
   * lost, or moved, starts the count again.
   */
  evaluate(diffHash: string, failKeys: string[], maxCycles: number): LoopVerdict {
    const last = this.state.cycles[this.state.cycles.length - 1]
    if (!last) return { cycle: 1, repeatedDiff: false, sameFindings: false, escalate: false }

    const before = last.failKeys ?? []
    const repeatedDiff = last.diffHash === diffHash
    const sameFindings = sameSet(before, failKeys)
    const cycle = repeatedDiff && sameFindings ? this.consecutiveStalls(diffHash, failKeys) + 1 : 1
    const gone = before.filter((k) => !failKeys.includes(k)).length
    const resolved = repeatedDiff && gone > 0 ? { gone, before: before.length } : undefined

    if (cycle >= maxCycles) {
      return {
        cycle,
        repeatedDiff,
        sameFindings,
        escalate: true,
        reason:
          `circuit breaker: ${cycle} consecutive wrangler cycles without progress (same diff: ${repeatedDiff}, same findings: ${sameFindings}); ` +
          `stop retrying and surface to the user. The owner can clear it with: ${LOOP_RESET_COMMAND}`,
      }
    }
    return { cycle, repeatedDiff, sameFindings, escalate: false, ...(resolved ? { resolved } : {}) }
  }

  private consecutiveStalls(diffHash: string, failKeys: string[]): number {
    let n = 0
    for (let i = this.state.cycles.length - 1; i >= 0; i--) {
      const c = this.state.cycles[i]!
      if (c.diffHash === diffHash && sameSet(c.failKeys ?? [], failKeys)) n++
      else break
    }
    return n
  }
}
