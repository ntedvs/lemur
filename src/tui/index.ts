import { pastedImages, replaceTags, TAG } from "../images"
import { dim, ESC, fg } from "./ansi"
import { createEditor } from "./editor"
import { createInput, type Mouse } from "./input"
import type { Markdown } from "./markdown"
import { copy, createSelection } from "./selection"
import { locate, screenRows, wrapRows } from "./wrap"

const out = process.stdout
const width = () => out.columns || 80

// Typing paused this long asks for a completion of the message.
const PAUSE_MS = 500

const SPINNER = [..."▘▝▗▖"]
const SPINNER_MS = 200

type Callbacks = {
  // `text` is what was typed (shown in the conversation); `sent` has image tags expanded to their paths.
  onSubmit: (text: string, sent: string) => void
  onExit: () => void
  // Escape in normal mode while working.
  onInterrupt: () => void
  // Typing paused with the cursor at the end of `input`; answer with setCompletion.
  onPause: (input: string) => void
}

// Full-screen terminal UI: the conversation's output, with the input box pinned below it.
export function createTui({ onSubmit, onExit, onInterrupt, onPause }: Callbacks) {
  const editor = createEditor()
  const selection = createSelection()

  // Output: finished lines (styled, not wrapped), each with its screen rows cached for `rowsWidth`.
  const history: { text: string; rows?: string[] }[] = []
  let rowsWidth = width()
  // The in-progress line, kept raw and rendered with its formatter on each draw.
  let partial = ""
  let fmt: Markdown | undefined
  // Whether the last finished line was blank, to never print two blank lines in a row.
  // Starts true so nothing begins with a blank line.
  let lastBlank = true

  // Scrolling: the first output row on screen while scrolled up; null follows the newest output.
  let top: number | null = null
  // The `top` that shows the newest output, as of the last frame.
  let maxTop = 0
  // The first output row on screen in the last frame.
  let shownTop = 0
  // The rows on screen, so each frame only rewrites rows that changed.
  let prevFrame: string[] = []

  // The input box's extras.
  let status = ""
  let working = false
  let spinFrame = 0
  let spinTimer: ReturnType<typeof setInterval> | undefined
  // Suggested next message, shown dimmed while the input is empty; Tab accepts it.
  let suggestion = ""
  // Suggested rest of the message being typed, shown dimmed after the cursor while the input
  // is still what it was made for and the cursor is at its end; Tab accepts it.
  let completion: { for: string; text: string } | null = null
  let pauseTimer: ReturnType<typeof setTimeout> | undefined

  const ghost = () =>
    completion && completion.for === editor.text && editor.atEnd() ? completion.text : ""

  // Rows above the input: a blank line (unless the output already ends with one) and the rule.
  const preRows = () => (partial || !lastBlank ? 2 : 1)

  // The input box as screen rows: blank line, rule (with "Working" label), input, rule, status.
  function boxRows() {
    const w = width()
    const label = working ? `── Working ${SPINNER[spinFrame]} ` : ""
    const rows = preRows() === 2 ? [""] : []
    rows.push(dim(label + "─".repeat(Math.max(0, w - Bun.stringWidth(label)))))
    if (!editor.text && suggestion)
      for (const l of suggestion.split("\n")) rows.push(...screenRows(dim(l), w))
    else {
      // Attached images' tags are colored, so they read as attachments rather than typed text.
      const lines = replaceTags(editor.text, editor.images, () => fg(75)(TAG)).split("\n")
      const g = ghost()
      if (g) lines[lines.length - 1] += dim(g)
      for (const l of lines) rows.push(...screenRows(l, w))
    }
    rows.push(dim("─".repeat(w)), ...screenRows(dim(status), w))
    return rows
  }

  // [row within the box, column] of the cursor.
  function cursorPos(): [number, number] {
    const w = width()
    const lines = editor.text.split("\n")
    let li = 0
    let ci = editor.cursor
    while (li < lines.length - 1 && ci > [...lines[li]!].length) ci -= [...lines[li++]!].length + 1
    // The completion shown after the last line can change how that line wraps.
    const g = li === lines.length - 1 ? ghost() : ""
    const [r, c] = locate(lines[li]! + (g && dim(g)), ci, w)
    const above = lines.slice(0, li).reduce((n, l) => n + wrapRows(l, w).rows.length, 0)
    return [preRows() + above + r, c]
  }

  // All output as screen rows: finished lines, then whatever is still coming in.
  function outputRows() {
    const w = width()
    if (w !== rowsWidth) {
      rowsWidth = w
      for (const h of history) h.rows = undefined
    }
    const rows: string[] = []
    for (const h of history) rows.push(...(h.rows ??= screenRows(h.text, w)))
    // A table still coming in, aligned so far.
    for (const l of fmt?.pending() ?? []) rows.push(...screenRows(l, w))
    if (partial) rows.push(...screenRows(fmt ? fmt.peek(partial) : partial, w))
    return rows
  }

  // Draw the screen: output on top, sitting right above the input box at the bottom.
  // Only changed rows are rewritten, in one write wrapped in synchronized output
  // (ESC[?2026h/l) so the terminal never shows a half-drawn frame.
  function render() {
    const H = out.rows || 24
    const box = boxRows()
    const [cr, cc] = cursorPos()
    // A box taller than the screen shows its bottom, or as far up as keeps the cursor visible.
    const boxStart = box.length > H ? Math.min(box.length - H, cr) : 0
    const boxHeight = Math.min(box.length, H)
    const rows = outputRows()
    const area = H - boxHeight
    maxTop = Math.max(0, rows.length - area)
    // Scrolling back down to the newest output resumes following it.
    if (top !== null && top >= maxTop) top = null
    // While selecting, the output holds still so new output doesn't move the text being selected.
    shownTop = selection.top ?? top ?? maxTop
    const view = rows.slice(shownTop, shownTop + area)
    const frame = [
      ...Array<string>(area - view.length).fill(""),
      ...view,
      ...box.slice(boxStart, boxStart + boxHeight),
    ]
    selection.paint(frame)
    let s = ""
    if (frame.length !== prevFrame.length) {
      s += `${ESC}0m${ESC}2J`
      prevFrame = []
    }
    for (let r = 0; r < frame.length; r++)
      if (frame[r] !== prevFrame[r]) s += `${ESC}${r + 1};1H${ESC}0m${ESC}2K${frame[r]}${ESC}0m`
    s += `${ESC}${area + cr - boxStart + 1};${cc + 1}H`
    out.write(`${ESC}?2026h${s}${ESC}?2026l`)
    prevFrame = frame
  }

  // Scroll the output by n rows (negative is up). Reaching the bottom resumes following.
  function scrollBy(n: number) {
    const from = top ?? maxTop
    const next = Math.max(0, from + n)
    if (next === from) return
    top = next
    render()
  }

  // Cursor shape shows the vim mode: bar in insert, block in normal.
  const showMode = () => out.write(`${ESC}${editor.mode === "insert" ? 6 : 2} q`)

  // Run an editor action, then react to what changed: a new input drops the old completion and
  // waits for the next pause; a new mode changes the cursor shape.
  function edit<T>(fn: () => T): T {
    const { text, mode } = editor
    const result = fn()
    if (editor.text !== text) {
      completion = null
      clearTimeout(pauseTimer)
      if (editor.text.trim()) {
        pauseTimer = setTimeout(() => editor.atEnd() && onPause(editor.text), PAUSE_MS)
        pauseTimer.unref()
      }
    }
    if (editor.mode !== mode) showMode()
    render()
    return result
  }

  function key(k: string) {
    if (k === "\x03") return onExit()
    // Tab accepts the completion, or the suggestion into an empty input.
    if (k === "\t") {
      const g = ghost()
      if (g) return edit(() => editor.insert(g))
      if (!editor.text && suggestion) edit(() => editor.replace(suggestion))
      return
    }
    if (k === "\r") {
      const msg = edit(() => editor.submit())
      if (!msg) return
      suggestion = ""
      render()
      return onSubmit(msg.text, msg.sent)
    }
    if (edit(() => editor.key(k)) && working) onInterrupt()
  }

  function mouse(m: Mouse) {
    if (m.button === 64 || m.button === 65) return scrollBy(m.button === 64 ? -1 : 1) // wheel
    const at: [number, number] = [m.row, m.col]
    if (!m.release && m.button === 0) {
      selection.press(at, prevFrame[m.row] ?? "", shownTop)
      return render()
    }
    if (!m.release && m.button === 32) {
      if (selection.drag(at)) render()
      return
    }
    if (m.release) {
      const { active, text } = selection.release(prevFrame)
      if (text.trim()) copy(text)
      if (active) render()
    }
  }

  // Pasted image paths (e.g. a dragged-in screenshot) become [Image] tags.
  function paste(text: string) {
    const img = pastedImages(text)
    edit(() => (img ? editor.insert(img.text, img.paths) : editor.insert(text)))
  }

  // Append a finished line to the output, never two blank lines in a row.
  function add(text: string) {
    const blank = text.trim() === ""
    if (blank && lastBlank) return
    lastBlank = blank
    history.push({ text })
  }

  // Print text, formatting each finished line with `md` (if given).
  function print(text: string, md?: Markdown) {
    // The first finished line continues the old partial (old formatter); the rest are new text.
    const first = partial ? fmt : md
    const lines = (partial + text).split("\n")
    partial = lines.pop()!
    lines.forEach((l, i) => {
      const f = i === 0 ? first : md
      for (const t of f ? f.line(l) : [l]) add(t)
    })
    // Switching formatters ends whatever the old one was holding (e.g. a table).
    if (fmt && fmt !== md) fmt.flush().forEach(add)
    fmt = md
    render()
  }

  // Finish the in-progress line, and draw any table the formatter is still holding.
  function endLine() {
    if (partial) print("\n", fmt)
    const held = fmt?.flush() ?? []
    if (held.length) {
      held.forEach(add)
      render()
    }
  }

  const onData = createInput({ key, paste, mouse, scroll: scrollBy })
  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.on("data", onData)
  // Full-screen: switch to the alternate screen (lemur draws everything; the shell's screen and
  // scrollback come back on exit). Mouse tracking (?1002 press/drag/release, ?1006 SGR format)
  // lets lemur do its own selection, copying on release; the wheel arrives as mouse events too.
  // Alternate scroll mode (?1007) is a fallback for terminals without mouse tracking.
  // Kitty keyboard protocol, "disambiguate" level: lets Shift+Enter differ from Enter.
  // Bracketed paste (?2004) marks pasted text so newlines in it don't send the message.
  // Terminals that don't support any of these ignore them.
  out.write(`${ESC}?1049h${ESC}?1007h${ESC}?1002h${ESC}?1006h${ESC}?2004h${ESC}>1u${ESC}2J`)
  let stopped = false
  // Undo all of the above, and restore the default cursor shape.
  const restore = () => {
    if (stopped) return
    stopped = true
    out.write(
      `${ESC}0m${ESC}?2004l${ESC}?1006l${ESC}?1002l${ESC}?1007l${ESC}?1049l${ESC}<u${ESC}0 q`,
    )
  }
  // Leave the alternate screen even if lemur crashes.
  process.on("exit", restore)
  showMode()
  render()
  out.on("resize", render)

  return {
    print,
    endLine,
    // Print `text` as its own line(s).
    line(text: string) {
      endLine()
      print(text + "\n")
    },
    setStatus(text: string) {
      if (status === text) return
      status = text
      render()
    },
    setWorking(on: boolean) {
      if (working === on) return
      working = on
      clearInterval(spinTimer)
      spinFrame = 0
      if (on) {
        spinTimer = setInterval(() => {
          spinFrame = (spinFrame + 1) % SPINNER.length
          render()
        }, SPINNER_MS)
        spinTimer.unref()
      }
      render()
    },
    // Set the suggested next message; it shows whenever the input is empty.
    setSuggestion(text: string) {
      if (suggestion === text) return
      suggestion = text
      render()
    },
    // Set the suggested rest of `input`; ignored if the input has changed since.
    setCompletion(input: string, text: string) {
      if (input !== editor.text) return
      completion = { for: input, text }
      render()
    },
    stop() {
      clearInterval(spinTimer)
      restore()
      process.stdin.off("data", onData)
      process.stdin.setRawMode(false)
      process.stdin.pause()
    },
  }
}

export type Tui = ReturnType<typeof createTui>
