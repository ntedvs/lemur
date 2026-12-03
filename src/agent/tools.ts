import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk"
import { resolve } from "node:path"
import { z } from "zod"

const MAX_OUTPUT = 30_000

const text = (t: string, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  isError,
})

const truncate = (s: string) =>
  s.length > MAX_OUTPUT
    ? `[truncated, showing last ${MAX_OUTPUT} chars]\n${s.slice(-MAX_OUTPUT)}`
    : s

// Image files `read` returns as images instead of text.
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
}
// The API rejects larger images, which would fail the whole turn.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

const read = tool(
  "read",
  "Read a file. Text files return lines prefixed with line numbers; use offset and limit for large files. Images (png, jpg, jpeg, gif, webp) return the image itself.",
  {
    path: z.string().describe("File path, absolute or relative to the working directory"),
    offset: z.number().int().min(1).optional().describe("First line to read, 1-indexed"),
    limit: z.number().int().min(1).optional().describe("Max lines to read (default 2000)"),
  },
  async ({ path, offset = 1, limit = 2000 }) => {
    const file = Bun.file(resolve(path))
    if (!(await file.exists())) return text(`File not found: ${path}`, true)
    const mimeType = IMAGE_TYPES[path.split(".").pop()!.toLowerCase()]
    if (mimeType) {
      if (file.size > MAX_IMAGE_BYTES)
        return text(
          `Image is ${(file.size / 1024 / 1024).toFixed(1)} MB; the limit is 5 MB. Shrink a copy first (e.g. sips -Z 2000).`,
          true,
        )
      const data = Buffer.from(await file.arrayBuffer()).toString("base64")
      return { content: [{ type: "image" as const, data, mimeType }], isError: false }
    }
    const lines = (await file.text()).split("\n")
    const slice = lines.slice(offset - 1, offset - 1 + limit)
    const body = slice.map((l, i) => `${offset + i}\t${l}`).join("\n")
    const end = offset - 1 + slice.length
    const more =
      end < lines.length ? `\n[${lines.length - end} more lines, use offset=${end + 1}]` : ""
    return text(body + more)
  },
)

const edit = z.object({
  old_text: z.string().describe("Exact text to replace. Must appear exactly once."),
  new_text: z.string().describe("Replacement text"),
})

type Edit = { old_text?: string; new_text?: string }

// Apply edits in order, each to the result of the previous one: the new text, or an error.
export function applyEdits(text: string, edits: Edit[]): { text: string } | { error: string } {
  for (const [i, e] of edits.entries()) {
    const which = edits.length > 1 ? `Edit ${i + 1}: ` : ""
    if (e.old_text === undefined || e.new_text === undefined)
      return { error: `${which}pass both \`old_text\` and \`new_text\`.` }
    if (e.old_text === "") return { error: `${which}\`old_text\` must not be empty.` }
    const first = text.indexOf(e.old_text)
    if (first === -1)
      return { error: `${which}\`old_text\` not found in file. Nothing was written.` }
    if (text.indexOf(e.old_text, first + 1) !== -1)
      return {
        error: `${which}\`old_text\` appears more than once. Include more surrounding text. Nothing was written.`,
      }
    text = text.slice(0, first) + e.new_text + text.slice(first + e.old_text.length)
  }
  return { text }
}

const write = tool(
  "write",
  "Write to a file. If the file is missing or empty, pass `content` to create it. If the file has content, pass `old_text` and `new_text` to replace an exact, unique span of text, or pass `edits` to make several replacements at once. Edits apply in order, each to the result of the previous one, and the file is only written if all of them succeed. Use this for every file change instead of editing through bash.",
  {
    path: z.string().describe("File path, absolute or relative to the working directory"),
    content: z.string().optional().describe("Full content for a new or empty file"),
    old_text: z.string().optional().describe("Exact text to replace. Must appear exactly once."),
    new_text: z.string().optional().describe("Replacement text"),
    edits: z
      .array(edit)
      .optional()
      .describe("Several replacements to apply in order, all or nothing"),
  },
  async ({ path, content, old_text, new_text, edits }) => {
    const file = Bun.file(resolve(path))
    const existing = (await file.exists()) ? await file.text() : ""

    if (existing === "") {
      if (content === undefined) return text("File is missing or empty. Pass `content`.", true)
      await Bun.write(file, content)
      return text(`Wrote ${path}`)
    }

    const all = [
      ...(old_text !== undefined || new_text !== undefined ? [{ old_text, new_text }] : []),
      ...(edits ?? []),
    ]
    if (!all.length)
      return text("File has content. Pass `old_text` and `new_text`, or `edits`, to edit it.", true)

    const result = applyEdits(existing, all)
    if ("error" in result) return text(result.error, true)
    await Bun.write(file, result.text)
    return text(all.length > 1 ? `Edited ${path} (${all.length} edits)` : `Edited ${path}`)
  },
)

const bash = tool(
  "bash",
  "Run a bash command in the working directory. Returns combined stdout and stderr plus the exit code. Don't use it to edit files (sed -i, heredocs, scripts that write files); use write.",
  { command: z.string() },
  async ({ command }) => {
    const proc = Bun.spawn(["bash", "-c", command], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    })
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const output = truncate([out, err].filter(Boolean).join("\n"))
    return text(`${output}\n[exit code ${code}]`, code !== 0)
  },
)

export const server = createSdkMcpServer({
  name: "lemur",
  version: "0.0.0",
  tools: [read, write, bash],
})
export const toolNames = ["read", "write", "bash"].map((n) => `mcp__lemur__${n}`)
export const displayName = (name: string) => name.replace(/^mcp__lemur__/, "")
