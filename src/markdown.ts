// Minimal line-oriented markdown → ANSI renderer for streamed text.
// Uses specific "off" codes (not ESC[0m) so styles nest and the tui's tint survives.
const ESC = "\x1b["
const sgr = (on: string, off: string) => (s: string) => `${ESC}${on}m${s}${ESC}${off}m`
const bold = sgr("1", "22")
const italic = sgr("3", "23")
const underline = sgr("4", "24")
const strike = sgr("9", "29")
const dim = sgr("2", "22")
const code = sgr("38;5;180", "39")
const heading = sgr("1;38;5;75", "22;39")

function emphasis(s: string) {
  return (
    s
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => `${underline(t)} ${dim(`(${u})`)}`)
      // ***x*** / ___x___ first, or the bold rule would take the inner pair and leave stray markers.
      .replace(/\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g, (_, t) => bold(italic(t)))
      .replace(/(?<!\w)___(?=\S)(.+?)(?<=\S)___(?!\w)/g, (_, t) => bold(italic(t)))
      .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, (_, t) => bold(t))
      .replace(/(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/g, (_, t) => bold(t))
      .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, (_, t) => strike(t))
      .replace(/(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/g, (_, t) => italic(t))
      .replace(/(?<![\w_])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\w_])/g, (_, t) => italic(t))
  )
}

// Swap code spans for placeholders so their contents aren't treated as emphasis,
// while emphasis can still span across them (e.g. **see `x`**).
function inline(s: string) {
  const spans: string[] = []
  const masked = s.replace(/`([^`]+)`/g, (_, c) => `${spans.push(c) - 1}`)
  return emphasis(masked).replace(/(\d+)/g, (_, i) => code(spans[Number(i)]!))
}

// Table rows start with "|"; a separator row has only cells like ---, :--, --: or :-:.
const isRow = (l: string) => /^\s*\|/.test(l)
const cellsOf = (l: string) =>
  l
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim())
const isSeparator = (cells: string[]) => cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c))

// Draw table rows with every column padded to its widest cell, so the pipes line up.
function table(lines: string[]) {
  const rows = lines.map(cellsOf)
  const sep = rows.find(isSeparator)
  const align = (sep ?? []).map((c) =>
    c.endsWith(":") ? (c.startsWith(":") ? "center" : "right") : "left",
  )
  const cells = rows.map((r) => (isSeparator(r) ? null : r.map(inline)))
  const cols = Math.max(...rows.map((r) => r.length))
  const widths = Array.from({ length: cols }, (_, i) =>
    Math.max(1, ...cells.map((r) => (r ? Bun.stringWidth(r[i] ?? "") : 0))),
  )
  const pad = (s: string, i: number) => {
    const gap = widths[i]! - Bun.stringWidth(s)
    const left = align[i] === "right" ? gap : align[i] === "center" ? Math.floor(gap / 2) : 0
    return " ".repeat(left) + s + " ".repeat(gap - left)
  }
  const bar = dim("|")
  return cells.map((r) =>
    r
      ? `${bar} ${widths.map((_, i) => pad(r[i] ?? "", i)).join(` ${bar} `)} ${bar}`
      : dim(`| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`),
  )
}

export function createMarkdown() {
  let inFence = false
  // Rows of the table being received; drawn once it ends, since column widths need every row.
  let rows: string[] = []

  function render(l: string): [string, boolean] {
    const fence = /^\s*(```|~~~)/.test(l)
    if (fence) return [dim(l), !inFence]
    if (inFence) return [code(l), inFence]
    let m
    if ((m = l.match(/^(#{1,6})\s+(.*)$/))) return [heading(m[2]!), inFence]
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l))
      return [dim("─".repeat(Math.min(40, process.stdout.columns || 80))), inFence]
    if ((m = l.match(/^(\s*)[-*+]\s+(.*)$/))) return [`${m[1]}• ${inline(m[2]!)}`, inFence]
    if ((m = l.match(/^(\s*)(\d+[.)])\s+(.*)$/)))
      return [`${m[1]}${dim(m[2]!)} ${inline(m[3]!)}`, inFence]
    // Quotes: one bar per level of nesting ("> > x" or ">> x").
    if ((m = l.match(/^((?:>\s?)+)(.*)$/))) {
      const depth = m[1]!.split(">").length - 1
      return [`${dim("│ ".repeat(depth))}${italic(inline(m[2]!))}`, inFence]
    }
    return [inline(l), inFence]
  }

  function flush() {
    const done = rows.length ? table(rows) : []
    rows = []
    return done
  }

  return {
    // A finished line: its rendered lines, which are none while a table is still coming in,
    // and the whole table once a line after it arrives.
    line(l: string): string[] {
      if (!inFence && isRow(l)) {
        rows.push(l)
        return []
      }
      const done = flush()
      const [s, next] = render(l)
      inFence = next
      return [...done, s]
    },
    // The table received so far, aligned, to show while it's still coming in.
    pending: () => (rows.length ? table(rows) : []),
    // End of the text: draw any table still being held.
    flush,
    // An in-progress line: render without committing state.
    peek(l: string) {
      return render(l)[0]
    },
    reset() {
      inFence = false
      rows = []
    },
  }
}

export type Markdown = ReturnType<typeof createMarkdown>
