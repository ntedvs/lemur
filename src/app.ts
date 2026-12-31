import {
  defaultEffort,
  efforts,
  resolveModel,
  startAgent,
  withCarry,
  type Agent,
  type AgentOut,
  type Effort,
  type Provider,
} from "./agent/agent"
import { onTaskEvent, reportMessage, stopAllTasks } from "./agent/delegate"
import { formatTurns, suggest } from "./agent/suggest"
import { setAsker } from "./agent/tools"
import { append, lastReply, turns, type Ev } from "./events"
import { pickSession } from "./resume"
import {
  listSessions,
  loadReload,
  loadSession,
  RELOAD_CODE,
  resumeId,
  saveReload,
  saveSession,
} from "./session"
import { formatStatus, modelName, type Status } from "./status"
import { createTranscript } from "./transcript"
import { createTui } from "./tui"
import { programStatus } from "./tui/program-status"
import { copy } from "./tui/selection"

// Keep the supervisor's variables from commands lemur runs, so a nested lemur starts its own.
delete process.env.LEMUR_WORKER
delete process.env.LEMUR_STATE_FILE

const args = process.argv.slice(2)
const has = (...flags: string[]) => args.some((a) => flags.includes(a))
const delegate = has("-d", "--delegate")

// Everything shown so far, so /reload and `-c` can redraw it.
const log: Ev[] = []
// Set while an Escape-requested stop is in flight, so its result shows as "interrupted".
let interrupted = false
// Counts suggestion requests, so one that finishes after the next message is sent is dropped.
let suggestion = 0
let working = false
// Set while a `/compact` runs.
let compacting = false
// Delegated tasks' reports waiting for the main session's current turn to end.
const reports: string[] = []

const setWorking = (on: boolean) => {
  working = on
  tui.setWorking(on)
}

// Handle a submitted message; true if it went to the agent rather than being a command.
function submit(text: string, sent: string) {
  if (text === "/reload") return (void reload(), false)
  if (text === "/copy") return (copyReply(), false)
  if (text === "/model" || text.startsWith("/model "))
    return (void switchModel(text.slice(6)), false)
  if (text === "/version" || text.startsWith("/version "))
    return (void switchVersion(text.slice(8)), false)
  if (text === "/effort" || text.startsWith("/effort "))
    return (void switchEffort(text.slice(7)), false)
  if (text === "/compact" || text.startsWith("/compact ")) return compact(text.slice(8).trim())
  emit({ k: "user", text })
  suggestion++
  setWorking(true)
  programStatus("working", text)
  agent.send(carry ? withCarry(carry, sent) : sent)
  carry = undefined
  return true
}

const tui = createTui({
  onSubmit: submit,
  async onExit() {
    tui.stop()
    programStatus("clear")
    stopAllTasks()
    await saveSession(session())
    // Full-screen mode took the transcript with it; point at how to get it back.
    if (sessionId && log.some((ev) => ev.k === "user"))
      console.log(`Session saved. Resume with: lemur -r ${id.slice(0, 8)}`)
    agent.close()
    process.exit(0)
  },
  onInterrupt() {
    if (interrupted) return
    interrupted = true
    agent.interrupt().catch(() => (interrupted = false))
  },
})
const render = createTranscript(tui, has("-q", "--quiet"))

// A /reload restores its own state; otherwise `-c` continues the latest session in this
// directory, and `-r` opens the one with the given id or picks one.
const reloaded = await loadReload()
const wanted = resumeId(args)
const prev =
  reloaded ??
  (wanted
    ? await loadSession(wanted)
    : has("-c", "--continue")
      ? (await listSessions())[0]
      : has("-r", "--resume")
        ? await pickSession(tui)
        : undefined)
const id = prev?.id ?? crypto.randomUUID()
let sessionId = prev?.sessionId
let provider: Provider = prev?.provider ?? (has("--openai") ? "openai" : "claude")
let model = prev?.model
let effort: Effort = prev?.effort ?? defaultEffort
let carry = prev?.carry
let agent = startAgent(provider, model, sessionId, delegate, effort)
const session = () => ({ id, provider, model, effort, sessionId, carry, log })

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

// `/compact [focus]`: replace the conversation with a summary now, rather than when the context
// window fills up. True if it started. Messages sent meanwhile wait for it to finish.
function compact(focus: string) {
  const refuse = (text: string) => (render({ k: "notice", text }), false)
  if (working) return refuse("Wait for the current turn to end before compacting.")
  if (carry || !log.some((ev) => ev.k === "user")) return refuse("Nothing to compact yet")
  if (focus && provider === "openai")
    return refuse("OpenAI doesn't take a focus. Use /compact on its own.")
  suggestion++
  working = compacting = true
  tui.setWorking(true, "Compacting", true)
  programStatus("working", "Compacting")
  agent.compact(focus || undefined)
  return true
}

// Wake the main session with a finished task's report.
function sendReport(report: string) {
  setWorking(true)
  programStatus("working", "Task report")
  agent.send(report)
}

onTaskEvent((e) => {
  if (e.stopped) return
  if (working) reports.push(reportMessage(e))
  else sendReport(reportMessage(e))
})

async function reload() {
  stopAllTasks()
  tui.stop()
  await saveReload(session())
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
  const [ctx, usage] = await Promise.allSettled([agent.context(), agent.usage()])
  if (ctx.status === "fulfilled" && ctx.value) {
    status.context = ctx.value.percentage
    status.model = ctx.value.model
  }
  if (usage.status === "fulfilled") status.usage = usage.value
  showStatus()
}

// `/model <name>`: switch models. Within a provider the session carries on; another provider
// starts a new agent session, and the next message hands it the conversation so far.
async function switchModel(name: string) {
  name = name.trim()
  const notice = (text: string) => render({ k: "notice", text })
  if (!name) {
    const current = status.model ? modelName(status.model) : "default"
    return notice(`Model: ${current}. Switch with /model opus, sol, or astra.`)
  }
  const choice = resolveModel(name)
  if (!choice) return notice(`Unknown model: ${name}`)
  if (choice.provider === provider) {
    try {
      await agent.setModel(choice.model)
    } catch (e) {
      return notice(`Couldn't switch model: ${(e as Error).message}`)
    }
  } else {
    if (working) return notice("Stop the current turn before switching provider.")
    const conversation = turns(log)
    carry = conversation.length ? formatTurns(conversation) : undefined
    agent.close()
    provider = choice.provider
    sessionId = undefined
    if (provider === "openai" && effort === "max") effort = "xhigh"
    status.effort = effort
    status.context = undefined
    agent = startAgent(provider, choice.model, undefined, delegate, effort)
    void consume(agent)
  }
  model = choice.model
  status.model = choice.model
  emit({ k: "notice", text: `Switched to ${modelName(choice.model)}` })
  void refreshStatus()
}

// `/version <number>`: switch to another version of the current model, e.g. Opus 5.6 to 5.5.
// Also takes a model with a version, like `/model`.
async function switchVersion(version: string) {
  version = version.trim()
  const id = status.model ?? model ?? (provider === "claude" ? "opus" : undefined)
  if (!version || !id) {
    const current = id ? modelName(id) : "default"
    return render({
      k: "notice",
      text: `Model: ${current}. Switch with /version 5.5 or /version opus 5.5.`,
    })
  }
  const family = modelName(id).replace(/ [\d.]+$/, "")
  await switchModel(/^[\d.]+$/.test(version) ? `${family} ${version}` : version)
}

// `/effort <level>`: change the reasoning effort from the next turn on.
async function switchEffort(level: string) {
  level = level.trim().toLowerCase()
  const notice = (text: string) => render({ k: "notice", text })
  const allowed = efforts.filter((e) => provider === "claude" || e !== "max")
  if (!level) return notice(`Effort: ${effort}. Switch with /effort ${allowed.join(", ")}.`)
  if (!allowed.includes(level as Effort))
    return notice(`Unknown effort: ${level}. Use ${allowed.join(", ")}.`)
  try {
    await agent.setEffort(level as Effort)
  } catch (e) {
    return notice(`Couldn't change effort: ${(e as Error).message}`)
  }
  effort = level as Effort
  status.effort = effort
  showStatus()
  emit({ k: "notice", text: `Effort set to ${effort}` })
}

for (const ev of prev?.log ?? []) emit(ev)
// Mark the restart; it's logged, so earlier reloads stay visible after later ones.
if (reloaded) emit({ k: "reloaded" })
showStatus()
void refreshStatus()
// A resumed session gets a suggestion right away, as if its last turn just ended.
if (prev?.log.length) void suggestNext()

void consume(agent)

async function consume(a: Agent) {
  try {
    for await (const msg of a.messages) {
      if (a !== agent) return
      await handle(msg)
    }
  } catch (e) {
    if (a === agent) render({ k: "notice", text: `Agent stopped: ${(e as Error).message}` })
  }
}

async function handle(msg: AgentOut) {
  if (msg.t === "session") sessionId = msg.id
  else if (msg.t === "init") {
    status.model = msg.model
    if (msg.effort !== undefined) status.effort = msg.effort
    showStatus()
  } else if (msg.t === "compacting") {
    if (working && !compacting) tui.setWorking(true, msg.on ? "Compacting" : "Working")
  } else if (msg.t === "ev") {
    // The interrupted turn around an automatic compaction reports it too.
    if (msg.ev.k === "compact_failed" && interrupted && !compacting) return
    const failed = msg.ev.k === "error" || msg.ev.k === "compact_failed"
    emit(failed && interrupted ? { k: "error", subtype: "interrupted" } : msg.ev)
    if (msg.ev.k === "compacted") void refreshStatus()
  } else {
    // A stopped or failed turn hands the queue back to the input instead of sending it.
    if (interrupted || !msg.ok) tui.unqueue()
    const interruptedTurn = interrupted
    interrupted = false
    working = false
    compacting = false
    let sent = false
    if (reports.length && !interruptedTurn) {
      sendReport(reports.shift()!)
      sent = true
    }
    for (let next = tui.dequeue(); next && !sent; next = tui.dequeue())
      sent = submit(next.text, next.sent)
    if (!sent) {
      tui.setWorking(false)
      if (interruptedTurn) programStatus("idle")
      else if (!msg.ok) programStatus("error", "Agent run failed")
      else programStatus("done", lastReply(log) ?? "Finished")
      void suggestNext()
    }
    void refreshStatus()
    // Checkpoint after each turn so `-c` works even if lemur is killed.
    await saveSession(session())
  }
}
