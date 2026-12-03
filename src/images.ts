import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { DATA_DIR } from "./reload";

// What a pasted image path turns into in the input; on send it becomes `[Image: <path>]`.
export const TAG = "[Image]";

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
const DIR = `${DATA_DIR}/images`;

// A pasted path as the terminal sent it ('quoted', "quoted", or with backslash-escaped spaces) → real path.
function unescape(token: string) {
  const p = /^(['"]).*\1$/.test(token) ? token.slice(1, -1) : token.replace(/\\(.)/g, "$1");
  return p.startsWith("~/") ? homedir() + p.slice(1) : p;
}

const isImageFile = (p: string) => {
  try {
    return IMAGE_EXT.test(p) && statSync(p).isFile();
  } catch {
    return false;
  }
};

// If a paste is only image paths (one or several dragged-in files), copy each image to
// lemur's images folder (screenshot temp files vanish quickly) and return a tag per image plus the
// copies' paths. Anything else returns undefined and is pasted as-is.
export function pastedImages(text: string): { text: string; paths: string[] } | undefined {
  const tokens = text.trim().match(/'[^']*'|"[^"]*"|(?:\\.|\S)+/g);
  if (!tokens) return;
  const files = tokens.map(unescape);
  if (!files.every(isImageFile)) return;
  try {
    mkdirSync(DIR, { recursive: true });
    const paths = files.map((f) => {
      const dest = `${DIR}/${Date.now()}-${basename(f)}`;
      copyFileSync(f, dest);
      return dest;
    });
    // Keep a trailing space (terminals add one after a drop) so typing continues naturally.
    return { text: files.map(() => TAG).join(" ") + (/\s$/.test(text) ? " " : ""), paths };
  } catch {
    return;
  }
}
