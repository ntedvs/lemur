import { displayName } from "./agent/tools"
import type { Ev } from "./events"
import type { Tui } from "./tui"
import { dim, tint } from "./tui/ansi"
import { createMarkdown } from "./tui/markdown"

// Background colors for user messages, tool calls, and notices ("Interrupted", "Reloaded").
const USER_BG = 17 // 256-color palette: dark blue
const TOOL_BG = 22 // dark green
const NOTICE_BG = "48;43;55" // #302b37 muted dark purple
const REMOVED_BG = "70;28;32"
const ADDED_BG = "28;62;36"
const MAX_DIFF_LINES = 40

type Edit = { old_text?: unknown; new_text?: unknown }

// A write call's changes as tinted rows: removed lines, then added lines, per edit.
function diff(input: Record<string, unknown>) {
  const edits: Edit[] = [
    ...(input.old_text !== undefined ? [input as Edit] : []),
    ...(Array.isArray(input.edits) ? (input.edits as Edit[]) : []),
  ]
  if (!edits.length && typeof input.content === "string")
    edits.push({ old_text: "", new_text: input.content })
  const rows: [string, string][] = []
  for (const e of edits) {
    const a = String(e.old_text ?? "").split("\n")
    const b = String(e.new_text ?? "").split("\n")
    if (a.length === 1 && a[0] === "") a.pop()
    let start = 0
    while (start < a.length && start < b.length && a[start] === b[start]) start++
    let end = 0
    while (
      end < a.length - start &&
      end < b.length - start &&
      a[a.length - 1 - end] === b[b.length - 1 - end]
    )
      end++
    for (const l of a.slice(start, a.length - end)) rows.push([`- ${l}`, REMOVED_BG])
    for (const l of b.slice(start, b.length - end)) rows.push([`+ ${l}`, ADDED_BG])
  }
  const shown = rows.slice(0, MAX_DIFF_LINES).map(([l, bg]) => tint(l.replaceAll("\t", "  "), bg))
  if (rows.length > MAX_DIFF_LINES)
    shown.push(tint(dim(`  ${rows.length - MAX_DIFF_LINES} more lines`), TOOL_BG))
  return shown.join("\n")
}

// A tool call's input in one short line: its command or path. A question is shown in full.
function summarize(input: Record<string, unknown>) {
  if (typeof input.question === "string") return input.question
  const s = String(input.command ?? input.path ?? "").split("\n")[0]!
  return s.length > 80 ? s.slice(0, 77) + "..." : s
}

// Draws events as the conversation's output.
export function createTranscript(tui: Tui) {
  const md = createMarkdown()
  // Ids of messages whose text was streamed, so their final copy isn't printed again.
  const streamed = new Set<string>()
  // True when the output ends in a blank line (or is empty), so back-to-back blocks share one
  // separator instead of stacking two.
  let gap = true
  // Trailing newlines of the thinking so far, held back until more thinking follows.
  let heldNewlines = ""

  // A tinted block with a padding row above and below, set off by blank (untinted) lines.
  // `body` (already tinted) replaces the bottom padding row.
  function block(text: string, color: number | string, body = "") {
    const inner = body ? `${tint(`\n${text}`, color)}\n${body}` : tint(`\n${text}\n`, color)
    tui.line(`${gap ? "" : "\n"}${inner}\n`)
    gap = true
  }

  function line(text: string) {
    tui.line(text)
    gap = false
  }

  return function render(ev: Ev) {
    switch (ev.k) {
      case "user":
      case "answer":
        return block(ev.text, USER_BG)
      case "msg":
        streamed.add(ev.id)
        return
      case "start":
        if (ev.block === "text") {
          md.reset()
          // Set text off from preceding thinking with one blank line.
          if (!gap) tui.print("\n")
        }
        return
      case "text":
        tui.print(ev.text, md)
        gap = false
        return
      // Thinking blocks end in "\n\n"; hold back trailing newlines so they're only printed if
      // more thinking follows, leaving spacing to whatever comes next. Dim each line separately
      // so partial-line redraws keep their styling.
      case "thinking": {
        const t = heldNewlines + ev.text
        heldNewlines = t.match(/\n*$/)![0]
        const shown = t.slice(0, t.length - heldNewlines.length)
        if (shown) {
          tui.print(
            shown
              .split("\n")
              .map((l) => (l ? dim(l) : l))
              .join("\n"),
          )
          gap = false
        }
        return
      }
      case "stop":
        heldNewlines = ""
        return tui.endLine()
      case "final":
        for (const c of ev.content) {
          if ("text" in c && !streamed.has(ev.id)) line(c.text)
          if ("tool" in c)
            block(
              dim(`${displayName(c.tool)} ${summarize(c.input)}`),
              TOOL_BG,
              displayName(c.tool) === "write" ? diff(c.input) : "",
            )
        }
        return
      case "reloaded":
        return block("Reloaded", NOTICE_BG)
      case "notice":
        return block(ev.text, NOTICE_BG)
      case "error":
        if (ev.subtype === "interrupted") return block("Interrupted", NOTICE_BG)
        return line(`error: ${ev.subtype}`)
    }
  }
}
