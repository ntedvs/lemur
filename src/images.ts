import { copyFileSync, mkdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename } from "node:path"
import { DATA_DIR } from "./session"

// What a pasted image path turns into in the input; on send it becomes `[Image: <path>]`.
export const TAG = "[Image]"

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i
const DIR = `${DATA_DIR}/images`

// A pasted path as the terminal sent it ('quoted', "quoted", or with backslash-escaped spaces) → real path.
function unescape(token: string) {
  const p = /^(['"]).*\1$/.test(token) ? token.slice(1, -1) : token.replace(/\\(.)/g, "$1")
  return p.startsWith("~/") ? homedir() + p.slice(1) : p
}

function isImageFile(p: string) {
  try {
    return IMAGE_EXT.test(p) && statSync(p).isFile()
  } catch {
    return false
  }
}

// If a paste is only image paths (one or several dragged-in files), copy each image to
// lemur's images folder (screenshot temp files vanish quickly) and return a tag per image plus the
// copies' paths. Anything else returns undefined and is pasted as-is.
export function pastedImages(text: string): { text: string; paths: string[] } | undefined {
  const tokens = text.trim().match(/'[^']*'|"[^"]*"|(?:\\.|\S)+/g)
  if (!tokens) return
  const files = tokens.map(unescape)
  if (!files.every(isImageFile)) return
  try {
    mkdirSync(DIR, { recursive: true })
    const paths = files.map((f) => {
      const dest = `${DIR}/${Date.now()}-${basename(f)}`
      copyFileSync(f, dest)
      return dest
    })
    // Keep a trailing space (terminals add one after a drop) so typing continues naturally.
    return { text: files.map(() => TAG).join(" ") + (/\s$/.test(text) ? " " : ""), paths }
  } catch {
    return
  }
}

// The image behind each tag in a text, in order; null for a tag typed by hand.
export type Attached = (string | null)[]

// Start index of each tag in s.
function tagsIn(s: string) {
  const at: number[] = []
  for (let i = s.indexOf(TAG); i >= 0; i = s.indexOf(TAG, i + TAG.length)) at.push(i)
  return at
}

// The images of `after`, an edit of `before`: tags before and after the changed span keep theirs,
// tags the edit touched are dropped, and new tags in it take `added` in order.
export function remapImages(
  before: string,
  after: string,
  images: Attached,
  added: string[] = [],
): Attached {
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
  const fresh = [...added]
  return tagsIn(after).map((at) =>
    at + TAG.length <= pre
      ? (head.shift()?.image ?? null)
      : at >= after.length - suf
        ? (tail.shift()?.image ?? null)
        : (fresh.shift() ?? null),
  )
}

// `text` with each attached tag replaced by `fill(path)`; tags without an image stay as typed.
export function replaceTags(text: string, images: Attached, fill: (path: string) => string) {
  let i = 0
  return text.replaceAll(TAG, () => {
    const p = images[i++]
    return p ? fill(p) : TAG
  })
}
