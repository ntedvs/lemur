// Minimal line-oriented markdown → ANSI renderer for streamed text.
// Uses specific "off" codes (not ESC[0m) so styles nest and the tui's tint survives.
const ESC = "\x1b[";
const sgr = (on: string, off: string) => (s: string) => `${ESC}${on}m${s}${ESC}${off}m`;
const bold = sgr("1", "22");
const italic = sgr("3", "23");
const underline = sgr("4", "24");
const strike = sgr("9", "29");
const dim = sgr("2", "22");
const code = sgr("38;5;180", "39");
const heading = sgr("1;38;5;75", "22;39");

function emphasis(s: string) {
  return s
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => `${underline(t)} ${dim(`(${u})`)}`)
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, (_, t) => bold(t))
    .replace(/(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/g, (_, t) => bold(t))
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, (_, t) => strike(t))
    .replace(/(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/g, (_, t) => italic(t))
    .replace(/(?<![\w_])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\w_])/g, (_, t) => italic(t));
}

// Swap code spans for placeholders so their contents aren't treated as emphasis,
// while emphasis can still span across them (e.g. **see `x`**).
function inline(s: string) {
  const spans: string[] = [];
  const masked = s.replace(/`([^`]+)`/g, (_, c) => `${spans.push(c) - 1}`);
  return emphasis(masked).replace(/(\d+)/g, (_, i) => code(spans[Number(i)]!));
}

export function createMarkdown() {
  let inFence = false;

  function render(l: string): [string, boolean] {
    const fence = /^\s*(```|~~~)/.test(l);
    if (fence) return [dim(l), !inFence];
    if (inFence) return [code(l), inFence];
    let m;
    if ((m = l.match(/^(#{1,6})\s+(.*)$/))) return [heading(m[2]!), inFence];
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) return [dim("─".repeat(Math.min(40, process.stdout.columns || 80))), inFence];
    if ((m = l.match(/^(\s*)[-*+]\s+(.*)$/))) return [`${m[1]}• ${inline(m[2]!)}`, inFence];
    if ((m = l.match(/^(\s*)(\d+[.)])\s+(.*)$/))) return [`${m[1]}${dim(m[2]!)} ${inline(m[3]!)}`, inFence];
    if ((m = l.match(/^>\s?(.*)$/))) return [`${dim("│")} ${italic(inline(m[1]!))}`, inFence];
    return [inline(l), inFence];
  }

  return {
    // A finished line: render it and advance fence state.
    line(l: string) {
      const [s, next] = render(l);
      inFence = next;
      return s;
    },
    // An in-progress line: render without committing state.
    peek(l: string) {
      return render(l)[0];
    },
    reset() {
      inFence = false;
    },
  };
}

export type Markdown = ReturnType<typeof createMarkdown>;
