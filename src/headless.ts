import { startAgent } from "./agent/agent"
import { append, toEvents, type Ev } from "./events"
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

const agent = startAgent(sessionId)
agent.send(prompt)

let code = 1
for await (const msg of agent.messages) {
  if ("session_id" in msg && msg.session_id) sessionId = msg.session_id
  for (const ev of toEvents(msg)) append(log, ev)
  if (msg.type === "result") {
    if (msg.subtype === "success") {
      process.stdout.write(`${msg.result.trim()}\n`)
      code = 0
    } else process.stderr.write(`lemur: agent run failed (${msg.subtype})\n`)
    break
  }
}

await saveSession({ id, sessionId, log })
agent.close()
process.exit(code)
