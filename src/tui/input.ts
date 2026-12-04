// Turns raw terminal input into keys, pastes, mouse reports, and scrolls.

// Bracketed paste: the terminal wraps pasted text in these markers, so its newlines go into
// the input instead of acting as Enter.
const PASTE_START = "\x1b[200~"
const PASTE_END = "\x1b[201~"

// A CSI sequence, an ESC-prefixed key (e.g. Alt+Enter), or one char.
const KEY_TOKENS = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b.?|[\s\S]/gu

export type Mouse = { button: number; row: number; col: number; release: boolean }

type Handlers = {
  key: (k: string) => void
  paste: (text: string) => void
  mouse: (m: Mouse) => void
  scroll: (rows: number) => void
}

// Option+Enter, as decoded from kitty CSI-u or xterm modifyOtherKeys.
export const QUEUE = "\x1b\r"

// Map modified-key escape sequences to plain keys.
// Shift+Enter arrives as kitty CSI-u (ESC[13;2u), xterm modifyOtherKeys (ESC[27;2;13~),
// or ESC+CR (terminals configured to send that); all become "\n".
export function decode(t: string): string | undefined {
  if (t === "\x1b") return t // a lone ESC is the Escape key
  if (t === "\x1b\r" || t === "\x1b\n") return "\n"
  let cp: number, mod: string | undefined, m
  if ((m = t.match(/^\x1b\[(\d+)(?:;(\d+))?u$/))) [cp, mod] = [Number(m[1]), m[2]]
  else if ((m = t.match(/^\x1b\[27;(\d+);(\d+)~$/))) [cp, mod] = [Number(m[2]), m[1]]
  else return
  const mods = Number(mod ?? 1) - 1 // bit 1 shift, 2 alt, 4 ctrl
  if (cp === 13) return mods & 1 ? "\n" : mods & 2 ? QUEUE : "\r"
  // With kitty's disambiguate mode on, Ctrl+letter also comes as CSI-u; turn it back into a control char.
  if (mods & 4 && cp >= 97 && cp <= 122) return String.fromCharCode(cp & 0x1f)
  if (!mods) return String.fromCodePoint(cp)
}

// An SGR mouse report: ESC[<button;col;row then M (press/drag) or m (release).
function parseMouse(t: string): Mouse | undefined {
  const m = t.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/)
  if (!m) return
  return {
    button: Number(m[1]) & ~28, // drop the shift/alt/ctrl bits
    row: Number(m[3]) - 1,
    col: Number(m[2]) - 1,
    release: m[4] === "m",
  }
}

export function createInput(on: Handlers) {
  // Pasted text received so far while a paste is coming in over several chunks, or null.
  let paste: string | null = null

  function keys(s: string) {
    for (const t of s.match(KEY_TOKENS) ?? []) {
      if (t.startsWith("\x1b[<")) {
        const m = parseMouse(t)
        if (m) on.mouse(m)
        continue
      }
      // Up/Down (also what the wheel sends via alternate scroll mode) scroll one row.
      if (t === "\x1b[A" || t === "\x1b[B") {
        on.scroll(t === "\x1b[A" ? -1 : 1)
        continue
      }
      const k = t.startsWith("\x1b") ? decode(t) : t
      if (k) on.key(k)
    }
  }

  return function onData(buf: Buffer) {
    let s = buf.toString("utf8")
    while (s) {
      if (paste !== null) {
        const all = paste + s
        const end = all.indexOf(PASTE_END)
        if (end < 0) return void (paste = all)
        paste = null
        // Newlines arrive as \r; keep tabs and newlines, drop other control chars.
        const text = all
          .slice(0, end)
          .replace(/\r\n?/g, "\n")
          .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
        if (text) on.paste(text)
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
}
