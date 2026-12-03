import { ESC, isEscape, isStyle, strip, TOKENS } from "./ansi"
import { charClass } from "./editor"

// A screen [row, col], 0-based.
export type Cell = [number, number]

// Reverse-video the cells [from, to) of a drawn row, keeping its own styles.
export function highlight(row: string, from: number, to: number) {
  let col = 0
  let on = false
  let s = ""
  for (const t of row.match(TOKENS) ?? []) {
    if (isEscape(t)) {
      s += t
      // A style change (e.g. a reset) could drop the reverse, so re-apply it.
      if (on && isStyle(t)) s += `${ESC}7m`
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
export function cells(row: string, from: number, to: number) {
  let col = 0
  let s = ""
  for (const ch of strip(row)) {
    if (col >= from && col < to) s += ch
    col += Bun.stringWidth(ch)
  }
  return s
}

// The [first, last] cells of the word at cell `col` of a drawn row, or null on a blank.
export function wordAt(row: string, col: number): [number, number] | null {
  const chars: { ch: string; col: number; w: number }[] = []
  let c = 0
  for (const ch of strip(row)) {
    const w = Math.max(1, Bun.stringWidth(ch))
    chars.push({ ch, col: c, w })
    c += w
  }
  const k = chars.findIndex((x) => col >= x.col && col < x.col + x.w)
  if (k < 0) return null
  const kind = charClass(chars[k]!.ch)
  if (kind === 0) return null
  let i = k
  let j = k
  while (i > 0 && charClass(chars[i - 1]!.ch) === kind) i--
  while (j < chars.length - 1 && charClass(chars[j + 1]!.ch) === kind) j++
  return [chars[i]!.col, chars[j]!.col + chars[j]!.w - 1]
}

// Put text on the system clipboard: pbcopy on macOS, else OSC 52 (handled by the terminal).
export function copy(text: string) {
  if (process.platform === "darwin") {
    const p = Bun.spawn(["pbcopy"], { stdin: "pipe" })
    p.stdin.write(text)
    p.stdin.end()
  } else process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`)
}

const DOUBLE_CLICK_MS = 400

// Mouse selection: press and drag to select, release to copy. Double-click selects a word and
// triple-click a line. Nothing is highlighted (or copied) until it's `shown`: once a drag leaves
// the pressed cell, or right away for a word or line, which also ignore drags.
export function createSelection() {
  // `top` is the output row the view was frozen at when the selection began.
  let sel: { a: Cell; b: Cell; top: number; shown: boolean; fixed: boolean } | null = null
  // The last click and how many came in a row on the same cell.
  let lastClick: { at: Cell; time: number; count: number } | null = null

  // The selection's ends in reading order.
  const range = (s: { a: Cell; b: Cell }): [Cell, Cell] =>
    s.a[0] < s.b[0] || (s.a[0] === s.b[0] && s.a[1] <= s.b[1]) ? [s.a, s.b] : [s.b, s.a]

  // Call `each(row, from, to)` for each selected row's span of cells [from, to).
  function spans(each: (row: number, from: number, to: number) => void) {
    if (!sel?.shown) return
    const [[r0, c0], [r1, c1]] = range(sel)
    for (let r = r0; r <= r1; r++) each(r, r === r0 ? c0 : 0, r === r1 ? c1 + 1 : Infinity)
  }

  return {
    // The output row the view is frozen at, while selecting.
    get top() {
      return sel?.top
    },
    // Highlight the selection in a drawn frame (in place).
    paint(frame: string[]) {
      spans((r, from, to) => {
        if (r < frame.length) frame[r] = highlight(frame[r]!, from, to)
      })
    },
    // The left button went down on `at`, where `row` is drawn and the view starts at output row `top`.
    press(at: Cell, row: string, top: number) {
      const now = Date.now()
      const again =
        !!lastClick &&
        now - lastClick.time < DOUBLE_CLICK_MS &&
        lastClick.at[0] === at[0] &&
        lastClick.at[1] === at[1]
      // A fourth click starts over as a single click.
      const count = again ? (lastClick!.count % 3) + 1 : 1
      lastClick = { at, time: now, count }
      const len = Bun.stringWidth(cells(row, 0, Infinity).trimEnd())
      const span = count === 2 ? wordAt(row, at[1]) : count === 3 && len ? [0, len - 1] : null
      sel = span
        ? { a: [at[0], span[0]!], b: [at[0], span[1]!], top, shown: true, fixed: true }
        : { a: at, b: at, top, shown: false, fixed: false }
    },
    // Dragged to `at`; returns whether the selection changed.
    drag(at: Cell) {
      if (!sel || sel.fixed) return false
      if (!sel.shown && at[0] === sel.a[0] && at[1] === sel.a[1]) return false
      sel.b = at
      sel.shown = true
      return true
    },
    // Released: end the selection and return its text from the drawn `frame` ("" for a plain click).
    release(frame: string[]) {
      const rows: string[] = []
      spans((r, from, to) => rows.push(cells(frame[r] ?? "", from, to).trimEnd()))
      const active = !!sel
      sel = null
      return { active, text: rows.join("\n") }
    },
  }
}
