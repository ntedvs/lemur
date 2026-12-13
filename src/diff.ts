import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { diffWords } from "diff"
import { dim, ESC, tint } from "./tui/ansi"

// One diff row: an unchanged, removed, or added line with its line number, or a gap between edits.
export type Row = { op: " " | "-" | "+"; n?: number; text: string } | { op: "..." }

type Edit = { old: string; new: string }

const CONTEXT = 2
const MAX_ROWS = 40
const REMOVED_BG = "70;28;32"
const ADDED_BG = "28;62;36"
const REMOVED_WORD_BG = "125;42;50"
const ADDED_WORD_BG = "42;112;58"

function read(path: string) {
  try {
    return readFileSync(resolve(path), "utf8")
  } catch {
    return undefined
  }
}

// Index of `sub` in `s` if it appears exactly once, else -1.
function once(s: string, sub: string) {
  if (!sub) return -1
  const i = s.indexOf(sub)
  return i !== -1 && s.indexOf(sub, i + 1) === -1 ? i : -1
}

// The file's text before the edits: the file as is if they still apply, else with them undone.
function before(file: string, edits: Edit[]) {
  let t = file
  let applies = true
  for (const e of edits) {
    const i = once(t, e.old)
    if (i < 0) {
      applies = false
      break
    }
    t = t.slice(0, i) + e.new + t.slice(i + e.old.length)
  }
  if (applies) return file
  t = file
  for (const e of [...edits].reverse()) {
    const i = once(t, e.new)
    if (i < 0) return undefined
    t = t.slice(0, i) + e.old + t.slice(i + e.new.length)
  }
  return t
}

// Rows for one edit applied at index `i` of `t`, with nearby unchanged lines when `numbered`.
function hunk(t: string, i: number, e: Edit, numbered: boolean): Row[] {
  const lineStart = t.lastIndexOf("\n", i - 1) + 1
  const end = i + e.old.length
  const lineEnd = t.indexOf("\n", end) === -1 ? t.length : t.indexOf("\n", end)
  const a = t.slice(lineStart, lineEnd).split("\n")
  const b = (t.slice(lineStart, i) + e.new + t.slice(end, lineEnd)).split("\n")
  let s = 0
  while (s < a.length && s < b.length && a[s] === b[s]) s++
  let k = 0
  while (k < a.length - s && k < b.length - s && a[a.length - 1 - k] === b[b.length - 1 - k]) k++
  const removed = a.slice(s, a.length - k)
  const added = b.slice(s, b.length - k)
  if (!removed.length && !added.length) return []
  const lines = t.split("\n")
  if (t.endsWith("\n")) lines.pop()
  const first = t.slice(0, lineStart).split("\n").length - 1 + s
  const n = (x: number) => (numbered ? x + 1 : undefined)
  const rows: Row[] = []
  if (numbered)
    for (let j = Math.max(0, first - CONTEXT); j < first; j++)
      rows.push({ op: " ", n: j + 1, text: lines[j]! })
  removed.forEach((text, j) => rows.push({ op: "-", n: n(first + j), text }))
  added.forEach((text, j) => rows.push({ op: "+", n: n(first + j), text }))
  if (numbered) {
    const after = first + removed.length
    for (let j = after; j < Math.min(lines.length, after + CONTEXT); j++)
      rows.push({ op: " ", n: first + added.length + (j - after) + 1, text: lines[j]! })
  }
  return rows
}

// A write call's changes as rows, located in the file when it can be found.
export function writeRows(input: Record<string, unknown>): Row[] {
  const edits: Edit[] = [
    ...(input.old_text !== undefined ? [input] : []),
    ...(Array.isArray(input.edits) ? input.edits : []),
  ].map((e) => ({ old: String(e.old_text ?? ""), new: String(e.new_text ?? "") }))
  if (!edits.length) {
    if (typeof input.content !== "string") return []
    return input.content
      .replace(/\n$/, "")
      .split("\n")
      .map((text, j) => ({ op: "+", n: j + 1, text }))
  }
  const file = typeof input.path === "string" ? read(input.path) : undefined
  let t = file === undefined ? undefined : before(file, edits)
  const rows: Row[] = []
  for (const e of edits) {
    const i = t === undefined ? -1 : once(t, e.old)
    const h = i < 0 ? hunk(e.old, 0, e, false) : hunk(t!, i, e, true)
    if (i >= 0) t = t!.slice(0, i) + e.new + t!.slice(i + e.old.length)
    const change = h.find((r) => r.op !== " ")
    const changeN = change && "n" in change ? change.n : undefined
    while (
      changeN &&
      rows.at(-1)?.op === " " &&
      ((rows.at(-1) as { n?: number }).n ?? 0) >= changeN
    )
      rows.pop()
    const last = rows.at(-1)
    const lastN = last && "n" in last ? (last.n ?? 0) : 0
    const firstN = h[0] && "n" in h[0] ? (h[0].n ?? 0) : 0
    if (h.length && rows.length) {
      if (lastN && firstN && firstN <= lastN + 1)
        while (h[0]?.op === " " && (h[0].n ?? 0) <= lastN) h.shift()
      else rows.push({ op: "..." })
    }
    rows.push(...h)
  }
  return rows
}

// Removed and added text with the changed words on a stronger background.
function words(a: string, b: string): [string, string] {
  const parts = diffWords(a, b)
  if (!parts.some((p) => !p.added && !p.removed && p.value.trim())) return [a, b]
  const mark = (s: string, word: string, line: string) =>
    `${ESC}48;2;${word}m${s}${ESC}48;2;${line}m`
  let x = ""
  let y = ""
  for (const p of parts) {
    if (p.removed) x += mark(p.value, REMOVED_WORD_BG, REMOVED_BG)
    else if (p.added) y += mark(p.value, ADDED_WORD_BG, ADDED_BG)
    else {
      x += p.value
      y += p.value
    }
  }
  return [x, y]
}

// Rows as tinted lines. `bg` is the surrounding block's background, used for unchanged lines.
export function renderDiff(rows: Row[], bg: number | string) {
  const shown = rows.slice(0, MAX_ROWS)
  const text = shown.map((r) => ("text" in r ? r.text.replaceAll("\t", "  ") : ""))
  for (let i = 0; i < shown.length;) {
    let r = i
    while (shown[r]?.op === "-") r++
    let a = r
    while (shown[a]?.op === "+") a++
    if (r - i > 0 && r - i === a - r)
      for (let j = 0; j < r - i; j++) [text[i + j], text[r + j]] = words(text[i + j]!, text[r + j]!)
    i = Math.max(a, i + 1)
  }
  const out = shown.map((r, i) => {
    if (r.op === "...") return tint(dim("..."), bg)
    if (r.op === " ") return tint(dim(text[i]!), bg)
    return tint(text[i]!, r.op === "-" ? REMOVED_BG : ADDED_BG)
  })
  if (rows.length > MAX_ROWS) out.push(tint(dim(`${rows.length - MAX_ROWS} more lines`), bg))
  return out.join("\n")
}
