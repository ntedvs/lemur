import { effort, startAgent } from "./agent/agent"
import { suggest } from "./agent/suggest"
import { setAsker } from "./agent/tools"
import { append, lastReply, toEvents, turns, type Ev } from "./events"
import { pickSession } from "./resume"
import { listSessions, loadReload, RELOAD_CODE, saveReload, saveSession } from "./session"
import { formatStatus, type Status } from "./status"
import { createTranscript } from "./transcript"
import { createTui } from "./tui"
import { programStatus } from "./tui/program-status"
import { copy } from "./tui/selection"

// Keep the supervisor's variables from commands lemur runs, so a nested lemur starts its own.
delete process.env.LEMUR_WORKER
delete process.env.LEMUR_STATE_FILE

const args = process.argv.slice(2)
const has = (...flags: string[]) => args.some((a) => flags.includes(a))

// Everything shown so far, so /reload and `-c` can redraw it.
const log: Ev[] = []
// Set while an Escape-requested stop is in flight, so its result shows as "interrupted".
let interrupted = false
// Counts suggestion requests, so one that finishes after the next message is sent is dropped.
let suggestion = 0

function submit(text: string, sent: string) {
  if (text === "/reload") return void reload()
  if (text === "/copy") return copyReply()
  emit({ k: "user", text })
  suggestion++
  tui.setWorking(true)
  programStatus("working", text)
  agent.send(sent)
}

const tui = createTui({
  onSubmit: submit,
  async onExit() {
    tui.stop()
    programStatus("clear")
    await saveSession({ id, sessionId, log })
    // Full-screen mode took the transcript with it; point at how to get it back.
    if (sessionId) console.log("Session saved. Resume with: lemur -c")
    agent.close()
    process.exit(0)
  },
  onInterrupt() {
    if (interrupted) return
    interrupted = true
    agent.interrupt().catch(() => (interrupted = false))
  },
})
const render = createTranscript(tui)

// A /reload restores its own state; otherwise `-c` continues the latest session in this
// directory, and `-r` picks one.
const reloaded = await loadReload()
const prev =
  reloaded ??
  (has("-c", "--continue")
    ? (await listSessions())[0]
    : has("-r", "--resume")
      ? await pickSession(tui)
      : undefined)
const id = prev?.id ?? crypto.randomUUID()
let sessionId = prev?.sessionId
const agent = startAgent(sessionId)

function emit(ev: Ev) {
  render(ev)
  append(log, ev)
}

setAsker(async (q, signal) => {
  programStatus("blocked", q.question, "question")
  const a = await tui.ask(q, signal)
  if (!a) return
  const text = "choice" in a ? a.choice : a.text
  emit({ k: "answer", text })
  programStatus("working", text)
  return a
})

function copyReply() {
  const text = lastReply(log)
  if (text) copy(text)
  render({ k: "notice", text: text ? "Copied" : "Nothing to copy" })
}

async function reload() {
  tui.stop()
  await saveReload({ id, sessionId, log })
  agent.close()
  process.exit(RELOAD_CODE)
}

async function suggestNext() {
  const id = ++suggestion
  const conversation = turns(log)
  if (!conversation.length) return
  const text = await suggest(conversation)
  if (text && id === suggestion) tui.setSuggestion(text)
}

const status: Status = { effort }
const showStatus = () => tui.setStatus(formatStatus(status))

// Fetch fresh context and usage numbers; either may be unavailable.
async function refreshStatus() {
  const [ctx, usage] = await Promise.allSettled([agent.context(), agent.fiveHourUsage()])
  if (ctx.status === "fulfilled") {
    status.context = ctx.value.percentage
    status.model ??= ctx.value.model
  }
  if (usage.status === "fulfilled") status.usage = usage.value
  showStatus()
}

for (const ev of prev?.log ?? []) emit(ev)
// Mark the restart; it's logged, so earlier reloads stay visible after later ones.
if (reloaded) emit({ k: "reloaded" })
showStatus()
void refreshStatus()
// A resumed session gets a suggestion right away, as if its last turn just ended.
if (prev?.log.length) void suggestNext()

for await (const msg of agent.messages) {
  if ("session_id" in msg && msg.session_id) sessionId = msg.session_id
  if (msg.type === "system" && msg.subtype === "init") {
    status.model = msg.model
    if (msg.effort !== undefined) status.effort = msg.effort
    showStatus()
  }
  for (const ev of toEvents(msg))
    emit(ev.k === "error" && interrupted ? { k: "error", subtype: "interrupted" } : ev)
  if (msg.type === "result") {
    // A stopped or failed turn hands the queue back to the input instead of sending it.
    if (interrupted || msg.subtype !== "success") tui.unqueue()
    const next = tui.dequeue()
    const interruptedTurn = interrupted
    interrupted = false
    if (next) submit(next.text, next.sent)
    else {
      tui.setWorking(false)
      if (interruptedTurn) programStatus("idle")
      else if (msg.subtype !== "success") programStatus("error", "Agent run failed")
      else programStatus("done", lastReply(log) ?? "Finished")
      void suggestNext()
    }
    void refreshStatus()
    // Checkpoint after each turn so `-c` works even if lemur is killed.
    await saveSession({ id, sessionId, log })
  }
}
