import { startAgent, withCarry } from "./agent/agent"
import { onTaskEvent, reportMessage, runningTasks } from "./agent/delegate"
import { append, type Ev } from "./events"
import { listSessions, loadSession, resumeId, saveSession } from "./session"

const args = process.argv.slice(2)
const next = args[args.indexOf("-x") + 1]
const prompt = (
  next && !next.startsWith("-") ? next : process.stdin.isTTY ? "" : await Bun.stdin.text()
).trim()
if (!prompt) {
  process.stderr.write('lemur: -x needs a prompt, e.g. lemur -x "fix the tests"\n')
  process.exit(2)
}

const wanted = resumeId(args)
const prev = wanted
  ? await loadSession(wanted)
  : args.some((a) => a === "-c" || a === "--continue")
    ? (await listSessions())[0]
    : undefined
const id = prev?.id ?? crypto.randomUUID()
let sessionId = prev?.sessionId
const log: Ev[] = [...(prev?.log ?? []), { k: "user", text: prompt }]

const provider = prev?.provider ?? (args.includes("--openai") ? "openai" : "claude")
const agent = startAgent(
  provider,
  prev?.model,
  sessionId,
  args.includes("-d") || args.includes("--delegate"),
  prev?.effort,
)

// Delegated tasks' reports, sent to the agent one turn at a time until none are left.
const reports: string[] = []
let wake: (() => void) | undefined
onTaskEvent((e) => {
  if (e.stopped) return
  reports.push(reportMessage(e))
  wake?.()
})

agent.send(prev?.carry ? withCarry(prev.carry, prompt) : prompt)

let code = 1
for await (const msg of agent.messages) {
  if (msg.t === "session") sessionId = msg.id
  else if (msg.t === "ev") append(log, msg.ev)
  else if (msg.t === "result") {
    if (msg.ok && (reports.length || runningTasks())) {
      while (!reports.length) await new Promise<void>((r) => (wake = r))
      agent.send(reports.shift()!)
      continue
    }
    if (msg.ok) {
      process.stdout.write(`${msg.text?.trim() ?? ""}\n`)
      code = 0
    } else process.stderr.write(`lemur: agent run failed (${msg.subtype})\n`)
    break
  }
}

await saveSession({ id, provider, model: prev?.model, sessionId, log })
agent.close()
process.exit(code)
