import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { resolve } from "node:path";
import { z } from "zod";

const MAX_OUTPUT = 30_000;

const text = (t: string, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  isError,
});

const truncate = (s: string) =>
  s.length > MAX_OUTPUT ? `[truncated, showing last ${MAX_OUTPUT} chars]\n${s.slice(-MAX_OUTPUT)}` : s;

const read = tool(
  "read",
  "Read a text file. Returns lines prefixed with line numbers. Use offset and limit for large files.",
  {
    path: z.string().describe("File path, absolute or relative to the working directory"),
    offset: z.number().int().min(1).optional().describe("First line to read, 1-indexed"),
    limit: z.number().int().min(1).optional().describe("Max lines to read (default 2000)"),
  },
  async ({ path, offset = 1, limit = 2000 }) => {
    const file = Bun.file(resolve(path));
    if (!(await file.exists())) return text(`File not found: ${path}`, true);
    const lines = (await file.text()).split("\n");
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const body = slice.map((l, i) => `${offset + i}\t${l}`).join("\n");
    const end = offset - 1 + slice.length;
    const more = end < lines.length ? `\n[${lines.length - end} more lines, use offset=${end + 1}]` : "";
    return text(body + more);
  },
);

const write = tool(
  "write",
  "Write to a file. If the file is missing or empty, pass `content` to create it. If the file has content, pass `old_text` and `new_text` to replace an exact, unique span of text.",
  {
    path: z.string().describe("File path, absolute or relative to the working directory"),
    content: z.string().optional().describe("Full content for a new or empty file"),
    old_text: z.string().optional().describe("Exact text to replace. Must appear exactly once."),
    new_text: z.string().optional().describe("Replacement text"),
  },
  async ({ path, content, old_text, new_text }) => {
    const file = Bun.file(resolve(path));
    const existing = (await file.exists()) ? await file.text() : "";

    if (existing === "") {
      if (content === undefined) return text("File is missing or empty. Pass `content`.", true);
      await Bun.write(file, content);
      return text(`Wrote ${path}`);
    }

    if (old_text === undefined || new_text === undefined)
      return text("File has content. Pass `old_text` and `new_text` to edit it.", true);
    if (old_text === "") return text("`old_text` must not be empty.", true);

    const first = existing.indexOf(old_text);
    if (first === -1) return text("`old_text` not found in file.", true);
    if (existing.indexOf(old_text, first + 1) !== -1)
      return text("`old_text` appears more than once. Include more surrounding text.", true);

    await Bun.write(file, existing.slice(0, first) + new_text + existing.slice(first + old_text.length));
    return text(`Edited ${path}`);
  },
);

const bash = tool(
  "bash",
  "Run a bash command in the working directory. Returns combined stdout and stderr plus the exit code.",
  { command: z.string() },
  async ({ command }) => {
    const proc = Bun.spawn(["bash", "-c", command], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const output = truncate([out, err].filter(Boolean).join("\n"));
    return text(`${output}\n[exit code ${code}]`, code !== 0);
  },
);

export const server = createSdkMcpServer({ name: "lemur", version: "0.0.0", tools: [read, write, bash] });
export const toolNames = ["read", "write", "bash"].map((n) => `mcp__lemur__${n}`);
export const displayName = (name: string) => name.replace(/^mcp__lemur__/, "");
