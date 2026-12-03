// ANSI styling helpers. Styles end with their specific "off" code (not ESC[0m) so they nest,
// and a background tint around them survives.
export const ESC = "\x1b["

// One CSI escape sequence: a style, cursor move, mouse report, etc.
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/
const CSI_ALL = new RegExp(CSI.source, "g")
// Splits a string into CSI sequences and single chars.
export const TOKENS = new RegExp(`${CSI.source}|[\\s\\S]`, "gu")

export const isEscape = (t: string) => t.length > 1 && t.startsWith("\x1b")
export const isStyle = (t: string) => /^\x1b\[[0-9;]*m$/.test(t)
export const isReset = (t: string) => /^\x1b\[0?m$/.test(t)
export const strip = (s: string) => s.replace(CSI_ALL, "")

const sgr = (on: string, off: string) => (s: string) => `${ESC}${on}m${s}${ESC}${off}m`
export const bold = sgr("1", "22")
export const dim = sgr("2", "22")
export const italic = sgr("3", "23")
export const underline = sgr("4", "24")
export const strike = sgr("9", "29")
export const fg = (color: number) => sgr(`38;5;${color}`, "39")

// Background tint across the full row of each line: ESC[K erases to the end of the line using
// the current background. `color` is a 256-color palette number, or an exact "r;g;b" (some
// terminals mute the palette).
export function tint(s: string, color: number | string) {
  const bg = `${ESC}48;${typeof color === "number" ? `5;${color}` : `2;${color}`}m`
  return s
    .split("\n")
    .map((l) => `${bg}${l}${ESC}K${ESC}49m`)
    .join("\n")
}
