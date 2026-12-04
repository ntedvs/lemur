import { pastedImages, replaceTags, TAG, type Attached } from "../images"
import { dim, ESC, fg } from "./ansi"
import { createEditor } from "./editor"
import { createInput, QUEUE, type Mouse } from "./input"
import type { Markdown } from "./markdown"
import { copy, createSelection } from "./selection"
import { locate, screenRows, wrapRows } from "./wrap"

const out = process.stdout
const width = () => out.columns || 80

// A row in the picker: its text, and a dimmed note on the right.
export type PickItem = { label: string; note: string }

const PICK_BG = 17

type Callbacks = {
  // `text` is what was typed (shown in the conversation); `sent` has image tags expanded to their paths.
  onSubmit: (text: string, sent: string) => void
  onExit: () => void
  // Escape in normal mode while working.
  onInterrupt: () => void
}

// Full-screen terminal UI: the conversation's output, with the input box pinned below it.
export function createTui({ onSubmit, onExit, onInterrupt }: Callbacks) {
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
  // Suggested next message, shown dimmed while the input is empty; Tab accepts it.
  let suggestion = ""
  // Messages to send once the running turn ends, oldest first; shown dimmed above the input.
  const queue: { text: string; sent: string; images: Attached }[] = []

  // A list to pick from, shown instead of everything else while open. `top` is its first row on screen.
  let picker: {
    items: PickItem[]
    index: number
    top: number
    done: (i?: number) => void
  } | null = null

  // Rows above the input: a blank line (unless the output already ends with one), queued
  // messages, and the rule (with "Working" label).
  function aboveRows() {
    const w = width()
    const label = working ? "── Working " : ""
    const rows = partial || !lastBlank ? [""] : []
    for (const q of queue) for (const l of q.text.split("\n")) rows.push(...screenRows(dim(l), w))
    rows.push(dim(label + "─".repeat(Math.max(0, w - Bun.stringWidth(label)))))
    return rows
  }

  const preRows = () => aboveRows().length

  // The input box as screen rows: the rows above the input, input, rule, status.
  function boxRows() {
    const w = width()
    const rows = aboveRows()
    if (!editor.text && suggestion && !queue.length)
      for (const l of suggestion.split("\n")) rows.push(...screenRows(dim(l), w))
    else {
      // Attached images' tags are colored, so they read as attachments rather than typed text.
      const lines = replaceTags(editor.text, editor.images, () => fg(75)(TAG)).split("\n")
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
    const [r, c] = locate(lines[li]!, ci, w)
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
    if (picker) return renderPicker(picker)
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
    draw(frame, area + cr - boxStart, cc)
  }

  // The picker: its items bottom-aligned like the conversation, the chosen item tinted.
  function renderPicker(p: NonNullable<typeof picker>) {
    const H = out.rows || 24
    const w = width()
    const area = Math.max(1, H)
    p.top = Math.min(p.index, Math.max(p.index - area + 1, p.top))
    const rows = p.items.slice(p.top, p.top + area).map((item, i) => {
      const note = ` ${item.note}`
      const room = Math.max(1, w - Bun.stringWidth(note))
      let label = item.label.replace(/\s+/g, " ").trim()
      if (Bun.stringWidth(label) > room) {
        while (Bun.stringWidth(label) > room - 3) label = label.slice(0, -1)
        label += "..."
      }
      const row = label + " ".repeat(room - Bun.stringWidth(label)) + dim(note)
      return p.top + i === p.index ? `${ESC}48;5;${PICK_BG}m${row}${ESC}49m` : row
    })
    const frame = [...Array<string>(area - rows.length).fill(""), ...rows]
    draw(frame, area - rows.length + p.index - p.top, 0)
  }

  // Write a frame, with the cursor at [row, col].
  function draw(frame: string[], row: number, col: number) {
    let s = ""
    if (frame.length !== prevFrame.length) {
      s += `${ESC}0m${ESC}2J`
      prevFrame = []
    }
    for (let r = 0; r < frame.length; r++)
      if (frame[r] !== prevFrame[r]) s += `${ESC}${r + 1};1H${ESC}0m${ESC}2K${frame[r]}${ESC}0m`
    s += picker ? `${ESC}?25l` : `${ESC}${row + 1};${col + 1}H${ESC}?25h`
    out.write(`${ESC}?2026h${s}${ESC}?2026l`)
    prevFrame = frame
  }

  // Scroll the output by n rows (negative is up). Reaching the bottom resumes following.
  function scrollBy(n: number) {
    if (picker) {
      const len = picker.items.length
      return pickMove((((picker.index + n) % len) + len) % len)
    }
    const from = top ?? maxTop
    const next = Math.max(0, from + n)
    if (next === from) return
    top = next
    render()
  }

  // Cursor shape shows the vim mode: bar in insert, block in normal.
  const showMode = () => out.write(`${ESC}${editor.mode === "insert" ? 6 : 2} q`)

  // Run an editor action, then redraw; a new mode changes the cursor shape.
  function edit<T>(fn: () => T): T {
    const { mode } = editor
    const result = fn()
    if (editor.mode !== mode) showMode()
    render()
    return result
  }

  function pickMove(i: number) {
    if (!picker) return
    picker.index = Math.max(0, Math.min(picker.items.length - 1, i))
    render()
  }

  function pickKey(p: NonNullable<typeof picker>, k: string) {
    if (k === "\x03") process.exit(0)
    if (k === "\r") return p.done(p.index)
    if (k === "\x1b") return p.done()
    if (k === "j" || k === "k") return pickMove(p.index + (k === "j" ? 1 : -1))
    if (k === "g" || k === "G") return pickMove(k === "g" ? 0 : p.items.length - 1)
  }

  function key(k: string) {
    if (picker) return pickKey(picker, k)
    if (k === "\x03") return onExit()
    // Tab accepts the suggestion into an empty input.
    if (k === "\t") {
      if (!editor.text && suggestion) edit(() => editor.replace(suggestion))
      return
    }
    if (k === QUEUE && working) {
      const msg = edit(() => editor.submit())
      if (msg) queue.push(msg)
      return render()
    }
    if (k === "\r" || k === QUEUE) {
      const msg = edit(() => editor.submit())
      if (!msg) return
      suggestion = ""
      render()
      return onSubmit(msg.text, msg.sent)
    }
    if (edit(() => editor.key(k)) && working) onInterrupt()
  }

  function mouse(m: Mouse) {
    if (picker && (m.button === 64 || m.button === 65))
      return pickMove(picker.index + (m.button === 64 ? -1 : 1))
    if (m.button === 64 || m.button === 65) return scrollBy(m.button === 64 ? -1 : 1) // wheel
    if (picker) {
      // Clicking an item picks it.
      const area = Math.max(1, out.rows || 24)
      const shown = Math.min(area, picker.items.length - picker.top)
      const i = picker.top + m.row - (area - shown)
      if (!m.release && m.button === 0 && m.row < area && i >= picker.top) picker.done(i)
      return
    }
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
      `${ESC}0m${ESC}?25h${ESC}?2004l${ESC}?1006l${ESC}?1002l${ESC}?1007l${ESC}?1049l${ESC}<u${ESC}0 q`,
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
      render()
    },
    // Take the oldest queued message, if any.
    dequeue() {
      const q = queue.shift()
      render()
      return q && { text: q.text, sent: q.sent }
    },
    // Move all queued messages into the input, ahead of whatever is typed there.
    unqueue() {
      if (!queue.length) return
      const parts = [...queue, { text: editor.text, images: editor.images }].filter((p) => p.text)
      editor.replace(
        parts.map((p) => p.text).join("\n\n"),
        parts.flatMap((p) => p.images),
      )
      queue.length = 0
      render()
    },
    // Show `items` to pick from until one is picked (its index) or Escape (undefined).
    // Items can change while it's open; call `refresh` to redraw them.
    pick(items: PickItem[]) {
      return new Promise<number | undefined>((resolve) => {
        picker = {
          items,
          index: 0,
          top: 0,
          done(i) {
            picker = null
            render()
            resolve(i)
          },
        }
        render()
      })
    },
    refresh: render,
    // Set the suggested next message; it shows whenever the input is empty and nothing is queued.
    setSuggestion(text: string) {
      if (suggestion === text) return
      suggestion = text
      render()
    },
    stop() {
      restore()
      process.stdin.off("data", onData)
      process.stdin.setRawMode(false)
      process.stdin.pause()
    },
  }
}

export type Tui = ReturnType<typeof createTui>
