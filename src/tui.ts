const ESC = "\x1b[";
const dim = (s: string) => `${ESC}2m${s}${ESC}0m`;
// Background tint across the full row: ESC[K erases to end of line using the current bg color.
const tint = (s: string) =>
  s.split("\n").map((l) => `${ESC}48;5;236m${l}${ESC}K${ESC}0m`).join("\n");

const out = process.stdout;
const width = () => out.columns || 80;

function rows(line: string) {
  return Math.max(1, Math.ceil(Bun.stringWidth(line) / width()));
}

export function createTui(onSubmit: (text: string) => void, onExit: () => void) {
  let input = "";
  let partial = "";
  let liveRows = 0;

  function boxLines() {
    const lines = [dim("─".repeat(width()))];
    lines.push(...input.split("\n"));
    return lines;
  }

  function clear() {
    if (liveRows > 1) out.write(`${ESC}${liveRows - 1}A`);
    out.write(`\r${ESC}J`);
  }

  // Keep the input box pinned to the bottom: if the region we just cleared
  // was taller than what replaces it, pad with blank lines so nothing moves up.
  function draw(minRows = 0) {
    // The in-progress line goes above the padding, where it will stay once finished.
    const box = boxLines();
    const used = (partial ? rows(partial) : 0) + box.reduce((n, l) => n + rows(l), 0);
    const pad = Math.max(0, minRows - used);
    liveRows = used + pad;
    out.write((partial ? partial + "\n" : "") + "\n".repeat(pad) + box.join("\n"));
  }

  function update(fn: () => number | void) {
    const prev = liveRows;
    clear();
    const written = fn() || 0;
    draw(prev - written);
  }

  function print(text: string) {
    update(() => {
      const parts = (partial + text).split("\n");
      partial = parts.pop()!;
      if (!parts.length) return 0;
      out.write(parts.join("\n") + "\n");
      return parts.reduce((n, l) => n + rows(l), 0);
    });
  }

  function endLine() {
    if (partial) print("\n");
  }

  function line(text: string) {
    endLine();
    print(text + "\n");
  }

  function key(s: string) {
    if (s === "\x03" || (s === "\x04" && !input)) return onExit();
    if (s === "\r") {
      const text = input.trim();
      if (!text) return;
      update(() => { input = ""; });
      onSubmit(text);
      return;
    }
    if (s === "\x7f" || s === "\b") return update(() => { input = [...input].slice(0, -1).join(""); });
    if (s < " ") return;
    update(() => { input += s; });
  }

  function onData(buf: Buffer) {
    const tokens = buf.toString("utf8").match(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b.?|[\s\S]/gu) ?? [];
    for (const t of tokens) if (!t.startsWith("\x1b")) key(t);
  }

  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", onData);
  out.write(`${ESC}2J${ESC}3J${ESC}H`);
  draw(out.rows || 24);
  out.on("resize", () => update(() => {}));

  return {
    print,
    endLine,
    line,
    dim,
    tint,
    stop() {
      clear();
      if (partial) out.write(partial + "\n");
      process.stdin.setRawMode(false);
      process.stdin.pause();
    },
  };
}
