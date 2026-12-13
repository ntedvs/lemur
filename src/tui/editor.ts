import { remapImages, replaceTags, type Attached } from "../images"

// The message input: text plus a cursor, edited with vim-style modes. "insert" types text;
// "normal" takes motions and edits (h j k l b 0 ^ $ gg G f F ; a i o O x D dd dw dt df u Ctrl-R).
export type Mode = "insert" | "normal"

// Like vim, a word is a run of letters/digits/_ or a run of other non-blank chars:
// 0 = blank, 1 = word char, 2 = other.
export const charClass = (c = "") => (/\s/.test(c) ? 0 : /[\p{L}\p{N}_]/u.test(c) ? 1 : 2)

// Helpers over the text as code points (`a`), where the cursor is an index.
const isEol = (a: string[], i: number) => a[i] === undefined || a[i] === "\n"
function lineStart(a: string[], i: number) {
  while (i > 0 && a[i - 1] !== "\n") i--
  return i
}
function lineEnd(a: string[], i: number) {
  while (i < a.length && a[i] !== "\n") i++
  return i
}
// In normal mode the cursor sits on a char: past the end of a non-empty line, step back onto it.
const onChar = (a: string[], i: number) => (isEol(a, i) && i > 0 && a[i - 1] !== "\n" ? i - 1 : i)

export function createEditor() {
  let text = ""
  // Index into the text's code points.
  let cursor = 0
  let mode: Mode = "insert"
  // An operator waiting for its next key (e.g. the first `d` of `dd`, or `dt` before its char).
  let pending = ""
  // The last f/F search, for ; to repeat.
  let lastFind: { char: string; back: boolean } | undefined
  let images: Attached = []

  // Undo: the state before each change, newest last; redo: the states undone, until a new change.
  // Like vim, everything typed in one visit to insert mode is one change, so `insertStart` holds
  // the state from when it began.
  type Snap = { text: string; cursor: number; images: Attached }
  const snap = (): Snap => ({ text, cursor, images })
  let undos: Snap[] = []
  let redos: Snap[] = []
  let insertStart: Snap | undefined = snap()

  function record(before: Snap) {
    undos.push(before)
    redos = []
  }

  function resetHistory() {
    undos = []
    redos = []
  }

  // u / Ctrl-R: step back / forward through the changes.
  function step(from: Snap[], to: Snap[]) {
    const s = from.pop()
    if (!s) return
    to.push(snap())
    text = s.text
    images = s.images
    const a = [...text]
    cursor = onChar(a, Math.min(s.cursor, a.length))
  }

  function set(next: string, at: number, added?: string[]) {
    images = remapImages(text, next, images, added)
    text = next
    cursor = at
  }

  // The cursor's line and its column within it.
  function position() {
    const lines = text.split("\n").map((l) => [...l].length)
    let line = 0
    let col = cursor
    while (line < lines.length - 1 && col > lines[line]!) col -= lines[line++]! + 1
    return { lines, line, col }
  }

  function insert(s: string, added?: string[]) {
    const a = [...text]
    const add = [...s]
    a.splice(cursor, 0, ...add)
    set(a.join(""), cursor + add.length, added)
  }

  // Escape: leave insert mode, or cancel a pending operator. Returns true when it did neither,
  // which asks to interrupt the running turn.
  function escape() {
    const cancelled = pending
    pending = ""
    if (mode === "normal") return !cancelled
    if (insertStart && insertStart.text !== text) record(insertStart)
    insertStart = undefined
    // Like vim, leaving insert mode steps back onto the last typed char (not past a line start).
    if (cursor > 0 && [...text][cursor - 1] !== "\n") cursor--
    mode = "normal"
    return false
  }

  function insertKey(k: string) {
    if (k === "\x7f" || k === "\b") {
      if (cursor === 0) return
      const a = [...text]
      a.splice(cursor - 1, 1)
      return set(a.join(""), cursor - 1)
    }
    if (k === "\n" || k >= " ") insert(k)
  }

  // The index of the next / previous `char` on the cursor's line, or -1 if there's none.
  function findIndex(a: string[], char: string, back: boolean) {
    let i = cursor
    do i += back ? -1 : 1
    while (i >= 0 && i < a.length && a[i] !== "\n" && a[i] !== char)
    return a[i] === char ? i : -1
  }

  function find(a: string[], { char, back }: { char: string; back: boolean }) {
    const i = findIndex(a, char, back)
    if (i >= 0) cursor = i
  }

  // gg / G: the first non-blank char of the line starting at i.
  function firstNonBlank(a: string[], i: number) {
    while (a[i] === " " || a[i] === "\t") i++
    // An all-blank line has none: stay on its last char, like vim.
    return onChar(a, i)
  }

  // A normal-mode key, saving the state before it for undo when it changes the text. One that
  // enters insert mode (o, O) starts the insert's change instead, so both undo together.
  function normalKey(k: string) {
    if (k === "u" && !pending) return step(undos, redos)
    if (k === "\x12" && !pending) return step(redos, undos)
    const before = snap()
    normalCommand(k)
    if (mode === "insert") insertStart = before
    else if (text !== before.text) record(before)
  }

  function normalCommand(k: string) {
    const a = [...text]
    const op = pending
    pending = ""
    // dt / df {char}: delete up to / through the next char on the line.
    if (op === "dt" || op === "df") {
      if (k === "\n" || k === "\r" || [...k].length !== 1) return
      const i = findIndex(a, k, false)
      if (i < 0) return
      a.splice(cursor, (op === "dt" ? i : i + 1) - cursor)
      return set(a.join(""), onChar(a, cursor))
    }
    if (op === "d") {
      // d with t / f waits for the char to delete to.
      if (k === "t" || k === "f") {
        pending = "d" + k
        return
      }
      // dd: delete the cursor's line, landing on the start of the line that takes its place.
      if (k === "d") {
        const lines = text.split("\n")
        const { line } = position()
        lines.splice(line, 1)
        if (!lines.length) lines.push("")
        const li = Math.min(line, lines.length - 1)
        set(
          lines.join("\n"),
          lines.slice(0, li).reduce((n, l) => n + [...l].length + 1, 0),
        )
      }
      // dw: delete to the start of the next word. Like vim, it stops at the end of the line
      // rather than joining the next one.
      if (k === "w" && !isEol(a, cursor)) {
        let end = cursor
        const cls = charClass(a[cursor])
        if (cls !== 0) while (!isEol(a, end) && charClass(a[end]) === cls) end++
        while (!isEol(a, end) && charClass(a[end]) === 0) end++
        a.splice(cursor, end - cursor)
        set(a.join(""), onChar(a, cursor))
      }
      // Other motions after d aren't supported, so they just cancel it.
      return
    }
    // f{char} / F{char}: jump to the next / previous occurrence of char on the current line.
    if (op === "f" || op === "F") {
      if (k === "\n" || k === "\r" || [...k].length !== 1) return
      lastFind = { char: k, back: op === "F" }
      return find(a, lastFind)
    }
    if (op === "g") {
      if (k === "g") cursor = firstNonBlank(a, 0)
      return
    }
    switch (k) {
      case "d":
      case "f":
      case "F":
      case "g":
        pending = k
        return
      case ";":
        if (lastFind) find(a, lastFind)
        return
      case "G":
        cursor = firstNonBlank(a, a.lastIndexOf("\n") + 1)
        return
      case "0":
        cursor = lineStart(a, cursor)
        return
      case "^":
        cursor = firstNonBlank(a, lineStart(a, cursor))
        return
      case "i":
        mode = "insert"
        return
      // a: insert after the char under the cursor (an empty line has none, so stay put).
      case "a":
        if (!isEol(a, cursor)) cursor++
        mode = "insert"
        return
      // o / O: open a new line below / above the cursor's line and start typing on it.
      case "o":
      case "O": {
        const at = k === "o" ? lineEnd(a, cursor) : lineStart(a, cursor)
        a.splice(at, 0, "\n")
        set(a.join(""), k === "o" ? at + 1 : at)
        mode = "insert"
        return
      }
      // D: delete from the cursor to the end of its line, landing on the new last char.
      case "D": {
        const end = lineEnd(a, cursor)
        if (end === cursor) return
        a.splice(cursor, end - cursor)
        return set(a.join(""), onChar(a, cursor))
      }
      // x: delete the char under the cursor, stepping back if it was the line's last.
      case "x":
        if (isEol(a, cursor)) return
        a.splice(cursor, 1)
        return set(a.join(""), onChar(a, cursor))
      // b: back to the start of the previous word. It crosses lines, and an empty line counts as a word.
      case "b": {
        let i = Math.max(0, cursor - 1)
        while (i > 0 && charClass(a[i]) === 0 && !(a[i] === "\n" && a[i - 1] === "\n")) i--
        if (charClass(a[i]) !== 0) while (i > 0 && charClass(a[i - 1]) === charClass(a[i])) i--
        cursor = i
        return
      }
      // j / k: the same column on the next / previous line, clamped to its last char.
      case "j":
      case "k": {
        const { lines, line, col } = position()
        const to = line + (k === "j" ? 1 : -1)
        if (to < 0 || to >= lines.length) return
        const start = lines.slice(0, to).reduce((n, len) => n + len + 1, 0)
        cursor = start + Math.min(col, Math.max(0, lines[to]! - 1))
        return
      }
      // h / l: move within the line, staying on a char. $: the line's last char.
      case "h":
      case "l":
      case "$": {
        const start = lineStart(a, cursor)
        const last = Math.max(start, lineEnd(a, cursor) - 1)
        cursor =
          k === "h" ? Math.max(start, cursor - 1) : k === "l" ? Math.min(last, cursor + 1) : last
        return
      }
    }
  }

  return {
    get text() {
      return text
    },
    get cursor() {
      return cursor
    },
    get mode() {
      return mode
    },
    get images() {
      return images
    },
    // Handle one key. Returns true when Escape in normal mode asks to interrupt the running turn.
    key(k: string): boolean {
      if (k === "\x1b") return escape()
      if (mode === "insert") insertKey(k)
      else normalKey(k)
      return false
    },
    // Insert at the cursor; `added` are the images for new tags in `s`. In normal mode (a paste)
    // it's a change of its own for undo.
    insert(s: string, added?: string[]) {
      if (mode === "normal") record(snap())
      insert(s, added)
    },
    // Replace everything, with the cursor at the end, ready to keep typing; `imgs` are the
    // images for the tags in `s`.
    replace(s: string, imgs: Attached = []) {
      text = s
      images = imgs
      cursor = [...s].length
      mode = "insert"
      resetHistory()
      insertStart = snap()
    },
    // Take the message to send, clearing the input: `text` as typed (shown in the conversation)
    // `sent` with image tags expanded to their paths, and the images of the tags in `text`.
    // Undefined when there's nothing to send.
    submit() {
      const typed = text.trim()
      if (!typed) return
      const sent = replaceTags(text, images, (p) => `[Image: ${p}]`).trim()
      const imgs = images
      set("", 0)
      resetHistory()
      insertStart = mode === "insert" ? snap() : undefined
      return { text: typed, sent, images: imgs }
    },
  }
}

export type Editor = ReturnType<typeof createEditor>
