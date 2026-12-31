import type { Answer, Question } from "../agent/tools"
import { pastedImages, replaceTags, TAG, type Attached } from "../images"
import { bold, dim, ESC, fg, tint } from "./ansi"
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
  let workingLabel = ""
  // While working, Enter queues messages instead of sending them.
  let hold = false
  // Suggested next message, shown dimmed while the input is empty; Tab accepts it.
  let suggestion = ""
  // Messages to send once the running turn ends, oldest first; shown dimmed above the input.
  const queue: { text: string; sent: string; images: Attached }[] = []
  // Sent messages, oldest first, for Up / Down to bring back. `recalled` is how many steps back
  // the input shows, or 0 when it isn't showing one.
  const sent: { text: string; images: Attached }[] = []
  let recalled = 0

  // A list to pick from, shown instead of everything else while open. `top` is its first row on screen.
  let picker: {
    items: PickItem[]
    index: number
    top: number
    done: (i?: number) => void
  } | null = null

  // A question from the agent, shown in place of the input: its options, then a row to type an
  // answer in. `index` is the highlighted row; the typing row's is the number of options.
  // `draft` is what was in the input before.
  let question: {
    q: Question
    index: number
    draft: { text: string; images: Attached }
    done: (a: Answer) => void
  } | null = null
  // Which option each row of the box shows, and the screen row of the box's first row, as of the
  // last frame, so a click can pick an option.
  let optionAt: (number | undefined)[] = []
  let boxOffset = 0

  const typing = () => !!question && question.index === question.q.options.length

  // The question's label column: wide enough for every option's label and "Other".
  const TYPE_LABEL = "Other"
  const labelWidth = (q: Question) =>
    Math.max(...[...q.options.map((o) => o.label), TYPE_LABEL].map((l) => Bun.stringWidth(l)))
  // Where the input's text starts: after the label column while a question is open.
  const indent = () => (question ? labelWidth(question.q) + 1 : 0)

  // Rows above the input: a blank line (unless the output already ends with one), queued
  // messages, and the rule (with "Working" label); or, with a question, the question and its
  // options and no rule.
  function aboveRows() {
    const w = width()
    const label = working ? `── ${workingLabel} ` : ""
    const rows = partial || !lastBlank ? [""] : []
    for (const q of queue) for (const l of q.text.split("\n")) rows.push(...screenRows(dim(l), w))
    optionAt = []
    if (question) {
      if (queue.length) rows.push("")
      rows.push(dim("─".repeat(w)))
      for (const l of question.q.question.split("\n")) rows.push(...screenRows(bold(l), w))
      rows.push("")
      const lw = labelWidth(question.q)
      question.q.options.forEach((o, i) => {
        const pad = " ".repeat(lw - Bun.stringWidth(o.label))
        const text = o.description ? `${o.label}${pad} ${dim(o.description)}` : o.label
        for (const r of screenRows(text, w)) {
          optionAt[rows.length] = i
          rows.push(i === question!.index ? tint(r, PICK_BG) : r)
        }
      })
      return rows
    }
    rows.push(dim(label + "─".repeat(Math.max(0, w - Bun.stringWidth(label)))))
    return rows
  }

  const preRows = () => aboveRows().length

  // The input box as screen rows: the rows above the input, input, rule, status.
  function boxRows() {
    const w = width()
    const rows = aboveRows()
    const input: string[] = []
    if (question) {
      // The answer being typed, in the description column of the "Type" row.
      const ind = indent()
      const lines = replaceTags(editor.text, editor.images, () => fg(75)(TAG)).split("\n")
      const wrapped = lines.flatMap((l) => {
        const r = screenRows(l, Math.max(1, w - ind))
        return r.length ? r : [""]
      })
      wrapped.forEach((r, i) =>
        input.push((i === 0 ? TYPE_LABEL.padEnd(ind) : " ".repeat(ind)) + r),
      )
    } else if (!editor.text && suggestion && !queue.length)
      for (const l of suggestion.split("\n")) input.push(...screenRows(dim(l), w))
    else {
      // Attached images' tags are colored, so they read as attachments rather than typed text.
      const lines = replaceTags(editor.text, editor.images, () => fg(75)(TAG)).split("\n")
      for (const l of lines) input.push(...screenRows(l, w))
    }
    for (const r of input) {
      if (question) optionAt[rows.length] = question.q.options.length
      rows.push(typing() ? tint(r, PICK_BG) : r)
    }
    rows.push(dim("─".repeat(w)), ...screenRows(dim(status), w))
    return rows
  }

  // [row within the box, column] of the cursor.
  function cursorPos(): [number, number] {
    const ind = indent()
    const w = Math.max(1, width() - ind)
    const lines = editor.text.split("\n")
    let li = 0
    let ci = editor.cursor
    while (li < lines.length - 1 && ci > [...lines[li]!].length) ci -= [...lines[li++]!].length + 1
    const [r, c] = locate(lines[li]!, ci, w)
    const above = lines.slice(0, li).reduce((n, l) => n + wrapRows(l, w).rows.length, 0)
    return [preRows() + above + r, c + ind]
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
    const [cr, cc] = cursorPos()
    const box = boxRows()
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
    boxOffset = area - boxStart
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
    s += picker || (question && !typing()) ? `${ESC}?25l` : `${ESC}${row + 1};${col + 1}H${ESC}?25h`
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

  // Up / Down step through sent messages while the input is empty or showing one.
  // Returns false when they should scroll instead.
  function recall(n: number) {
    const browsing = recalled > 0 && editor.text === sent[sent.length - recalled]?.text
    if (!browsing && (editor.text || n > 0 || !sent.length)) return false
    if (!browsing) recalled = 0
    recalled = Math.min(sent.length, recalled - n)
    const m = sent[sent.length - recalled]
    edit(() => (m ? editor.replace(m.text, m.images) : editor.replace("")))
    return true
  }

  function remember(m: { text: string; images: Attached }) {
    sent.push({ text: m.text, images: m.images })
    recalled = 0
  }

  // Up / Down move the question's highlight, or else recall sent messages or scroll the output.
  function arrow(n: number) {
    if (!question && !picker && recall(n)) return
    if (!question) return scrollBy(n)
    const len = question.q.options.length + 1
    question.index = (((question.index + n) % len) + len) % len
    render()
  }

  // Answer the open question with the highlighted row: an option, or what's typed.
  function answer(q: NonNullable<typeof question>) {
    if (!typing()) return q.done({ choice: q.q.options[q.index]!.label })
    const msg = editor.submit()
    if (msg) q.done({ text: msg.sent })
  }

  // Editing the answer highlights the typing row.
  function typed(before: string) {
    if (!question || editor.text === before || typing()) return
    question.index = question.q.options.length
    render()
  }

  function key(k: string) {
    if (picker) return pickKey(picker, k)
    if (k === "\x03") return onExit()
    if (question && (k === "\r" || k === QUEUE)) return answer(question)
    // Tab accepts the suggestion into an empty input.
    if (k === "\t") {
      if (question) return
      if (!editor.text && suggestion) edit(() => editor.replace(suggestion))
      return
    }
    if (working && (k === QUEUE || (k === "\r" && hold))) {
      const msg = edit(() => editor.submit())
      if (msg) {
        queue.push(msg)
        remember(msg)
      }
      return render()
    }
    if (k === "\r" || k === QUEUE) {
      const msg = edit(() => editor.submit())
      if (!msg) return
      remember(msg)
      suggestion = ""
      render()
      return onSubmit(msg.text, msg.sent)
    }
    const before = editor.text
    if (edit(() => editor.key(k)) && working) onInterrupt()
    typed(before)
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
    const option = optionAt[m.row - boxOffset]
    if (question && option !== undefined && !m.release && m.button === 0) {
      const o = question.q.options[option]
      if (o) return question.done({ choice: o.label })
      question.index = option
      return render()
    }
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
    const before = editor.text
    edit(() => (img ? editor.insert(img.text, img.paths) : editor.insert(text)))
    typed(before)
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

  const onData = createInput({ key, paste, mouse, scroll: arrow })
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
    setWorking(on: boolean, label = "Working", holdMessages = false) {
      hold = holdMessages
      if (working === on && workingLabel === label) return
      working = on
      workingLabel = label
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
    // Show the agent's question above the input until it's answered (undefined if `signal`
    // aborts first). Whatever was being typed is set aside and comes back after.
    ask(q: Question, signal: AbortSignal) {
      return new Promise<Answer>((resolve) => {
        const finish = (a: Answer) => {
          if (question !== current) return
          question = null
          signal.removeEventListener("abort", cancel)
          edit(() => editor.replace(current.draft.text, current.draft.images))
          resolve(a)
        }
        const cancel = () => finish(undefined)
        const current: NonNullable<typeof question> = {
          q,
          index: 0,
          draft: { text: editor.text, images: editor.images },
          done: finish,
        }
        if (signal.aborted) return resolve(undefined)
        signal.addEventListener("abort", cancel)
        question = current
        edit(() => editor.replace(""))
      })
    },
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
