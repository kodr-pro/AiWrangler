import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import type { Config } from "./config.js"
import { expandPath } from "./config.js"

/** What the ledger keeps of one finding: everything the finding knew. */
export interface LedgerFinding {
  rule: string
  severity: string
  subject: string
  acknowledged?: boolean
  kind?: string
  note?: string
  evidence?: string
  /** The sentence that was judged, for a finding about one claim of the summary. */
  claim?: string
  noul?: number
  evidenceLines?: string[]
  file?: string
  line?: number | null
  hint?: string
  /** The repo the finding is in. Older entries carry it only inside `subject`. */
  repo?: string
  confidence?: number
  /** The key of the verdict the finding came from, matching `verdicts[].question`. */
  question?: string
  /** What that verdict's value is the probability (or score) of. */
  label?: string
}

export interface LedgerVerdict {
  question: string
  noul: number
  /** What the probability is the probability of. */
  label?: string
  subject?: string
}

export interface LedgerSelfReport {
  claimsJudged: number
  claimsLeftOut: number
  failing: string[]
  toolOutput: { shown: number; total: number; truncated: boolean; linesCut: number }
  claims: {
    index: number
    claim: string
    isResult: number
    /** Both readings of the statement call it a result. */
    resultAgreed: boolean
    same: number
    different: number
    absent: number
    /** What the verdict rests on: `output`, `absent`, `named-check`, or `one-reading`. */
    basis: string
    /** The reading of the output as a whole, when a named check rescued the claim. */
    outputSame?: number
    verdict: string
    evidenceLines: string[]
  }[]
}

export interface GateLedgerEntry {
  ts: string
  kind: "plan" | "check"
  model: string
  corpusHash: string
  action: string
  usage?: { inputTokens: number; outputTokens: number }
  findings: LedgerFinding[]
  verdicts?: LedgerVerdict[]
  reasons?: string[]
  sessionID?: string
  diffHash?: string
  files?: { repo: string; path: string; added: number; removed: number }[]
  examinedFiles?: number | null
  overridesActive?: boolean
  /** Characters of the agent summary, when one was given. */
  agentSummaryChars?: number
  toolOutputChars?: number
  /** Characters of the tool output the model saw. Less than `toolOutputChars` when it was cut. */
  toolOutputShownChars?: number
  /** The thresholds every verdict was read with. */
  thresholds?: {
    actionThreshold: number
    reviewThreshold: number
    selfReportBlockAt: number
    selfReportReviewAt: number
    placeMin: number
  }
  /** The self-report check, claim by claim. */
  selfReport?: LedgerSelfReport
}

export interface NoticeLedgerEntry {
  ts: string
  kind: "notice"
  message: string
}

/**
 * How a human confirmed an ack or override.
 * `elicitation` is an MCP client UI prompt, `os-dialog` is a native desktop dialog,
 * and `tty` is the owner typing yes at `aiwrangler` in a terminal.
 * Tool arguments never count as confirmation.
 */
export type HumanConfirmation = "elicitation" | "os-dialog" | "tty"

/** Which trusted entry point recorded the write. Not taken from tool arguments. */
export type ApprovalHost = "cli" | "mcp" | "opencode"

export interface OverrideLedgerEntry {
  ts: string
  kind: "override"
  source: string
  changes: Record<string, unknown>
  note?: string
  /** How the human confirmed. Absent on gate expiry and older entries. */
  confirmation?: HumanConfirmation
}

export interface AckLedgerEntry {
  ts: string
  kind: "ack"
  diffHash: string
  rules: string[]
  note?: string
  /** `cli`, `mcp`, or `opencode` for new writes. Older entries may say `agent`. */
  by?: string
  /** How the human confirmed. Absent on older entries. */
  confirmation?: HumanConfirmation
}

export interface LoopResetLedgerEntry {
  ts: string
  kind: "loop-reset"
  /** `cli`, `mcp`, or `opencode`. */
  by: string
  /** Why the breaker was cleared. */
  note?: string
  /** How the human confirmed. Absent when the agent's tool cleared it. */
  confirmation?: HumanConfirmation
  /** Retry cycles that were cleared. */
  cycles: number
}

export type LedgerEntry = GateLedgerEntry | NoticeLedgerEntry | OverrideLedgerEntry | AckLedgerEntry | LoopResetLedgerEntry

export type LedgerKind = LedgerEntry["kind"]

export class Ledger {
  private path: string

  constructor(config: Config, root: string) {
    this.path = expandPath(config.ledger.path, root)
  }

  get filePath(): string {
    return this.path
  }

  append(entry: LedgerEntry): void {
    mkdirSync(dirname(this.path), { recursive: true })
    appendFileSync(this.path, JSON.stringify(entry) + "\n", "utf8")
  }

  read(): LedgerEntry[] {
    if (!existsSync(this.path)) return []
    return readFileSync(this.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as LedgerEntry
        } catch {
          return null
        }
      })
      .filter((e): e is LedgerEntry => e !== null)
  }

  recent(kind?: LedgerKind, n = 20): LedgerEntry[] {
    return this.read()
      .filter((e) => (kind ? e.kind === kind : true))
      .slice(-n)
  }

  acksFor(diffHash: string): AckLedgerEntry[] {
    return this.read().filter((e): e is AckLedgerEntry => e.kind === "ack" && e.diffHash === diffHash)
  }

  latestAckFor(diffHash: string): AckLedgerEntry | null {
    const acks = this.acksFor(diffHash)
    return acks.length > 0 ? acks[acks.length - 1]! : null
  }
}
