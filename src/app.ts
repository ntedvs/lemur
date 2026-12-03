import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { startAgent } from "./agent"
import { displayName } from "./tools"
import { createTui } from "./tui"
import { createMarkdown } from "./markdown"
import { complete, suggest } from "./suggest"
import { loadLast, loadState, RELOAD_CODE, saveLast, saveState, type Ev } from "./reload"

const md = createMarkdown()

// A /reload restores its own state; otherwise `-c` continues the latest session in this directory.
const cont = process.argv.slice(2).some((a) => a === "-c" || a === "--continue")
const reloaded = await loadState()
const prev = reloaded ?? (cont ? await loadLast() : undefined)
let sessionId = prev?.sessionId
const agent = startAgent(sessionId)

// Everything rendered so far, as plain data, so /reload can redraw it with the new code.
const log: Ev[] = []

function record(ev: Ev) {
  const last = log.at(-1)
  // Merge consecutive deltas to keep the log (and replay) small.
  if ((ev.k === "text" || ev.k === "thinking") && last?.k === ev.k) last.text += ev.text
  else log.push(ev.k === "text" || ev.k === "thinking" ? { ...ev } : ev)
}

async function reload() {
  tui.stop()
  await saveState({ sessionId, log })
  agent.close()
  process.exit(RELOAD_CODE)
}

// Background colors (256-color palette) for user messages and tool calls.
const USER_BG = 17 // dark blue
const TOOL_BG = 22 // dark green
const NOTICE_BG = "51;41;63" // #33293f dark purple, for "Interrupted" and "Reloaded"

// True when the last thing printed already ends in a blank line (or nothing is above),
// so back-to-back blocks share one separator instead of stacking two.
let gap = true

// A tinted block with a padding row above and below, set off by blank (untinted) lines.
function block(text: string, color: number | string) {
  tui.line(`${gap ? "" : "\n"}${tui.tint(`\n${text}\n`, color)}\n`)
  gap = true
}

const tui = createTui(
  (text, sent) => {
    if (text === "/reload") return void reload()
    emit({ k: "user", text })
    suggestion++ // drop any suggestion still being generated
    tui.setWorking(true)
    agent.send(sent)
  },
  async () => {
    tui.stop()
    await saveLast({ sessionId, log })
    // Full-screen mode took the transcript with it; point at how to get it back.
    if (sessionId) console.log("Session saved. Resume with: lemur -c")
    agent.close()
    process.exit(0)
  },
  () => {
    if (interrupted) return
    interrupted = true
    agent.interrupt().catch(() => {
      interrupted = false
    })
  },
  // Typing paused: suggest the rest of the message (the tui drops it if the input changed since).
  async (typed) => {
    const rest = await complete(turns(), typed)
    if (rest) tui.setCompletion(typed, rest)
  },
)

// Set while an Escape-requested stop is in flight, so its result shows as "interrupted".
let interrupted = false

function summarize(input: Record<string, unknown>) {
  const v = input.command ?? input.path ?? ""
  const s = String(v).split("\n")[0]!
  return s.length > 80 ? s.slice(0, 77) + "..." : s
}

const streamed = new Set<string>()
let heldNewlines = ""

function render(ev: Ev) {
  switch (ev.k) {
    case "user":
      block(ev.text, USER_BG)
      break
    case "msg":
      streamed.add(ev.id)
      break
    case "start":
      if (ev.block === "text") {
        md.reset()
        // Set text off from preceding thinking with one blank line.
        if (!gap) tui.print("\n")
      }
      break
    case "text":
      tui.print(ev.text, md)
      gap = false
      break
    // Thinking blocks end in "\n\n"; hold back trailing newlines so they're only
    // printed if more thinking follows, leaving spacing to whatever comes next.
    // Dim each line separately so partial-line redraws keep their styling.
    case "thinking": {
      let t = heldNewlines + ev.text
      heldNewlines = t.match(/\n*$/)![0]
      t = t.slice(0, t.length - heldNewlines.length)
      if (t) {
        tui.print(
          t
            .split("\n")
            .map((l) => (l ? tui.dim(l) : l))
            .join("\n"),
        )
        gap = false
      }
      break
    }
    case "stop":
      heldNewlines = ""
      tui.endLine()
      break
    case "final":
      for (const c of ev.content) {
        if ("text" in c && !streamed.has(ev.id)) {
          tui.line(c.text)
          gap = false
        }
        if ("tool" in c) block(tui.dim(`${displayName(c.tool)} ${summarize(c.input)}`), TOOL_BG)
      }
      break
    case "reloaded":
      block("Reloaded", NOTICE_BG)
      break
    case "error":
      if (ev.subtype === "interrupted") {
        block("Interrupted", NOTICE_BG)
        break
      }
      tui.line(`error: ${ev.subtype}`)
      gap = false
      break
  }
}

function emit(ev: Ev) {
  render(ev)
  record(ev)
}

// Turn an SDK message into the render events we care about.
function events(msg: SDKMessage): Ev[] {
  if (msg.type === "stream_event") {
    const e = msg.event
    if (e.type === "message_start") return [{ k: "msg", id: e.message.id }]
    if (e.type === "content_block_start") return [{ k: "start", block: e.content_block.type }]
    if (e.type === "content_block_delta" && e.delta.type === "text_delta")
      return [{ k: "text", text: e.delta.text }]
    if (e.type === "content_block_delta" && e.delta.type === "thinking_delta")
      return [{ k: "thinking", text: e.delta.thinking }]
    if (e.type === "content_block_stop") return [{ k: "stop" }]
  } else if (msg.type === "assistant") {
    type Part = Extract<Ev, { k: "final" }>["content"][number]
    const content = msg.message.content.flatMap((c): Part[] =>
      c.type === "text"
        ? [{ text: c.text }]
        : c.type === "tool_use"
          ? [{ tool: c.name, input: c.input as Record<string, unknown> }]
          : [],
    )
    return [{ k: "final", id: msg.message.id, content }]
  } else if (msg.type === "result" && msg.subtype !== "success")
    return [{ k: "error", subtype: msg.subtype }]
  return []
}

for (const ev of prev?.log ?? []) emit(ev)
// Mark the restart; it's logged, so earlier reloads stay visible after later ones.
if (reloaded) emit({ k: "reloaded" })

// Status line under the input box: model • effort • context % • five-hour usage %.
const stat: { model?: string; effort?: string | null; context?: number; usage?: number } = {
  effort: process.env.LEMUR_EFFORT || "medium",
}

// "claude-opus-5-5[1m]" / "claude-opus-5-5-20261101" -> "Opus 5.5"
function modelName(id: string) {
  const parts = id
    .replace(/\[.*\]$/, "")
    .replace(/^claude-/, "")
    .split("-")
    .filter((p) => !/^\d{8}$/.test(p))
  const name = parts
    .filter((p) => !/^\d+$/.test(p))
    .map((p) => p[0]!.toUpperCase() + p.slice(1))
    .join(" ")
  const version = parts.filter((p) => /^\d+$/.test(p)).join(".")
  return [name, version].filter(Boolean).join(" ")
}

function showStatus() {
  const parts = [
    stat.model && modelName(stat.model),
    stat.effort ? stat.effort[0]!.toUpperCase() + stat.effort.slice(1) : "Default effort",
    stat.context !== undefined && `Context ${Math.round(stat.context)}%`,
    stat.usage !== undefined && `Usage ${Math.round(stat.usage)}%`,
  ].filter(Boolean)
  tui.setStatus(parts.join(" • "))
}

// Ask the agent for fresh context and usage numbers; either may be unavailable.
async function refreshStatus() {
  const [ctx, usage] = await Promise.allSettled([agent.context(), agent.fiveHourUsage()])
  if (ctx.status === "fulfilled") {
    stat.context = ctx.value.percentage
    stat.model ??= ctx.value.model
  }
  if (usage.status === "fulfilled") stat.usage = usage.value
  showStatus()
}

showStatus()
void refreshStatus()

// The conversation's messages only (no tool calls or thinking), from the render log.
function turns() {
  const out: { role: "user" | "assistant"; text: string }[] = []
  for (const ev of log) {
    if (ev.k === "user") out.push({ role: "user", text: ev.text })
    else if (ev.k === "text") {
      const last = out.at(-1)
      if (last?.role === "assistant") last.text += ev.text
      else out.push({ role: "assistant", text: ev.text })
    } else if (ev.k === "start" && ev.block === "text" && out.at(-1)?.role === "assistant")
      out.at(-1)!.text += "\n\n"
  }
  return out
}

// Counts sent messages, so a suggestion that finishes after the next message is sent is dropped.
let suggestion = 0
async function suggestNext() {
  const id = ++suggestion
  const conversation = turns()
  if (!conversation.length) return
  const text = await suggest(conversation)
  if (text && id === suggestion) tui.setSuggestion(text)
}

// A resumed session (`lemur -c` or /reload) gets a suggestion right away, as if its last turn just ended.
if (prev?.log.length) void suggestNext()

for await (const msg of agent.messages) {
  if ("session_id" in msg && msg.session_id) sessionId = msg.session_id
  if (msg.type === "system" && msg.subtype === "init") {
    stat.model = msg.model
    if (msg.effort !== undefined) stat.effort = msg.effort
    showStatus()
  }
  for (const ev of events(msg))
    emit(ev.k === "error" && interrupted ? { k: "error", subtype: "interrupted" } : ev)
  // Checkpoint after each turn so `-c` works even if lemur is killed.
  if (msg.type === "result") {
    tui.setWorking(false)
    void suggestNext()
    interrupted = false
    void refreshStatus()
  }
  if (msg.type === "result") await saveLast({ sessionId, log })
}
