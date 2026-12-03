import { ESC, isEscape, isReset, isStyle, TOKENS } from "./ansi"

// A piece of a line: an escape sequence (i = -1) or a visible char with its index in the line.
type Tok = { t: string; i: number }

const rowWidth = (r: Tok[]) => Bun.stringWidth(r.map((x) => x.t).join(""))

// Word-wrap one line (may contain ANSI codes) to `width` columns, breaking at spaces when
// possible. Wraps one column early so the cursor never sits in the terminal's pending-wrap state.
// `dropped` maps the index of each space swallowed by a break to the row it ended.
export function wrapRows(line: string, width: number) {
  const w = Math.max(1, width - 1)
  let n = 0
  const tokens = (line.match(TOKENS) ?? []).map((t): Tok => ({ t, i: isEscape(t) ? -1 : n++ }))
  const rows: Tok[][] = []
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
        dropped.set(tok.i, rows.length)
        rows.push(row)
        row = []
        col = 0
        lastSpace = -1
        continue
      }
      if (lastSpace >= 0) {
        dropped.set(row[lastSpace]!.i, rows.length)
        rows.push(row.slice(0, lastSpace))
        row = row.slice(lastSpace + 1)
        col = rowWidth(row)
      } else {
        rows.push(row)
        row = []
        col = 0
      }
      lastSpace = -1
    }
    row.push(tok)
    col += cw
    if (tok.t === " ") lastSpace = row.length - 1
  }
  rows.push(row)
  return { rows, dropped }
}

// Whether a background color is on after an SGR sequence, given whether it was before.
function bgAfter(sgr: string, on: boolean) {
  const p = sgr.slice(2, -1).split(";").map(Number)
  for (let i = 0; i < p.length; i++) {
    const n = p[i]!
    if (n === 0) on = false
    else if (n === 49) on = false
    else if (n === 48 || (n >= 40 && n <= 47) || (n >= 100 && n <= 107)) on = true
    // Skip the color arguments of 38/48/58 (5;n or 2;r;g;b).
    if (n === 38 || n === 48 || n === 58) i += p[i + 1] === 5 ? 2 : 4
  }
  return on
}

// Screen rows of one line, each drawable on its own: a row starts by re-applying the styles
// still active from the rows before it, and ends with ESC[K while a background is on so tints
// fill the row. (Not after the background is turned off: that ESC[K would erase over the tint.)
export function screenRows(line: string, width: number): string[] {
  let carry = ""
  let bg = false
  return wrapRows(line, width).rows.map((r) => {
    let s = carry
    for (const x of r) {
      s += x.t
      if (!isStyle(x.t)) continue
      carry = isReset(x.t) ? "" : carry + x.t
      bg = bgAfter(x.t, bg)
    }
    return bg ? s + `${ESC}K` : s
  })
}

// Screen [row, col] of char index `ci` within the wrapped line (ci may be the line's length).
export function locate(line: string, ci: number, width: number): [number, number] {
  const { rows, dropped } = wrapRows(line, width)
  const d = dropped.get(ci)
  if (d !== undefined) return [d, rowWidth(rows[d]!)]
  for (let r = 0; r < rows.length; r++) {
    const k = rows[r]!.findIndex((x) => x.i === ci)
    if (k >= 0) return [r, rowWidth(rows[r]!.slice(0, k))]
  }
  return [rows.length - 1, rowWidth(rows.at(-1)!)]
}
