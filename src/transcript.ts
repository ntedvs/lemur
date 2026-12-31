import { resolve } from "node:path"
import { displayName } from "./agent/tools"
import { renderDiff, writeRows } from "./diff"
import type { Ev } from "./events"
import type { Tui } from "./tui"
import { dim, tint } from "./tui/ansi"
import { imageRows } from "./tui/image"
import { createMarkdown } from "./tui/markdown"

// Background colors for user messages, tool calls, and notices ("Interrupted", "Reloaded").
const USER_BG = 17 // 256-color palette: dark blue
const TOOL_BG = 22 // dark green
const NOTICE_BG = "48;43;55" // #302b37 muted dark purple

// A tool call's input in one short line: its command or path. A question is shown in full.
function summarize(input: Record<string, unknown>) {
  if (typeof input.question === "string") return input.question
  const s = String(input.command ?? input.path ?? input.query ?? "").split("\n")[0]!
  return s.length > 80 ? s.slice(0, 77) + "..." : s
}

const tokens = (n: number) => (n < 1000 ? `${n}` : `${Math.round(n / 1000)}k`)

// Draws events as the conversation's output.
// `quiet` hides thinking and tool calls, leaving only the conversation's messages.
export function createTranscript(tui: Tui, quiet = false) {
  const md = createMarkdown()
  // Ids of messages whose text was streamed, so their final copy isn't printed again.
  const streamed = new Set<string>()
  // True when the output ends in a blank line (or is empty), so back-to-back blocks share one
  // separator instead of stacking two.
  let gap = true
  // Trailing newlines of the thinking so far, held back until more thinking follows.
  let heldNewlines = ""

  // A tinted block with a padding row above and below, set off by blank (untinted) lines.
  // `body` (already tinted) goes between the text and the bottom padding row.
  function block(text: string, color: number | string, body = "") {
    const inner = body
      ? `${tint(`\n${text}`, color)}\n${body}\n${tint("", color)}`
      : tint(`\n${text}\n`, color)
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
        if (quiet) return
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
          if ("tool" in c && !quiet)
            block(
              dim(`${displayName(c.tool)} ${summarize(c.input)}`),
              TOOL_BG,
              displayName(c.tool) === "write"
                ? renderDiff(c.rows ?? writeRows(c.input), TOOL_BG)
                : "",
            )
          if ("tool" in c && displayName(c.tool) === "show" && typeof c.input.path === "string") {
            const rows = imageRows(resolve(c.input.path), (process.stdout.columns || 80) - 1)
            if (rows) line(rows.join("\n"))
          }
        }
        return
      case "reloaded":
        return block("Reloaded", NOTICE_BG)
      case "notice":
        return block(ev.text, NOTICE_BG)
      case "compacted": {
        const sizes =
          ev.before !== undefined && ev.after !== undefined
            ? ` ${tokens(ev.before)} to ${tokens(ev.after)} tokens`
            : ""
        return block(`Compacted${sizes}`, NOTICE_BG)
      }
      case "compact_failed":
        return block(`Couldn't compact${ev.message ? `: ${ev.message}` : ""}`, NOTICE_BG)
      case "error":
        if (ev.subtype === "interrupted") return block("Interrupted", NOTICE_BG)
        return line(`error: ${ev.subtype}`)
    }
  }
}
