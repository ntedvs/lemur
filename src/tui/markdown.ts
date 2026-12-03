// Minimal line-oriented markdown → ANSI renderer for streamed text.
import { bold, dim, fg, italic, strike, underline } from "./ansi"

const code = fg(180)
const heading = (s: string) => bold(fg(75)(s))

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

// Swap code spans for placeholders (wrapped in private-use chars) so their contents aren't
// treated as emphasis, while emphasis can still span across them (e.g. **see `x`**).
function inline(s: string) {
  const spans: string[] = []
  const masked = s.replace(/`([^`]+)`/g, (_, c) => `${spans.push(c) - 1}`)
  return emphasis(masked).replace(/(\d+)/g, (_, i) => code(spans[Number(i)]!))
}

const isFence = (l: string) => /^\s*(```|~~~)/.test(l)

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

  function render(l: string) {
    if (isFence(l)) return dim(l)
    if (inFence) return code(l)
    let m
    if ((m = l.match(/^(#{1,6})\s+(.*)$/))) return heading(m[2]!)
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l))
      return dim("─".repeat(Math.min(40, process.stdout.columns || 80)))
    if ((m = l.match(/^(\s*)[-*+]\s+(.*)$/))) return `${m[1]}• ${inline(m[2]!)}`
    if ((m = l.match(/^(\s*)(\d+[.)])\s+(.*)$/))) return `${m[1]}${dim(m[2]!)} ${inline(m[3]!)}`
    // Quotes: one bar per level of nesting ("> > x" or ">> x").
    if ((m = l.match(/^((?:>\s?)+)(.*)$/))) {
      const depth = m[1]!.split(">").length - 1
      return `${dim("│ ".repeat(depth))}${italic(inline(m[2]!))}`
    }
    return inline(l)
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
      const s = render(l)
      if (isFence(l)) inFence = !inFence
      return [...done, s]
    },
    // The table received so far, aligned, to show while it's still coming in.
    pending: () => (rows.length ? table(rows) : []),
    // End of the text: draw any table still being held.
    flush,
    // An in-progress line: render without committing state.
    peek: render,
    reset() {
      inFence = false
      rows = []
    },
  }
}

export type Markdown = ReturnType<typeof createMarkdown>
