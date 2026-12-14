import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Inline images through the Kitty graphics protocol's Unicode placeholders: the image is sent to
// the terminal once, then drawn by ordinary text cells (U+10EEEE plus row and column diacritics,
// colored with the image's id), so it scrolls, diffs and redraws like any other output row.

const DIACRITICS = (
  "0305 030D 030E 0310 0312 033D 033E 033F 0346 034A 034B 034C 0350 0351 0352 0357 035B 0363 " +
  "0364 0365 0366 0367 0368 0369 036A 036B 036C 036D 036E 036F 0483 0484 0485 0486 0487 0592 " +
  "0593 0594 0595 0597 0598 0599 059C 059D 059E 059F 05A0 05A1 05A8 05A9 05AB 05AC 05AF 05C4 " +
  "0610 0611 0612 0613 0614 0615 0616 0617 0657 0658 0659 065A 065B 065D 065E 06D6 06D7 06D8 " +
  "06D9 06DA 06DB 06DC 06DF 06E0 06E1 06E2 06E4 06E7 06E8 06EB 06EC 0730 0732 0733 0735 0736 " +
  "073A 073D 073F 0740 0741 0743 0745 0747 0749 074A"
)
  .split(" ")
  .map((h) => String.fromCodePoint(parseInt(h, 16)))

const PLACEHOLDER = "\u{10EEEE}"
const MAX_COLS = 80
const MAX_ROWS = 30
const MAX_PNG_BYTES = 2 * 1024 * 1024

const env = process.env
export const imagesSupported = () =>
  env.LEMUR_IMAGES === "1" ||
  (env.LEMUR_IMAGES !== "0" &&
    (["rex", "ghostty", "kitty"].includes(env.TERM_PROGRAM?.toLowerCase() ?? "") ||
      /kitty|ghostty/.test(env.TERM ?? "")))

let nextId = 1 + Math.floor(Math.random() * 0xfff000)

// PNG bytes for an image file: as is when it's a small PNG, else converted (and shrunk) by sips.
function pngBytes(path: string): Buffer | undefined {
  const isPng = /\.png$/i.test(path)
  if (isPng && statSync(path).size <= MAX_PNG_BYTES) return readFileSync(path)
  const out = join(tmpdir(), `lemur-show-${process.pid}-${Date.now()}.png`)
  const r = spawnSync("sips", ["-s", "format", "png", "-Z", "1600", path, "--out", out], {
    stdio: "ignore",
  })
  if (r.status === 0 && existsSync(out)) return readFileSync(out)
  return isPng ? readFileSync(path) : undefined
}

// Send the image to the terminal and return the rows that draw it, at most `maxCols` wide;
// undefined when it can't be shown.
export function imageRows(path: string, maxCols: number): string[] | undefined {
  if (!imagesSupported() || !existsSync(path)) return
  let png: Buffer | undefined
  try {
    png = pngBytes(path)
  } catch {
    return
  }
  if (!png || png.toString("ascii", 1, 4) !== "PNG") return
  const w = png.readUInt32BE(16)
  const h = png.readUInt32BE(20)
  if (!w || !h) return
  // Cells are about twice as tall as wide; assume 8x16 pixels.
  let cols = Math.max(1, Math.min(maxCols, MAX_COLS, Math.ceil(w / 8)))
  let rows = Math.max(1, Math.round((cols * h) / w / 2))
  if (rows > MAX_ROWS) {
    rows = MAX_ROWS
    cols = Math.max(1, Math.min(cols, Math.round((rows * 2 * w) / h)))
  }
  const id = (nextId++ % 0xffffff) + 1

  const data = png.toString("base64")
  let s = ""
  for (let i = 0; i < data.length; i += 4096) {
    const more = i + 4096 < data.length ? 1 : 0
    const head = i === 0 ? `a=T,U=1,f=100,i=${id},c=${cols},r=${rows},q=2,m=${more}` : `m=${more}`
    s += `\x1b_G${head};${data.slice(i, i + 4096)}\x1b\\`
  }
  process.stdout.write(s)

  const color = `\x1b[38;2;${(id >> 16) & 255};${(id >> 8) & 255};${id & 255}m`
  return Array.from(
    { length: rows },
    (_, r) =>
      color +
      Array.from({ length: cols }, (_, c) => PLACEHOLDER + DIACRITICS[r] + DIACRITICS[c]).join("") +
      "\x1b[39m",
  )
}
