// Owner CLI: TTY confirmation, --yes refusal, OS-dialog injection, diff-hash binding.
// Opencode native tools have no MCP session, so with the dialog disabled they refuse.
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { pathToFileURL } from "node:url"
import { checkGate, configReport, requestHumanAck } from "../src/core.js"
import { runCli } from "../src/cli.js"
import { confirmOsDialog } from "../src/osdialog.js"
import type { AckLedgerEntry, LedgerEntry, LoopResetLedgerEntry, OverrideLedgerEntry } from "../src/ledger.js"

let failures = 0
function check(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    process.stdout.write(`  ok    ${name}\n`)
  } else {
    failures++
    process.stdout.write(`  FAIL  ${name}${detail ? `: ${detail}` : ""}\n`)
  }
}

const root = join(import.meta.dirname, "..")
const cliBin = join(root, "dist", "cli.js")
const toolsPath = join(root, "dist", "tools.js")
if (!existsSync(cliBin) || !existsSync(toolsPath)) {
  console.error("dist/cli.js or dist/tools.js missing; run npm run build")
  process.exit(1)
}

const fixture = join(root, ".verify-cli-fixture")
rmSync(fixture, { recursive: true, force: true })
mkdirSync(join(fixture, ".aiwrangler"), { recursive: true })
writeFileSync(
  join(fixture, "aiwrangler.config.json"),
  JSON.stringify({
    model: "stub",
    egress: { semantic: false, warnOncePerSession: false },
    corpus: { spec: "spec.md", rules: "rules.md" },
  }),
)
const corpusDir = join(root, "evals", "corpus")
writeFileSync(join(fixture, "spec.md"), readFileSync(join(corpusDir, "spec.md"), "utf8"))
writeFileSync(join(fixture, "rules.md"), readFileSync(join(corpusDir, "rules.md"), "utf8"))
writeFileSync(join(fixture, ".gitignore"), ".aiwrangler/\n")
execFileSync("git", ["init", "-q"], { cwd: fixture })
execFileSync("git", ["add", "-A"], { cwd: fixture })
execFileSync("git", ["-c", "user.email=v@cli", "-c", "user.name=cli", "commit", "-qm", "fixture"], { cwd: fixture })

function ledger(): LedgerEntry[] {
  const path = join(fixture, ".aiwrangler", "ledger.jsonl")
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LedgerEntry)
}

function acks(): AckLedgerEntry[] {
  return ledger().filter((e): e is AckLedgerEntry => e.kind === "ack")
}

function overrides(): OverrideLedgerEntry[] {
  return ledger().filter((e): e is OverrideLedgerEntry => e.kind === "override")
}

function runBin(args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [cliBin, ...args], {
      encoding: "utf8",
      timeout: 5000,
      cwd: fixture,
      stdio: ["ignore", "pipe", "pipe"],
    })
    return { code: 0, stdout, stderr: "" }
  } catch (err) {
    const e = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer }
    const text = (value: string | Buffer | undefined) => (value === undefined ? "" : value.toString())
    return { code: e.status ?? 1, stdout: text(e.stdout), stderr: text(e.stderr) }
  }
}

function captureIO(isTTY: boolean) {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean }
  input.isTTY = isTTY
  const out: string[] = []
  const err: string[] = []
  const output = new PassThrough()
  const error = new PassThrough()
  output.on("data", (chunk) => out.push(chunk.toString()))
  error.on("data", (chunk) => err.push(chunk.toString()))
  return { input, output, error, stdout: () => out.join(""), stderr: () => err.join("") }
}

async function runInjected(args: string[], isTTY: boolean, answer?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const io = captureIO(isTTY)
  const [cmd, ...rest] = args
  if (!cmd) throw new Error("missing command")
  const pending = runCli([cmd, "--dir", fixture, ...rest], io)
  if (answer !== undefined) {
    io.input.write(answer.endsWith("\n") ? answer : answer + "\n")
  }
  const code = await Promise.race([
    pending,
    new Promise<number>((_, reject) => setTimeout(() => reject(new Error("cli hung")), 3000)),
  ])
  return { code, stdout: io.stdout(), stderr: io.stderr() }
}

process.stdout.write("CLI verification: owner ack/override outside MCP\n")

// Fail closed for in-process dialogs so this suite never opens zenity.
process.env.AIWRANGLER_OS_DIALOG = "off"
check("os dialog off is unavailable", (await confirmOsDialog("probe")) === "unavailable")

writeFileSync(join(fixture, "keys.ts"), "export const rotationIntervalSeconds = 42\n")
const first = await checkGate(fixture, { task: "cli verify" })
check("dirty key file is not a pass", first.includes("RULE-10") && first.includes("human"), first.split("\n")[0])
const recorded = ledger().filter((e) => (e.kind === "check" || e.kind === "plan") && e.diffHash !== undefined).at(-1)
const diffHash = recorded && "diffHash" in recorded ? recorded.diffHash : undefined
check("ledger stored a diff hash", typeof diffHash === "string" && /^[0-9a-f]{16,}$/.test(diffHash))

const refused = runBin(["ack", "--dir", fixture, "--rules", "RULE-10", "--note", "agent pipe"])
check("non-tty ack exits non-zero", refused.code !== 0, `code=${refused.code}`)
check("non-tty ack is refused", refused.stderr.includes("refusing") && !refused.stdout.includes("acknowledged:"), refused.stderr)
check("refused ack wrote nothing", acks().length === 0)

const badHash = runBin(["ack", "--dir", fixture, "--rules", "RULE-10", "--diff-hash", "not-a-hash"])
check("invalid diff hash rejected before the prompt", badHash.code !== 0 && badHash.stderr.includes("invalid diffHash"), badHash.stderr)
check("invalid diff hash wrote nothing", acks().length === 0)

const unknown = runBin(["ack", "--dir", fixture, "--rules", "RULE-10", "--diff-hash", "ffffffffffffffff"])
check("unknown diff hash rejected before the prompt", unknown.code !== 0 && unknown.stderr.includes("not found"), unknown.stderr)
check("unknown diff hash wrote nothing", acks().length === 0)

const yesFlag = runBin(["ack", "--dir", fixture, "--rules", "RULE-10", "--note", "flag is not a human", "--yes"])
check("cli --yes does not authorize an ack", yesFlag.code !== 0 && yesFlag.stderr.includes("does not authorize") && !yesFlag.stdout.includes("acknowledged:"), yesFlag.stderr)
check("--yes wrote nothing", acks().length === 0)

const tools = (await import(pathToFileURL(toolsPath).href)) as {
  wrangler_ack: { execute: (args: { rules?: string[]; note?: string; diffHash?: string }, ctx: { directory: string }) => Promise<string> }
  wrangler_loop_reset: { execute: (args: Record<string, never>, ctx: { directory: string }) => Promise<string> }
  wrangler_override: {
    execute: (
      args: { set?: { gates?: Record<string, boolean>; activePolicy?: string }; clear?: boolean; note?: string },
      ctx: { directory: string },
    ) => Promise<string>
  }
}
const ctx = { directory: fixture }
const listed = await tools.wrangler_ack.execute({}, ctx)
check("opencode ack tool lists pending findings", listed.includes("RULE-10") && listed.includes("cannot answer"), listed.split("\n")[0])
const agentAck = await tools.wrangler_ack.execute(
  { rules: ["RULE-10"], note: "opencode self-ack", ...(typeof diffHash === "string" ? { diffHash } : {}) },
  ctx,
)
check(
  "opencode ack tool cannot write without a dialog",
  agentAck.includes("Nothing was recorded") && !agentAck.includes("acknowledged:"),
  agentAck,
)
check("opencode ack tool wrote nothing", acks().length === 0)

const deniedDialog = await requestHumanAck(
  fixture,
  { rules: ["RULE-10"], note: "dialog deny" },
  { by: "mcp", osDialog: async () => "deny" },
)
check("injected dialog deny writes nothing", deniedDialog.includes("declined") && acks().length === 0, deniedDialog)

const dialogAck = await requestHumanAck(
  fixture,
  { rules: ["RULE-10"], note: "desktop approve" },
  { by: "mcp", osDialog: async () => "approve" },
)
check(
  "injected dialog approve records os-dialog",
  dialogAck.startsWith("acknowledged:") && dialogAck.includes("confirmation: os-dialog"),
  dialogAck,
)
const osAck = acks().at(-1)
check(
  "ledger ack is mcp provenance bound to the recorded diff",
  osAck?.by === "mcp" && osAck.confirmation === "os-dialog" && osAck.diffHash === diffHash && osAck.rules.includes("RULE-10"),
  JSON.stringify(osAck),
)

const afterDialog = await checkGate(fixture, { task: "cli verify" })
check("post-ack check records owner acknowledgment", afterDialog.includes("owner-acknowledged"), afterDialog.split("\n").slice(0, 8).join(" | "))

const declined = await runInjected(["ack", "--rules", "RULE-10", "--note", "nope"], true, "no")
check("tty decline writes nothing", declined.code !== 0 && declined.stderr.includes("not confirmed") && acks().length === 1, declined.stderr)

const typed = await runInjected(["ack", "--rules", "*", "--note", "typed yes"], true, "yes")
check("tty yes exits 0", typed.code === 0, typed.stderr + typed.stdout)
check("tty yes stdout names the confirmation", typed.stdout.includes("confirmation: tty"), typed.stdout)
const ttyAck = acks().at(-1)
check("ledger records the tty confirmation", ttyAck?.by === "cli" && ttyAck.confirmation === "tty" && ttyAck.rules.includes("*"), JSON.stringify(ttyAck))

writeFileSync(join(fixture, "keys.ts"), "export const rotationIntervalSeconds = 43\n")
const changed = await checkGate(fixture, { task: "cli verify" })
check("diff change voids the ack", changed.includes("RULE-10") && !changed.includes("owner-acknowledged"), changed.split("\n").slice(0, 6).join(" | "))

const setRefused = runBin(["override", "--dir", fixture, "--set", '{"gates":{"docDrift":false}}', "--note", "pipe"])
check("non-tty override is refused", setRefused.code !== 0 && setRefused.stderr.includes("refusing"), setRefused.stderr)
check("refused override wrote no file", !existsSync(join(fixture, ".aiwrangler", "runtime-overrides.json")))

const yesOverride = runBin(["override", "--dir", fixture, "--set", '{"gates":{"docDrift":false}}', "--yes"])
check("cli --yes does not authorize an override", yesOverride.code !== 0 && yesOverride.stderr.includes("does not authorize"), yesOverride.stderr)
check("--yes override wrote no file", !existsSync(join(fixture, ".aiwrangler", "runtime-overrides.json")))

const agentOverride = await tools.wrangler_override.execute({ set: { gates: { docDrift: false } }, note: "opencode" }, ctx)
check(
  "opencode override tool cannot write without a dialog",
  agentOverride.includes("Nothing was recorded") && !agentOverride.includes("ACTIVE"),
  agentOverride,
)
const agentClear = await tools.wrangler_override.execute({ clear: true }, ctx)
check("opencode override clear with nothing active is a no-op", agentClear.includes("no runtime overrides were active"), agentClear)
check("opencode override wrote no ledger entry", overrides().length === 0)

const badPolicy = runBin(["override", "--dir", fixture, "--set", '{"activePolicy":"yolo"}'])
check("unknown policy rejected before the prompt", badPolicy.code !== 0 && badPolicy.stderr.includes("invalid overrides"), badPolicy.stderr)
check("rejected policy wrote no file", !existsSync(join(fixture, ".aiwrangler", "runtime-overrides.json")))

const setOk = await runInjected(["override", "--set", '{"gates":{"docDrift":false}}', "--note", "owner disabled doc drift"], true, "yes")
check("tty override exits 0", setOk.code === 0, setOk.stderr + setOk.stdout)
check("tty override reports PASS expiry and confirmation", setOk.stdout.includes("expire on next PASS") && setOk.stdout.includes("confirmation: tty"), setOk.stdout)
const ovFile = JSON.parse(readFileSync(join(fixture, ".aiwrangler", "runtime-overrides.json"), "utf8")) as {
  expiresOn: string
  overrides: { gates?: Record<string, boolean> }
  note?: string
}
check("override file expires on pass", ovFile.expiresOn === "pass" && ovFile.overrides.gates?.docDrift === false && (ovFile.note ?? "").includes("doc drift"))
const ovEntry = overrides().at(-1)
check(
  "ledger override is cli provenance",
  ovEntry?.source === "cli" && ovEntry.confirmation === "tty" && (ovEntry.changes as { gates?: { docDrift?: boolean } }).gates?.docDrift === false,
  JSON.stringify(ovEntry),
)

check("override reflected in effective config", configReport(fixture).includes("off  check.docDrift"))
const report = runBin(["override", "--dir", fixture])
check("override report is read-only and shows the gate", report.code === 0 && report.stdout.includes("docDrift") && report.stdout.includes("expiresOn: pass"), report.stdout)

const clearRefused = runBin(["override", "--dir", fixture, "--clear"])
check("non-tty clear is refused", clearRefused.code !== 0 && clearRefused.stderr.includes("refusing"), clearRefused.stderr)
check("refused clear leaves the file", existsSync(join(fixture, ".aiwrangler", "runtime-overrides.json")))

const cleared = await runInjected(["override", "--clear", "--note", "owner restored strict"], true, "yes")
check("tty clear exits 0", cleared.code === 0 && cleared.stdout.includes("cleared by cli") && cleared.stdout.includes("confirmation: tty"), cleared.stderr + cleared.stdout)
check("clear removes the overrides file", !existsSync(join(fixture, ".aiwrangler", "runtime-overrides.json")))
const clearEntry = overrides().at(-1)
check(
  "ledger records the manual clear with tty confirmation",
  clearEntry?.source === "cli" && clearEntry.confirmation === "tty" && (clearEntry.changes as { cleared?: string }).cleared === "manual",
  JSON.stringify(clearEntry),
)
check("config restored after clear", configReport(fixture).includes("on   check.docDrift"))

const help = runBin(["--help"])
check(
  "help exits 0 and names every command",
  help.code === 0 && ["aiwrangler ack", "aiwrangler override", "aiwrangler loop-reset", "aiwrangler version"].every((c) => help.stdout.includes(c)) && help.stdout.includes("does not authorize"),
)

// --- the gate says its own version ---
const pkgVersion = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version
const version = runBin(["version"])
check("`aiwrangler version` prints the package version and nothing else", version.code === 0 && version.stdout === `${pkgVersion}\n`, JSON.stringify(version.stdout))
check("`aiwrangler --version` prints the same", runBin(["--version"]).stdout === `${pkgVersion}\n` && runBin(["-v"]).stdout === `${pkgVersion}\n`)
const configLines = configReport(fixture).split("\n")
check("the config report names the package version first", configLines[0] === `aiwrangler: ${pkgVersion}`, configLines[0])
check("and states the self-report thresholds", configLines.some((l) => l.startsWith("self-report: block at or below 0.1, review up to 0.2")), configLines.slice(0, 4).join(" | "))

// --- the breaker, cleared from the terminal ---
const loopState = join(fixture, ".aiwrangler", "loop-state.json")
const cycles = (): number => {
  try {
    return (JSON.parse(readFileSync(loopState, "utf8")) as { cycles: unknown[] }).cycles.length
  } catch {
    return -1
  }
}
const resets = (): LoopResetLedgerEntry[] => ledger().filter((e): e is LoopResetLedgerEntry => e.kind === "loop-reset")
const stale = () =>
  writeFileSync(
    loopState,
    JSON.stringify({
      cycles: [
        { ts: "t1", diffHash: "a".repeat(64), action: "fix", failKeys: ["SELFREPORT: brand: 9 lines."], topReasons: ["SELFREPORT agent status claim contradicts or is unsupported by the tool output"] },
        { ts: "t2", diffHash: "a".repeat(64), action: "fix", failKeys: ["SELFREPORT: brand: 9 lines."], topReasons: ["SELFREPORT agent status claim contradicts or is unsupported by the tool output"] },
        { ts: "t3", diffHash: "a".repeat(64), action: "human", failKeys: ["SELFREPORT: brand: 9 lines."], topReasons: ["circuit breaker: 3 consecutive wrangler cycles without progress (same diff: true, same findings: true)"] },
      ],
    }),
  )
// The checks above left retry cycles behind; start from a breaker that is not open.
rmSync(loopState, { force: true })
const noState = runBin(["loop-reset", "--dir", fixture, "--note", "stale breaker"])
check("a reset with no retry cycles is refused and records nothing", noState.code !== 0 && noState.stderr.includes("no retry cycles") && resets().length === 0, noState.stderr)
stale()
const noNote = runBin(["loop-reset", "--dir", fixture])
check("a reset without --note is refused: the ledger must say why", noNote.code !== 0 && noNote.stderr.includes("--note") && cycles() === 3, noNote.stderr)
const blankNote = runBin(["loop-reset", "--dir", fixture, "--note", "   "])
check("a blank note is no note", blankNote.code !== 0 && cycles() === 3)
const nonTty = runBin(["loop-reset", "--dir", fixture, "--note", "stale breaker"])
check("non-tty reset is refused", nonTty.code !== 0 && nonTty.stderr.includes("refusing") && cycles() === 3, nonTty.stderr)
const resetYesFlag = runBin(["loop-reset", "--dir", fixture, "--note", "stale breaker", "--yes"])
check("cli --yes does not authorize a reset", resetYesFlag.code !== 0 && resetYesFlag.stderr.includes("does not authorize") && cycles() === 3, resetYesFlag.stderr)
check("every refusal appended no loop-reset record", resets().length === 0)
const resetDeclined = await runInjected(["loop-reset", "--note", "stale breaker"], true, "no")
check("tty decline resets nothing", resetDeclined.code !== 0 && resetDeclined.stderr.includes("not confirmed") && cycles() === 3 && resets().length === 0, resetDeclined.stderr)
const accepted = await runInjected(["loop-reset", "--note", "the finding named a claim the output shows"], true, "yes")
check("tty yes exits 0 and clears the retry cycles", accepted.code === 0 && cycles() === 0 && accepted.stdout.includes("3 retry cycle(s) cleared"), accepted.stderr + accepted.stdout)
check("the prompt showed the findings the breaker stopped on and asked for yes", accepted.stdout.includes("circuit breaker: 3 consecutive") && accepted.stdout.includes("Type yes to confirm"), accepted.stdout)
const reset = resets().at(-1)
check(
  "the ledger records the reset: kind, host, tty confirmation, note, cycles",
  reset?.kind === "loop-reset" && reset.by === "cli" && reset.confirmation === "tty" && reset.note === "the finding named a claim the output shows" && reset.cycles === 3 && resets().length === 1,
  JSON.stringify(reset),
)
const afterReset = await checkGate(fixture, { task: "cli verify breaker" })
check("the next check starts at cycle 1: no breaker in its report", !afterReset.includes("CIRCUIT BREAKER") && cycles() === 1, afterReset.split("\n").filter((l) => l.startsWith("loop:")).join(" | "))
const agentReset = await tools.wrangler_loop_reset.execute({}, ctx)
check("the agent's tool still clears it, and the ledger says the agent did", stale() === undefined && agentReset.includes("reset") && resets().at(-1)?.by === "opencode" && resets().at(-1)?.confirmation === undefined, JSON.stringify(resets().at(-1)))
const devScript = (() => {
  try {
    execFileSync(process.execPath, [join(root, "node_modules", "tsx", "dist", "cli.mjs"), join(root, "scripts", "loop-reset.ts"), fixture], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    return { code: 0, stderr: "" }
  } catch (err) {
    const e = err as { status?: number; stderr?: string }
    return { code: e.status ?? 1, stderr: e.stderr ?? "" }
  }
})()
check("the old developer script resets nothing and points at the command", devScript.code !== 0 && devScript.stderr.includes("aiwrangler loop-reset --note TEXT") && cycles() === 3, devScript.stderr)

rmSync(fixture, { recursive: true, force: true })
if (failures > 0) {
  console.error(`\nCLI FAILED: ${failures} check(s) failed`)
  process.exit(1)
}
process.stdout.write("\nCLI verification passed\n")
