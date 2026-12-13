import { startAgent, withCarry } from "./agent/agent"
import { append, type Ev } from "./events"
import { listSessions, saveSession } from "./session"

const args = process.argv.slice(2)
const next = args[args.indexOf("-x") + 1]
const prompt = (
  next && !next.startsWith("-") ? next : process.stdin.isTTY ? "" : await Bun.stdin.text()
).trim()
if (!prompt) {
  process.stderr.write('lemur: -x needs a prompt, e.g. lemur -x "fix the tests"\n')
  process.exit(2)
}

const prev = args.some((a) => a === "-c" || a === "--continue")
  ? (await listSessions())[0]
  : undefined
const id = prev?.id ?? crypto.randomUUID()
let sessionId = prev?.sessionId
const log: Ev[] = [...(prev?.log ?? []), { k: "user", text: prompt }]

const provider = prev?.provider ?? (args.includes("--openai") ? "openai" : "claude")
const agent = startAgent(provider, prev?.model, sessionId)
agent.send(prev?.carry ? withCarry(prev.carry, prompt) : prompt)

let code = 1
for await (const msg of agent.messages) {
  if (msg.t === "session") sessionId = msg.id
  else if (msg.t === "ev") append(log, msg.ev)
  else if (msg.t === "result") {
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
