import type { Markdown } from "./markdown"
import { pastedImages, TAG } from "./images"

const ESC = "\x1b["
const dim = (s: string) => `${ESC}2m${s}${ESC}0m`
// Background tint across the full row: ESC[K erases to end of line using the current bg color.
// Inner resets (e.g. from dim) would drop the bg, so re-apply it after each one.
// `color` is a 256-color palette number, or an exact "r;g;b" (some terminals mute the palette).
const tint = (s: string, color: number | string = 236) => {
  const bg = `${ESC}48;${typeof color === "number" ? `5;${color}` : `2;${color}`}m`
  return s
    .split("\n")
    .map((l) => `${bg}${l.replaceAll(`${ESC}0m`, `${ESC}0m${bg}`)}${ESC}K${ESC}0m`)
    .join("\n")
}

const out = process.stdout
const width = () => out.columns || 80

// One escape sequence (CSI), or one char.
const TOKEN = /\x1b\[[0-?]*[ -/]*[@-~]|[\s\S]/gu

// Reverse-video the cells [from, to) of a drawn row, keeping its own styles.
function highlight(row: string, from: number, to: number) {
  let col = 0
  let on = false
  let s = ""
  for (const t of row.match(TOKEN) ?? []) {
    if (t.startsWith("\x1b") && t.length > 1) {
      s += t
      // A style change (e.g. a reset) could drop the reverse, so re-apply it.
      if (on && /^\x1b\[[0-9;]*m$/.test(t)) s += `${ESC}7m`
      continue
    }
    const inside = col >= from && col < to
    if (inside !== on) {
      on = inside
      s += `${ESC}${on ? 7 : 27}m`
    }
    s += t
    col += Bun.stringWidth(t)
  }
  return on ? s + `${ESC}27m` : s
}

// The plain text in cells [from, to) of a drawn row.
function cells(row: string, from: number, to: number) {
  let col = 0
  let s = ""
  for (const ch of row.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")) {
    if (col >= from && col < to) s += ch
    col += Bun.stringWidth(ch)
  }
  return s
}

// Like vim, a word is a run of letters/digits/_ or a run of other non-blank chars:
// 0 = blank, 1 = word char, 2 = other.
const charClass = (c = "") => (/\s/.test(c) ? 0 : /[\p{L}\p{N}_]/u.test(c) ? 1 : 2)

// The [first, last] cells of the word at cell `col` of a drawn row, or null on a blank.
function wordAt(row: string, col: number): [number, number] | null {
  const chars: { ch: string; col: number; w: number }[] = []
  let c = 0
  for (const ch of row.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")) {
    const w = Math.max(1, Bun.stringWidth(ch))
    chars.push({ ch, col: c, w })
    c += w
  }
  const cls = charClass
  const k = chars.findIndex((x) => col >= x.col && col < x.col + x.w)
  if (k < 0) return null
  const kind = cls(chars[k]!.ch)
  if (kind === 0) return null
  let i = k
  let j = k
  while (i > 0 && cls(chars[i - 1]!.ch) === kind) i--
  while (j < chars.length - 1 && cls(chars[j + 1]!.ch) === kind) j++
  return [chars[i]!.col, chars[j]!.col + chars[j]!.w - 1]
}

// Put text on the system clipboard: pbcopy on macOS, else OSC 52 (handled by the terminal).
function copy(text: string) {
  if (process.platform === "darwin") {
    const p = Bun.spawn(["pbcopy"], { stdin: "pipe" })
    p.stdin.write(text)
    p.stdin.end()
  } else out.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`)
}

// Word-wrap one line (may contain ANSI codes) to the terminal width, breaking at spaces
// when possible. Wraps one column early so the cursor never sits in the terminal's
// pending-wrap state. Each visible char keeps its index in the line (escapes get -1);
// `dropped` maps the index of each space swallowed by a break to the row it ended.
type Tok = { t: string; i: number }
function wrapRows(line: string) {
  const w = Math.max(1, width() - 1)
  let n = 0
  const tokens = (line.match(/\x1b\[[0-9;?]*[ -/]*[@-~]|[\s\S]/gu) ?? []).map((t): Tok => ({
    t,
    i: t.startsWith("\x1b") ? -1 : n++,
  }))
  const out: Tok[][] = []
  const dropped = new Map<number, number>()
  let row: Tok[] = []
  let col = 0
  let lastSpace = -1
  for (const tok of tokens) {
    if (tok.i < 0) {
      row.push(tok)
      continue
    }
    const cw = Bun.stringWidth(tok.t)
    if (col + cw > w) {
      if (tok.t === " ") {
        dropped.set(tok.i, out.length)
        out.push(row)
        row = []
        col = 0
        lastSpace = -1
        continue
      }
      if (lastSpace >= 0) {
        dropped.set(row[lastSpace]!.i, out.length)
        const rest = row.slice(lastSpace + 1)
        out.push(row.slice(0, lastSpace))
        row = rest
        col = rowWidth(rest)
      } else {
        out.push(row)
        row = []
        col = 0
      }
      lastSpace = -1
    }
    row.push(tok)
    col += cw
    if (tok.t === " ") lastSpace = row.length - 1
  }
  out.push(row)
  return { rows: out, dropped }
}

const rowWidth = (r: Tok[]) => Bun.stringWidth(r.map((x) => x.t).join(""))

// Screen rows of one line, each drawable on its own: a row starts by re-applying the styles
// still active from the rows before it, and ends with ESC[K while a style is active so
// background tints fill the row.
function screenRows(line: string): string[] {
  let carry = ""
  return wrapRows(line).rows.map((r) => {
    let s = carry
    for (const x of r) {
      s += x.t
      if (x.i < 0 && /^\x1b\[[0-9;]*m$/.test(x.t))
        carry = /^\x1b\[0?m$/.test(x.t) ? "" : carry + x.t
    }
    return carry ? s + `${ESC}K` : s
  })
}

// Screen [row, col] of char index `ci` within the wrapped line (ci may be the line length).
function locate(line: string, ci: number): [number, number] {
  const { rows, dropped } = wrapRows(line)
  const d = dropped.get(ci)
  if (d !== undefined) return [d, rowWidth(rows[d]!)]
  for (let r = 0; r < rows.length; r++) {
    const k = rows[r]!.findIndex((x) => x.i === ci)
    if (k >= 0) return [r, rowWidth(rows[r]!.slice(0, k))]
  }
  return [rows.length - 1, rowWidth(rows.at(-1)!)]
}

// Start index of each image tag in s.
function tagsIn(s: string) {
  const at: number[] = []
  for (let i = s.indexOf(TAG); i >= 0; i = s.indexOf(TAG, i + TAG.length)) at.push(i)
  return at
}

// `text` is what you typed (shown in the conversation); `sent` has image tags expanded to their paths.
export function createTui(
  onSubmit: (text: string, sent: string) => void,
  onExit: () => void,
  onInterrupt: () => void,
  // Called with the input once typing pauses, to ask for a completion (see setCompletion).
  onPause: (input: string) => void = () => {},
) {
  let input = ""
  // Cursor position in `input`, in code points.
  let cursor = 0
  let partial = ""
  // Formatter for the current line; partial stays raw and is rendered on each draw.
  let fmt: Markdown | undefined
  const shown = () => (fmt ? fmt.peek(partial) : partial)
  let working = false
  // Status text shown under the input box (model, effort, context, usage).
  let status = ""
  // Whether the last finished line was blank; used to never print two blank lines in a row.
  // Starts true so nothing begins with a blank line.
  let lastBlank = true

  // Finished output lines (styled, not wrapped), each with its screen rows cached for `rowsWidth`.
  const history: { text: string; rows?: string[] }[] = []
  let rowsWidth = width()
  // First output row on screen while scrolled up; null follows the newest output.
  let top: number | null = null
  // The `top` that shows the newest output, as of the last frame.
  let maxTop = 0
  // The rows on screen, so each frame only rewrites rows that changed.
  let prevFrame: string[] = []

  // Rows above the input: a blank line (unless the output already ends with one) and the rule.
  const preRows = () => (partial || !lastBlank ? 2 : 1)

  // The input box as screen rows: blank line, rule (with label), input, rule, status.
  // Loader after "Working": a sine wave of block heights scrolling across 7 cells, one step per tick.
  let tick = 0
  let ticker: ReturnType<typeof setInterval> | undefined
  const wave = (i: number) =>
    [0, 1, 2, 3, 4, 5, 6]
      .map((x) => "▁▂▃▄▅▆▇"[Math.round(3 + 3 * Math.sin(((x - i) * Math.PI) / 4))])
      .join("")

  // Suggested next message, shown whenever the input is empty (including after deleting
  // everything); Tab accepts it. Sending a message clears it.
  let suggestion = ""

  // Suggested rest of the message being typed, asked for once typing pauses for PAUSE_MS.
  // Shown dimmed after the cursor while the input is still what it was made for and the
  // cursor is at its end in insert mode; Tab accepts it.
  const PAUSE_MS = 500
  let completion: { for: string; text: string } | null = null
  let pauseTimer: ReturnType<typeof setTimeout> | undefined
  const atEnd = () => mode === "insert" && cursor === [...input].length
  const ghost = () => (completion && completion.for === input && atEnd() ? completion.text : "")

  // The input changed: drop the old completion and wait for the next pause.
  function edited() {
    completion = null
    clearTimeout(pauseTimer)
    if (!input.trim()) return
    pauseTimer = setTimeout(() => atEnd() && onPause(input), PAUSE_MS)
    pauseTimer.unref()
  }

  function boxRows() {
    const label = working ? `── Working ${wave(tick)} ` : ""
    const lines = preRows() === 2 ? [""] : []
    lines.push(dim(label + "─".repeat(Math.max(0, width() - Bun.stringWidth(label)))))
    // An empty input shows the suggested next message, dimmed.
    if (!input && suggestion)
      for (const l of suggestion.split("\n")) lines.push(...screenRows(dim(l)))
    else {
      // Image tags are colored, so they read as attachments rather than typed text.
      let i = 0
      const shownInput = input.replaceAll(TAG, () =>
        images[i++] ? `${ESC}38;5;75m${TAG}${ESC}39m` : TAG,
      )
      const ls = shownInput.split("\n")
      const g = ghost()
      if (g) ls[ls.length - 1] += dim(g)
      for (const l of ls) lines.push(...screenRows(l))
    }
    lines.push(dim("─".repeat(width())), ...screenRows(dim(status)))
    return lines
  }

  // All output as screen rows: finished lines, then the in-progress one.
  function outputRows() {
    if (width() !== rowsWidth) {
      rowsWidth = width()
      for (const h of history) h.rows = undefined
    }
    const all: string[] = []
    for (const h of history) for (const r of (h.rows ??= screenRows(h.text))) all.push(r)
    // A table still coming in, aligned so far.
    for (const l of fmt?.pending() ?? []) all.push(...screenRows(l))
    if (partial) all.push(...screenRows(shown()))
    return all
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
    const all = outputRows()
    const area = H - boxHeight
    maxTop = Math.max(0, all.length - area)
    // Scrolling back down to the newest output resumes following it.
    if (top !== null && top >= maxTop) top = null
    // While selecting, the output holds still so new output doesn't move the text being selected.
    const start = sel?.top ?? top ?? maxTop
    shownTop = start
    const view = all.slice(start, start + area)
    const frame = [
      ...Array<string>(area - view.length).fill(""),
      ...view,
      ...box.slice(boxStart, boxStart + boxHeight),
    ]
    if (sel?.shown) {
      const [[r0, c0], [r1, c1]] = selRange(sel)
      for (let r = r0; r <= r1 && r < frame.length; r++)
        frame[r] = highlight(frame[r]!, r === r0 ? c0 : 0, r === r1 ? c1 + 1 : Infinity)
    }
    let s = ""
    if (frame.length !== prevFrame.length) {
      s += `${ESC}0m${ESC}2J`
      prevFrame = []
    }
    for (let r = 0; r < frame.length; r++)
      if (frame[r] !== prevFrame[r]) s += `${ESC}${r + 1};1H${ESC}0m${ESC}2K${frame[r]}${ESC}0m`
    s += `${ESC}${area + cr - boxStart + 1};${cc + 1}H`
    out.write(`\x1b[?2026h${s}\x1b[?2026l`)
    prevFrame = frame
  }

  // Mouse selection: press and drag to select (screen [row, col], 0-based), release to copy.
  // `top` is the output row the view was frozen at when the drag began.
  type Cell = [number, number]
  // Nothing is highlighted (or copied) until `shown`: once a drag leaves the pressed cell, or
  // right away for a double-click (word) or triple-click (line), which also ignore drags.
  let sel: { a: Cell; b: Cell; top: number; shown: boolean; fixed?: boolean } | null = null
  // The last click and how many came in a row on the same cell, for double/triple-clicks.
  let lastClick: { at: Cell; time: number; count: number } | null = null
  // The first output row on screen in the last frame.
  let shownTop = 0
  // The selection's ends in reading order.
  const selRange = (s: { a: Cell; b: Cell }): [Cell, Cell] =>
    s.a[0] < s.b[0] || (s.a[0] === s.b[0] && s.a[1] <= s.b[1]) ? [s.a, s.b] : [s.b, s.a]

  // An SGR mouse report: ESC[<button;col;row then M (press/drag) or m (release).
  function mouse(t: string) {
    const m = t.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/)
    if (!m) return
    const btn = Number(m[1]) & ~28 // drop the shift/alt/ctrl bits
    const at: Cell = [Number(m[3]) - 1, Number(m[2]) - 1]
    if (btn === 64 || btn === 65) return scrollBy(btn === 64 ? -1 : 1) // wheel: one row per step
    if (m[4] === "M" && btn === 0) {
      const now = Date.now()
      const again =
        !!lastClick &&
        now - lastClick.time < 400 &&
        lastClick.at[0] === at[0] &&
        lastClick.at[1] === at[1]
      // A fourth click starts over as a single click.
      const count = again ? (lastClick!.count % 3) + 1 : 1
      lastClick = { at, time: now, count }
      const row = prevFrame[at[0]] ?? ""
      const len = Bun.stringWidth(cells(row, 0, Infinity).trimEnd())
      const span =
        count === 2 ? wordAt(row, at[1]) : count === 3 && len ? ([0, len - 1] as const) : null
      sel = span
        ? { a: [at[0], span[0]], b: [at[0], span[1]], top: shownTop, shown: true, fixed: true }
        : { a: at, b: at, top: shownTop, shown: false }
      return render()
    }
    if (!sel) return
    if (m[4] === "M" && btn === 32 && !sel.fixed) {
      if (!sel.shown && at[0] === sel.a[0] && at[1] === sel.a[1]) return
      sel.b = at
      sel.shown = true
      return render()
    }
    if (m[4] === "m") {
      const [[r0, c0], [r1, c1]] = selRange(sel)
      // A plain click (no drag) copies nothing.
      if (sel.shown) {
        const rows: string[] = []
        for (let r = r0; r <= r1; r++)
          rows.push(
            cells(prevFrame[r] ?? "", r === r0 ? c0 : 0, r === r1 ? c1 + 1 : Infinity).trimEnd(),
          )
        const text = rows.join("\n")
        if (text.trim()) copy(text)
      }
      sel = null
      render()
    }
  }

  // [row within the box, column] of `cursor`.
  function cursorPos(): [number, number] {
    const lines = input.split("\n")
    let li = 0
    let ci = cursor
    while (li < lines.length - 1 && ci > [...lines[li]!].length) ci -= [...lines[li++]!].length + 1
    // The completion shown after the last line can change how that line wraps.
    const g = li === lines.length - 1 ? ghost() : ""
    const [r, c] = locate(lines[li]! + (g && dim(g)), ci)
    return [preRows() + lines.slice(0, li).reduce((n, l) => n + wrapRows(l).rows.length, 0) + r, c]
  }

  // The image behind each `[Image]` tag in the input, in order; null for one typed by hand.
  let images: (string | null)[] = []

  // After an edit, keep each tag's image: tags before and after the changed span keep theirs,
  // tags the edit touched are dropped, and new tags in it take `added` in order.
  function remapImages(before: string, after: string, added: string[]) {
    let pre = 0
    while (pre < before.length && pre < after.length && before[pre] === after[pre]) pre++
    let suf = 0
    while (
      suf < before.length - pre &&
      suf < after.length - pre &&
      before.at(-1 - suf) === after.at(-1 - suf)
    )
      suf++
    const old = tagsIn(before).map((at, i) => ({ at, image: images[i] ?? null }))
    const head = old.filter((t) => t.at + TAG.length <= pre)
    const tail = old.filter((t) => t.at >= before.length - suf)
    images = tagsIn(after).map((at) =>
      at + TAG.length <= pre
        ? (head.shift()?.image ?? null)
        : at >= after.length - suf
          ? (tail.shift()?.image ?? null)
          : (added.shift() ?? null),
    )
  }

  // The input with each image tag replaced by `[Image: <path>]`, for sending.
  function expandImages(s: string) {
    let i = 0
    return s.replaceAll(TAG, () => {
      const p = images[i++]
      return p ? `[Image: ${p}]` : TAG
    })
  }

  function update(fn: () => void, added: string[] = []) {
    const before = input
    fn()
    if (input !== before) {
      remapImages(before, input, added)
      edited()
    }
    render()
  }

  // Scroll the output by n rows (negative is up). Reaching the bottom resumes following.
  function scrollBy(n: number) {
    const next = Math.max(0, (top ?? maxTop) + n)
    if (next === (top ?? maxTop)) return
    top = next
    render()
  }

  function print(text: string, md?: Markdown) {
    update(() => {
      // The first finished line continues the old partial (old formatter); the rest are new text.
      const prev = partial ? fmt : md
      const parts = (partial + text).split("\n")
      partial = parts.pop()!
      parts.forEach((l, i) => {
        const f = i === 0 ? prev : md
        for (const t of f ? f.line(l) : [l]) add(t)
      })
      // Switching formatters ends whatever the old one was holding (e.g. a table).
      if (fmt && fmt !== md) fmt.flush().forEach(add)
      fmt = md
    })
  }

  // Append a finished line to the output, never two blank lines in a row.
  function add(text: string) {
    const blank = text.trim() === ""
    if (blank && lastBlank) return
    lastBlank = blank
    history.push({ text })
  }

  // Finish the in-progress line, and draw any table the formatter is still holding.
  function endLine() {
    if (partial) print("\n", fmt)
    if (fmt) {
      const held = fmt.flush()
      if (held.length) update(() => held.forEach(add))
    }
  }

  function line(text: string) {
    endLine()
    print(text + "\n")
  }

  // Vim-style modes: "insert" types text, "normal" is for commands (none yet besides `i`).
  // Cursor shape shows the mode: bar in insert, block in normal.
  let mode: "insert" | "normal" = "insert"
  // An operator waiting for its second key (e.g. the first `d` of `dd`).
  let pending = ""
  function setMode(m: typeof mode) {
    mode = m
    out.write(`${ESC}${m === "insert" ? 6 : 2} q`)
    render() // the completion shows only in insert mode
  }

  function deleteLine() {
    const lines = input.split("\n")
    let li = 0
    for (let ci = cursor; li < lines.length - 1 && ci > [...lines[li]!].length; li++)
      ci -= [...lines[li]!].length + 1
    lines.splice(li, 1)
    if (!lines.length) lines.push("")
    li = Math.min(li, lines.length - 1)
    input = lines.join("\n")
    cursor = lines.slice(0, li).reduce((n, l) => n + [...l].length + 1, 0)
  }

  // The last f/F search, for ; to repeat.
  let lastFind: { char: string; back: boolean } | undefined
  function find(char: string, back: boolean) {
    const a = [...input]
    let i = cursor
    do i += back ? -1 : 1
    while (i >= 0 && i < a.length && a[i] !== "\n" && a[i] !== char)
    if (a[i] === char)
      update(() => {
        cursor = i
      })
  }

  function key(s: string) {
    if (s === "\x03") return onExit()
    // Tab: accept the suggestion and keep typing after it.
    if (s === "\t") {
      const g = ghost()
      if (g) return insertText(g)
      if (input || !suggestion) return
      const text = suggestion
      update(() => {
        input = text
        cursor = [...text].length
      })
      return setMode("insert")
    }
    if (s === "\x1b") {
      const cancelled = pending
      pending = ""
      // Escape in normal mode stops the running turn (unless it's just cancelling a pending d/f/F/g);
      // in insert mode it only switches to normal.
      if (mode === "normal") return void (!cancelled && working && onInterrupt())
      // Like vim, leaving insert mode steps back onto the last typed char (not past a line start).
      if (mode === "insert" && cursor > 0 && [...input][cursor - 1] !== "\n")
        update(() => {
          cursor--
        })
      return setMode("normal")
    }
    if (mode === "normal") {
      if (pending === "d") {
        pending = ""
        // dd: delete the cursor's line, landing on the start of the line that takes its place.
        // Other motions after d aren't supported yet, so they just cancel it.
        if (s === "d") update(deleteLine)
        // dw: delete to the start of the next word. Like vim, it stops at the end of the line
        // rather than joining the next one.
        if (s === "w") {
          const a = [...input]
          if (a[cursor] === undefined || a[cursor] === "\n") return
          let end = cursor
          const k = charClass(a[cursor])
          if (k !== 0) while (end < a.length && a[end] !== "\n" && charClass(a[end]) === k) end++
          while (end < a.length && a[end] !== "\n" && charClass(a[end]) === 0) end++
          update(() => {
            a.splice(cursor, end - cursor)
            if (
              (a[cursor] === undefined || a[cursor] === "\n") &&
              cursor > 0 &&
              a[cursor - 1] !== "\n"
            )
              cursor--
            input = a.join("")
          })
        }
        return
      }
      // f{char} / F{char}: jump to the next / previous occurrence of char on the current line.
      if (pending === "f" || pending === "F") {
        const back = pending === "F"
        pending = ""
        if (s === "\n" || s === "\r" || [...s].length !== 1) return
        lastFind = { char: s, back }
        return find(s, back)
      }
      // ;: repeat the last f/F in the same direction.
      if (s === ";") return void (lastFind && find(lastFind.char, lastFind.back))
      // gg / G: go to the first / last line of the input, on its first non-blank char.
      if (pending === "g" || s === "G") {
        const first = pending === "g"
        pending = ""
        if (first && s !== "g") return
        const a = [...input]
        let i = first ? 0 : a.lastIndexOf("\n") + 1
        while (a[i] === " " || a[i] === "\t") i++
        // An all-blank line has no non-blank char: stay on its last char, like vim.
        if ((a[i] === undefined || a[i] === "\n") && i > 0 && a[i - 1] !== "\n") i--
        if (i !== cursor)
          update(() => {
            cursor = i
          })
        return
      }
      if (s === "d" || s === "f" || s === "F" || s === "g") return void (pending = s)
      if (s === "i") return setMode("insert")
      // o / O: open a new line below / above the cursor's line and start typing on it.
      if (s === "o" || s === "O") {
        const a = [...input]
        let at = cursor
        if (s === "o") while (at < a.length && a[at] !== "\n") at++
        else while (at > 0 && a[at - 1] !== "\n") at--
        update(() => {
          a.splice(at, 0, "\n")
          input = a.join("")
          cursor = s === "o" ? at + 1 : at
        })
        return setMode("insert")
      }
      // D: delete from the cursor to the end of its line, landing on the new last char.
      if (s === "D") {
        const a = [...input]
        let end = cursor
        while (end < a.length && a[end] !== "\n") end++
        if (end === cursor) return
        return update(() => {
          a.splice(cursor, end - cursor)
          input = a.join("")
          if (cursor > 0 && a[cursor - 1] !== "\n") cursor--
        })
      }
      // x: delete the char under the cursor; if that was the line's last char, step back onto the new last one.
      if (s === "x") {
        const a = [...input]
        if (a[cursor] === undefined || a[cursor] === "\n") return
        return update(() => {
          a.splice(cursor, 1)
          if (
            (a[cursor] === undefined || a[cursor] === "\n") &&
            cursor > 0 &&
            a[cursor - 1] !== "\n"
          )
            cursor--
          input = a.join("")
        })
      }
      // b: back to the start of the previous word. Like vim, a word is a run of letters/digits/_
      // or a run of other non-blank chars; it crosses lines, and an empty line counts as a word.
      if (s === "b") {
        const a = [...input]
        const cls = charClass
        let i = Math.max(0, cursor - 1)
        while (i > 0 && cls(a[i]) === 0 && !(a[i] === "\n" && a[i - 1] === "\n")) i--
        if (cls(a[i]) !== 0) while (i > 0 && cls(a[i - 1]) === cls(a[i])) i--
        if (i !== cursor)
          update(() => {
            cursor = i
          })
        return
      }
      // a: insert after the char under the cursor (on an empty line there is none, so stay put).
      if (s === "a") {
        const c = [...input][cursor]
        if (c !== undefined && c !== "\n")
          update(() => {
            cursor++
          })
        return setMode("insert")
      }
      // j / k: move to the same column on the next / previous line (clamped to its last char).
      if (s === "j" || s === "k") {
        const lines = input.split("\n").map((l) => [...l].length)
        let li = 0
        let col = cursor
        while (li < lines.length - 1 && col > lines[li]!) col -= lines[li++]! + 1
        const to = li + (s === "j" ? 1 : -1)
        if (to < 0 || to >= lines.length) return
        const start = lines.slice(0, to).reduce((n, len) => n + len + 1, 0)
        const next = start + Math.min(col, Math.max(0, lines[to]! - 1))
        if (next !== cursor)
          update(() => {
            cursor = next
          })
        return
      }
      // h/l move within the current line; in normal mode the cursor stays on a char, never past the end.
      // $ jumps to the last char of the line.
      if (s === "h" || s === "l" || s === "$") {
        const a = [...input]
        let start = cursor
        while (start > 0 && a[start - 1] !== "\n") start--
        let end = cursor
        while (end < a.length && a[end] !== "\n") end++
        const last = Math.max(start, end - 1)
        const next =
          s === "h" ? Math.max(start, cursor - 1) : s === "l" ? Math.min(last, cursor + 1) : last
        if (next !== cursor)
          update(() => {
            cursor = next
          })
        return
      }
      if (s !== "\r") return
    }
    if (s === "\r") {
      const text = input.trim()
      if (!text) return
      const sent = expandImages(input).trim()
      update(() => {
        input = ""
        cursor = 0
        suggestion = ""
      })
      onSubmit(text, sent)
      return
    }
    if (s === "\x7f" || s === "\b") {
      if (cursor === 0) return
      return update(() => {
        const a = [...input]
        a.splice(--cursor, 1)
        input = a.join("")
      })
    }
    if (s !== "\n" && s < " ") return
    insertText(s)
  }

  function insertText(s: string, added: string[] = []) {
    update(() => {
      const a = [...input]
      const add = [...s]
      a.splice(cursor, 0, ...add)
      input = a.join("")
      cursor += add.length
    }, added)
  }

  // Bracketed paste: the terminal wraps pasted text in these markers, so its newlines go into
  // the input instead of acting as Enter. `paste` holds the text received so far, or null.
  const PASTE_START = "\x1b[200~"
  const PASTE_END = "\x1b[201~"
  let paste: string | null = null

  function onData(buf: Buffer) {
    let s = buf.toString("utf8")
    while (s) {
      if (paste !== null) {
        // A big paste can arrive over several chunks; wait for the end marker.
        const all = paste + s
        const end = all.indexOf(PASTE_END)
        if (end < 0) return void (paste = all)
        paste = null
        // Newlines arrive as \r; keep tabs and newlines, drop other control chars.
        const text = all
          .slice(0, end)
          .replace(/\r\n?/g, "\n")
          .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
        // Pasted image paths (e.g. a dragged-in screenshot) become [Image] tags.
        const img = pastedImages(text)
        if (img) insertText(img.text, img.paths)
        else if (text) insertText(text)
        s = all.slice(end + PASTE_END.length)
        continue
      }
      const start = s.indexOf(PASTE_START)
      keys(start < 0 ? s : s.slice(0, start))
      if (start < 0) return
      paste = ""
      s = s.slice(start + PASTE_START.length)
    }
  }

  // Map modified-key escape sequences to what key() understands.
  // Shift+Enter arrives as kitty CSI-u (ESC[13;2u), xterm modifyOtherKeys (ESC[27;2;13~),
  // or ESC+CR (terminals configured to send that); all become "\n".
  function decode(t: string): string | undefined {
    if (t === "\x1b\r" || t === "\x1b\n") return "\n"
    let cp: number, mod: string | undefined, m
    if ((m = t.match(/^\x1b\[(\d+)(?:;(\d+))?u$/))) [cp, mod] = [Number(m[1]), m[2]]
    else if ((m = t.match(/^\x1b\[27;(\d+);(\d+)~$/))) [cp, mod] = [Number(m[2]), m[1]]
    else return
    const mods = Number(mod ?? 1) - 1 // bit 1 shift, 2 alt, 4 ctrl
    if (cp === 13) return mods & 1 ? "\n" : "\r"
    // With kitty's disambiguate mode on, Ctrl+letter also comes as CSI-u; turn it back into a control char.
    if (mods & 4 && cp >= 97 && cp <= 122) return String.fromCharCode(cp & 0x1f)
    if (!mods) return String.fromCodePoint(cp)
  }

  // Typed input: split into keys and escape sequences.
  function keys(s: string) {
    const tokens = s.match(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b.?|[\s\S]/gu) ?? []
    for (const t of tokens) {
      if (t.startsWith("\x1b[<")) {
        mouse(t)
        continue
      }
      // Up/Down (also what the mouse wheel sends, via alternate scroll mode) scroll one row.
      const scroll = { "\x1b[A": -1, "\x1b[B": 1 }[t]
      if (scroll) {
        scrollBy(scroll)
        continue
      }
      // A lone ESC is the Escape key (kitty sends it as ESC[27u, which decode() handles).
      const k = t === "\x1b" ? t : t.startsWith("\x1b") ? decode(t) : t
      if (k) key(k)
    }
  }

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
  const restore = () => {
    if (stopped) return
    stopped = true
    out.write(
      `${ESC}0m${ESC}?2004l${ESC}?1006l${ESC}?1002l${ESC}?1007l${ESC}?1049l${ESC}<u${ESC}0 q`,
    ) // also restore the default cursor shape
  }
  // Leave the alternate screen even if lemur crashes.
  process.on("exit", restore)
  setMode("insert")
  render()
  out.on("resize", render)

  return {
    print,
    endLine,
    line,
    dim,
    tint,
    setStatus(text: string) {
      if (status !== text)
        update(() => {
          status = text
        })
    },
    setWorking(on: boolean) {
      if (working === on) return
      clearInterval(ticker)
      ticker = undefined
      if (on) {
        tick = 0
        // Only the rule's row changes each tick, so each frame rewrites just that row.
        ticker = setInterval(
          () =>
            update(() => {
              tick++
            }),
          120,
        )
        ticker.unref()
      }
      update(() => {
        working = on
      })
    },
    // Set the suggested next message; it shows whenever the input is empty.
    // Set the suggested rest of `forInput`; ignored if the input has changed since.
    setCompletion(forInput: string, text: string) {
      if (forInput !== input) return
      update(() => {
        completion = { for: forInput, text }
      })
    },
    setSuggestion(text: string) {
      if (suggestion === text) return
      update(() => {
        suggestion = text
      })
    },
    stop() {
      clearInterval(ticker)
      restore()
      process.stdin.off("data", onData)
      process.stdin.setRawMode(false)
      process.stdin.pause()
    },
  }
}
