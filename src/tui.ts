import type { Markdown } from "./markdown";

const ESC = "\x1b[";
const dim = (s: string) => `${ESC}2m${s}${ESC}0m`;
// Background tint across the full row: ESC[K erases to end of line using the current bg color.
// Inner resets (e.g. from dim) would drop the bg, so re-apply it after each one.
const tint = (s: string, color = 236) => {
  const bg = `${ESC}48;5;${color}m`;
  return s
    .split("\n")
    .map((l) => `${bg}${l.replaceAll(`${ESC}0m`, `${ESC}0m${bg}`)}${ESC}K${ESC}0m`)
    .join("\n");
};

const out = process.stdout;
const width = () => out.columns || 80;

function rows(text: string) {
  return text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(Bun.stringWidth(l) / width())), 0);
}

// Word-wrap one line (may contain ANSI codes) to the terminal width, breaking at spaces
// when possible. Wraps one column early so the cursor never sits in the terminal's
// pending-wrap state. Each visible char keeps its index in the line (escapes get -1);
// `dropped` maps the index of each space swallowed by a break to the row it ended.
type Tok = { t: string; i: number };
function wrapRows(line: string) {
  const w = Math.max(1, width() - 1);
  let n = 0;
  const tokens = (line.match(/\x1b\[[0-9;?]*[ -\/]*[@-~]|[\s\S]/gu) ?? []).map(
    (t): Tok => ({ t, i: t.startsWith("\x1b") ? -1 : n++ }),
  );
  const out: Tok[][] = [];
  const dropped = new Map<number, number>();
  let row: Tok[] = [];
  let col = 0;
  let lastSpace = -1;
  for (const tok of tokens) {
    if (tok.i < 0) { row.push(tok); continue; }
    const cw = Bun.stringWidth(tok.t);
    if (col + cw > w) {
      if (tok.t === " ") {
        dropped.set(tok.i, out.length);
        out.push(row); row = []; col = 0; lastSpace = -1;
        continue;
      }
      if (lastSpace >= 0) {
        dropped.set(row[lastSpace]!.i, out.length);
        const rest = row.slice(lastSpace + 1);
        out.push(row.slice(0, lastSpace));
        row = rest;
        col = rowWidth(rest);
      } else {
        out.push(row);
        row = [];
        col = 0;
      }
      lastSpace = -1;
    }
    row.push(tok);
    col += cw;
    if (tok.t === " ") lastSpace = row.length - 1;
  }
  out.push(row);
  return { rows: out, dropped };
}

const rowWidth = (r: Tok[]) => Bun.stringWidth(r.map((x) => x.t).join(""));

// Wrapped rows end with ESC[K so background tints fill them.
function wrap(line: string) {
  return wrapRows(line).rows.map((r) => r.map((x) => x.t).join("")).join(`${ESC}K\n`);
}

// Screen [row, col] of char index `ci` within the wrapped line (ci may be the line length).
function locate(line: string, ci: number): [number, number] {
  const { rows, dropped } = wrapRows(line);
  const d = dropped.get(ci);
  if (d !== undefined) return [d, rowWidth(rows[d]!)];
  for (let r = 0; r < rows.length; r++) {
    const k = rows[r]!.findIndex((x) => x.i === ci);
    if (k >= 0) return [r, rowWidth(rows[r]!.slice(0, k))];
  }
  return [rows.length - 1, rowWidth(rows.at(-1)!)];
}

export function createTui(onSubmit: (text: string) => void, onExit: () => void, onInterrupt: () => void) {
  let input = "";
  // Cursor position in `input`, in code points.
  let cursor = 0;
  // How many rows above the bottom of the live region the terminal cursor sits.
  let cursorUp = 0;
  let partial = "";
  // Formatter for the current line; partial stays raw and is rendered on each draw.
  let fmt: Markdown | undefined;
  const shown = () => (fmt ? fmt.peek(partial) : partial);
  let liveRows = 0;
  let working = false;
  // Status text shown under the input box (model, effort, context, usage).
  let status = "";
  // Whether the last finished line was blank; used to never print two blank lines in a row.
  // Starts true so nothing begins with a blank line.
  let lastBlank = true;

  // Rule and status line under the input.
  function footer() {
    return [dim("─".repeat(width())), dim(wrap(status))];
  }

  function boxLines() {
    const label = working ? "── Working " : "";
    // Blank line above the rule, unless the text above already ends with one.
    const lines = partial || !lastBlank ? [""] : [];
    lines.push(dim(label + "─".repeat(Math.max(0, width() - label.length))));
    lines.push(...input.split("\n").map(wrap));
    lines.push(...footer());
    return lines;
  }

  function clear() {
    const up = liveRows - 1 - cursorUp;
    if (up > 0) put(`${ESC}${up}A`);
    cursorUp = 0;
    put(`\r${ESC}J`);
  }

  // Blank rows between the in-progress line and the box, keeping the box at the bottom of the screen.
  let pad = 0;
  // Rows of padding the box grew into; it gives exactly these back when it shrinks,
  // so shrinking never opens a gap that wasn't there before it grew.
  let borrowed = 0;
  let boxRows = 0;

  // `choosePad` gets the new in-progress-line and box heights and returns the padding.
  function draw(choosePad: (outRows: number, boxRows: number) => number) {
    // The in-progress line goes above the padding, where it will stay once finished.
    const box = boxLines();
    const p = wrap(shown());
    const outRows = partial ? rows(p) : 0;
    const bRows = box.reduce((n, l) => n + rows(l), 0);
    pad = choosePad(outRows, bRows);
    if (pad === 0) borrowed = 0;
    boxRows = bRows;
    liveRows = outRows + bRows + pad;
    put((partial ? p + "\n" : "") + "\n".repeat(pad) + box.join("\n"));
    placeCursor(box);
  }

  // Move the terminal cursor from the end of the box to `cursor` within the input.
  function placeCursor(box: string[]) {
    const lines = input.split("\n");
    let li = 0;
    let ci = cursor;
    while (li < lines.length - 1 && ci > [...lines[li]!].length) ci -= [...lines[li++]!].length + 1;
    const [r, c] = locate(lines[li]!, ci);
    const pre = box.length - lines.length - footer().length; // blank line and rule above the input
    const target = pre + lines.slice(0, li).reduce((n, l) => n + rows(wrap(l)), 0) + r;
    const total = box.reduce((n, l) => n + rows(l), 0);
    cursorUp = total - 1 - target;
    put((cursorUp > 0 ? `${ESC}${cursorUp}A` : "") + "\r" + (c > 0 ? `${ESC}${c}C` : ""));
  }

  // Output for the frame being built by update(), or null when writes go straight out.
  let frame: string | null = null;
  function put(s: string) {
    if (frame !== null) frame += s;
    else out.write(s);
  }

  // Redraw as one write wrapped in synchronized output (ESC[?2026h/l), so the terminal
  // shows only the finished frame, never the cleared one. Terminals without it ignore the codes.
  function update(fn: () => number | void) {
    if (frame !== null) return void fn(); // already inside a frame
    frame = "";
    try {
      const prevBox = boxRows;
      const prevOut = liveRows - pad - boxRows;
      clear();
      const written = fn() || 0;
      draw((outRows, bRows) => {
        // New output fills the padding first (or, if it shrank, padding keeps the box in place).
        let p = Math.max(0, pad - (outRows + written - prevOut));
        if (p === 0) borrowed = 0;
        // A growing box takes padding; a shrinking one returns only what it took and
        // otherwise moves up, leaving the freed rows blank below it instead of above.
        const grow = bRows - prevBox;
        const t = grow > 0 ? Math.min(p, grow) : -Math.min(borrowed, -grow);
        p -= t;
        borrowed += t;
        return p;
      });
    } finally {
      const f = frame;
      frame = null;
      out.write(`\x1b[?2026h${f}\x1b[?2026l`);
    }
  }

  function print(text: string, md?: Markdown) {
    update(() => {
      // The first finished line continues the old partial (old formatter); the rest are new text.
      const prev = partial ? fmt : md;
      const parts = (partial + text).split("\n");
      partial = parts.pop()!;
      fmt = md;
      if (!parts.length) return 0;
      const done = parts
        .map((l, i) => {
          const f = i === 0 ? prev : md;
          return wrap(f ? f.line(l) : l);
        })
        .filter((l) => {
          const blank = l.trim() === "";
          if (blank && lastBlank) return false;
          lastBlank = blank;
          return true;
        });
      if (!done.length) return 0;
      put(done.join("\n") + "\n");
      return done.reduce((n, l) => n + rows(l), 0);
    });
  }

  function endLine() {
    if (partial) print("\n", fmt);
  }

  function line(text: string) {
    endLine();
    print(text + "\n");
  }

  // Vim-style modes: "insert" types text, "normal" is for commands (none yet besides `i`).
  // Cursor shape shows the mode: bar in insert, block in normal.
  let mode: "insert" | "normal" = "insert";
  // An operator waiting for its second key (e.g. the first `d` of `dd`).
  let pending = "";
  function setMode(m: typeof mode) {
    mode = m;
    out.write(`${ESC}${m === "insert" ? 6 : 2} q`);
  }

  function deleteLine() {
    const lines = input.split("\n");
    let li = 0;
    for (let ci = cursor; li < lines.length - 1 && ci > [...lines[li]!].length; li++) ci -= [...lines[li]!].length + 1;
    lines.splice(li, 1);
    if (!lines.length) lines.push("");
    li = Math.min(li, lines.length - 1);
    input = lines.join("\n");
    cursor = lines.slice(0, li).reduce((n, l) => n + [...l].length + 1, 0);
  }

  // The last f/F search, for ; to repeat.
  let lastFind: { char: string; back: boolean } | undefined;
  function find(char: string, back: boolean) {
    const a = [...input];
    let i = cursor;
    do i += back ? -1 : 1;
    while (i >= 0 && i < a.length && a[i] !== "\n" && a[i] !== char);
    if (a[i] === char) update(() => { cursor = i; });
  }

  function key(s: string) {
    if (s === "\x03" || (s === "\x04" && !input)) return onExit();
    if (s === "\x1b") {
      const cancelled = pending;
      pending = "";
      // Escape in normal mode stops the running turn (unless it's just cancelling a pending d/f/F);
      // in insert mode it only switches to normal.
      if (mode === "normal") return void (!cancelled && working && onInterrupt());
      // Like vim, leaving insert mode steps back onto the last typed char (not past a line start).
      if (mode === "insert" && cursor > 0 && [...input][cursor - 1] !== "\n") update(() => { cursor--; });
      return setMode("normal");
    }
    if (mode === "normal") {
      if (pending === "d") {
        pending = "";
        // dd: delete the cursor's line, landing on the start of the line that takes its place.
        // Other motions after d aren't supported yet, so they just cancel it.
        if (s === "d") update(deleteLine);
        return;
      }
      // f{char} / F{char}: jump to the next / previous occurrence of char on the current line.
      if (pending === "f" || pending === "F") {
        const back = pending === "F";
        pending = "";
        if (s === "\n" || s === "\r" || [...s].length !== 1) return;
        lastFind = { char: s, back };
        return find(s, back);
      }
      // ;: repeat the last f/F in the same direction.
      if (s === ";") return void (lastFind && find(lastFind.char, lastFind.back));
      if (s === "d" || s === "f" || s === "F") return void (pending = s);
      if (s === "i") return setMode("insert");
      // o / O: open a new line below / above the cursor's line and start typing on it.
      if (s === "o" || s === "O") {
        const a = [...input];
        let at = cursor;
        if (s === "o") while (at < a.length && a[at] !== "\n") at++;
        else while (at > 0 && a[at - 1] !== "\n") at--;
        update(() => {
          a.splice(at, 0, "\n");
          input = a.join("");
          cursor = s === "o" ? at + 1 : at;
        });
        return setMode("insert");
      }
      // x: delete the char under the cursor; if that was the line's last char, step back onto the new last one.
      if (s === "x") {
        const a = [...input];
        if (a[cursor] === undefined || a[cursor] === "\n") return;
        return update(() => {
          a.splice(cursor, 1);
          if ((a[cursor] === undefined || a[cursor] === "\n") && cursor > 0 && a[cursor - 1] !== "\n") cursor--;
          input = a.join("");
        });
      }
      // b: back to the start of the previous word. Like vim, a word is a run of letters/digits/_
      // or a run of other non-blank chars; it crosses lines, and an empty line counts as a word.
      if (s === "b") {
        const a = [...input];
        const cls = (c = "") => (/\s/.test(c) ? 0 : /[\p{L}\p{N}_]/u.test(c) ? 1 : 2);
        let i = Math.max(0, cursor - 1);
        while (i > 0 && cls(a[i]) === 0 && !(a[i] === "\n" && a[i - 1] === "\n")) i--;
        if (cls(a[i]) !== 0) while (i > 0 && cls(a[i - 1]) === cls(a[i])) i--;
        if (i !== cursor) update(() => { cursor = i; });
        return;
      }
      // a: insert after the char under the cursor (on an empty line there is none, so stay put).
      if (s === "a") {
        const c = [...input][cursor];
        if (c !== undefined && c !== "\n") update(() => { cursor++; });
        return setMode("insert");
      }
      // j / k: move to the same column on the next / previous line (clamped to its last char).
      if (s === "j" || s === "k") {
        const lines = input.split("\n").map((l) => [...l].length);
        let li = 0;
        let col = cursor;
        while (li < lines.length - 1 && col > lines[li]!) col -= lines[li++]! + 1;
        const to = li + (s === "j" ? 1 : -1);
        if (to < 0 || to >= lines.length) return;
        const start = lines.slice(0, to).reduce((n, len) => n + len + 1, 0);
        const next = start + Math.min(col, Math.max(0, lines[to]! - 1));
        if (next !== cursor) update(() => { cursor = next; });
        return;
      }
      // h/l move within the current line; in normal mode the cursor stays on a char, never past the end.
      // $ jumps to the last char of the line.
      if (s === "h" || s === "l" || s === "$") {
        const a = [...input];
        let start = cursor;
        while (start > 0 && a[start - 1] !== "\n") start--;
        let end = cursor;
        while (end < a.length && a[end] !== "\n") end++;
        const last = Math.max(start, end - 1);
        const next = s === "h" ? Math.max(start, cursor - 1) : s === "l" ? Math.min(last, cursor + 1) : last;
        if (next !== cursor) update(() => { cursor = next; });
        return;
      }
      if (s !== "\r") return;
    }
    if (s === "\r") {
      const text = input.trim();
      if (!text) return;
      update(() => { input = ""; cursor = 0; });
      onSubmit(text);
      return;
    }
    if (s === "\x7f" || s === "\b") {
      if (cursor === 0) return;
      return update(() => {
        const a = [...input];
        a.splice(--cursor, 1);
        input = a.join("");
      });
    }
    if (s !== "\n" && s < " ") return;
    update(() => {
      const a = [...input];
      const add = [...s];
      a.splice(cursor, 0, ...add);
      input = a.join("");
      cursor += add.length;
    });
  }

  // Map modified-key escape sequences to what key() understands.
  // Shift+Enter arrives as kitty CSI-u (ESC[13;2u), xterm modifyOtherKeys (ESC[27;2;13~),
  // or ESC+CR (terminals configured to send that); all become "\n".
  function decode(t: string): string | undefined {
    if (t === "\x1b\r" || t === "\x1b\n") return "\n";
    let cp: number, mod: string | undefined, m;
    if ((m = t.match(/^\x1b\[(\d+)(?:;(\d+))?u$/))) [cp, mod] = [Number(m[1]), m[2]];
    else if ((m = t.match(/^\x1b\[27;(\d+);(\d+)~$/))) [cp, mod] = [Number(m[2]), m[1]];
    else return;
    const mods = Number(mod ?? 1) - 1; // bit 1 shift, 2 alt, 4 ctrl
    if (cp === 13) return mods & 1 ? "\n" : "\r";
    // With kitty's disambiguate mode on, Ctrl+letter also comes as CSI-u; turn it back into a control char.
    if (mods & 4 && cp >= 97 && cp <= 122) return String.fromCharCode(cp & 0x1f);
    if (!mods) return String.fromCodePoint(cp);
  }

  function onData(buf: Buffer) {
    const tokens = buf.toString("utf8").match(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b.?|[\s\S]/gu) ?? [];
    for (const t of tokens) {
      // A lone ESC is the Escape key (kitty sends it as ESC[27u, which decode() handles).
      const k = t === "\x1b" ? t : t.startsWith("\x1b") ? decode(t) : t;
      if (k) key(k);
    }
  }

  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", onData);
  // Kitty keyboard protocol, "disambiguate" level: lets Shift+Enter differ from Enter.
  // Terminals that don't support it ignore this.
  out.write(`${ESC}>1u`);
  // Start from a clean screen and scrollback; after /reload the app replays its history.
  out.write(`${ESC}2J${ESC}3J${ESC}H`);
  setMode("insert");
  draw((o, b) => Math.max(0, (out.rows || 24) - o - b));
  out.on("resize", () => update(() => {}));

  return {
    print,
    endLine,
    line,
    dim,
    tint,
    setStatus(text: string) {
      if (status !== text) update(() => { status = text; });
    },
    setWorking(on: boolean) {
      if (working !== on) update(() => { working = on; });
    },
    stop() {
      clear();
      if (partial) out.write(wrap(shown()) + "\n");
      out.write(`${ESC}<u${ESC}0 q`); // also restore the default cursor shape
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
    },
  };
}
