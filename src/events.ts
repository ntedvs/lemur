import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { displayName } from "./agent/tools"
import { writeRows, type Row } from "./diff"

// Render events: what the transcript shows, as plain data. The session log is a list of them,
// replayed after /reload (so old output picks up new styling) and by `lemur -c`.
export type Ev =
  | { k: "user"; text: string }
  | { k: "answer"; text: string }
  | { k: "msg"; id: string }
  | { k: "start"; block: string }
  | { k: "text"; text: string }
  | { k: "thinking"; text: string }
  | { k: "stop" }
  | { k: "final"; id: string; content: Part[] }
  | { k: "error"; subtype: string }
  | { k: "reloaded" }
  | { k: "notice"; text: string }
  // The conversation was replaced with a summary; its size in tokens before and after, if known.
  | { k: "compacted"; before?: number; after?: number }
  | { k: "compact_failed"; message?: string }

// A finished assistant message's content: its text, and the tools it called. A write call keeps
// its diff, located in the file while it can still be found there.
type Part = { text: string } | { tool: string; input: Record<string, unknown>; rows?: Row[] }

// The events in an SDK message.
export function toEvents(msg: SDKMessage): Ev[] {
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
    const content = msg.message.content.flatMap((c): Part[] =>
      c.type === "text"
        ? [{ text: c.text }]
        : c.type === "tool_use"
          ? [
              {
                tool: c.name,
                input: c.input as Record<string, unknown>,
                ...(displayName(c.name) === "write"
                  ? { rows: writeRows(c.input as Record<string, unknown>) }
                  : {}),
              },
            ]
          : [],
    )
    return [{ k: "final", id: msg.message.id, content }]
  } else if (msg.type === "system" && msg.subtype === "compact_boundary") {
    const { pre_tokens, post_tokens } = msg.compact_metadata
    return [{ k: "compacted", before: pre_tokens, after: post_tokens }]
  } else if (msg.type === "system" && msg.subtype === "status" && msg.compact_result === "failed") {
    // An automatic compaction that found too little to summarize; the turn goes on without it.
    if (msg.compact_error === "too_few_groups") return []
    return [{ k: "compact_failed", message: msg.compact_error }]
  } else if (msg.type === "result" && msg.subtype !== "success")
    return [{ k: "error", subtype: msg.subtype }]
  return []
}

// Add an event to a log, merging consecutive deltas to keep the log (and replay) small.
export function append(log: Ev[], ev: Ev) {
  const last = log.at(-1)
  if ((ev.k === "text" || ev.k === "thinking") && last?.k === ev.k) last.text += ev.text
  else log.push({ ...ev })
}

// The text of the agent's last text block, if any.
export function lastReply(log: Ev[]) {
  const i = log.findLastIndex((ev) => ev.k === "start" && ev.block === "text")
  if (i < 0) return undefined
  let text = ""
  for (const ev of log.slice(i + 1)) {
    if (ev.k === "text") text += ev.text
    else if (ev.k === "stop") break
  }
  return text.trim() || undefined
}

export type Turn = { role: "user" | "assistant"; text: string }

// The conversation's messages only (no tool calls or thinking).
export function turns(log: Ev[]): Turn[] {
  const out: Turn[] = []
  for (const ev of log) {
    const last = out.at(-1)
    if (ev.k === "user") out.push({ role: "user", text: ev.text })
    else if (ev.k === "text") {
      if (last?.role === "assistant") last.text += ev.text
      else out.push({ role: "assistant", text: ev.text })
    } else if (ev.k === "start" && ev.block === "text" && last?.role === "assistant")
      last.text += "\n\n"
  }
  return out
}
