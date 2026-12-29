import { createSdkMcpServer, tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk"
import { mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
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

const DEFAULT_TIMEOUT = 120
const MAX_TIMEOUT = 600

// A session's running bash commands, each killed (with its whole process group) on interrupt.
type Running = Map<number, () => void>
const killAll = (running: Running) => {
  for (const kill of running.values()) kill()
}

// The main session's commands; delegated tasks keep their own. All of them die with lemur.
const mainRunning: Running = new Map()
const allRunning = new Set<Running>([mainRunning])

export function killRunning() {
  killAll(mainRunning)
  asking?.abort()
}

const killGroup = (pid: number) => {
  try {
    process.kill(-pid, "SIGKILL")
  } catch {}
}

// Background commands, killed when lemur exits.
const backgroundPids = new Set<number>()
process.on("exit", () => {
  for (const pid of backgroundPids) killGroup(pid)
  for (const running of allRunning) killAll(running)
})

const LOG_DIR = join(tmpdir(), "lemur-bg")
const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

async function startBackground(command: string) {
  mkdirSync(LOG_DIR, { recursive: true })
  const log = join(LOG_DIR, `${crypto.randomUUID().slice(0, 8)}.log`)
  const proc = Bun.spawn(["bash", "-c", `exec >${shellQuote(log)} 2>&1\n${command}`], {
    env: process.env,
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
    detached: true,
  })
  backgroundPids.add(proc.pid)
  proc.exited.then(() => backgroundPids.delete(proc.pid))
  const exited = await Promise.race([proc.exited, Bun.sleep(1000).then(() => undefined)])
  const file = Bun.file(log)
  const head = (await file.exists()) ? truncate(await file.text()) : ""
  if (exited !== undefined)
    return text(`${head}\n[exited right away with code ${exited}. Log: ${log}]`, exited !== 0)
  return text(
    `${head}\n[running in background, pid ${proc.pid}. Log: ${log}. Read the log to check on it; stop it with \`kill -- -${proc.pid}\`. It is killed when lemur exits.]`,
  )
}

const makeBash = (running: Running) =>
  tool(
    "bash",
    `Run a bash command in the working directory. Returns combined stdout and stderr plus the exit code. Commands are killed after \`timeout\` seconds (default ${DEFAULT_TIMEOUT}, max ${MAX_TIMEOUT}). For servers, watchers, and other long-running processes, pass \`background: true\` instead of using \`&\`: it returns right away with the pid and a log file path. Don't use it to edit files (sed -i, heredocs, scripts that write files); use write.`,
    {
      command: z.string(),
      timeout: z
        .number()
        .int()
        .min(1)
        .max(MAX_TIMEOUT)
        .optional()
        .describe(`Seconds before the command is killed (default ${DEFAULT_TIMEOUT})`),
      background: z
        .boolean()
        .optional()
        .describe("Run in the background and return right away with the pid and log path"),
    },
    async ({ command, timeout = DEFAULT_TIMEOUT, background }) => {
      if (background) return startBackground(command)
      const proc = Bun.spawn(["bash", "-c", command], {
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        detached: true,
      })
      let stopped: "timeout" | "interrupt" | undefined
      const stop = (why: "timeout" | "interrupt") => {
        stopped ??= why
        killGroup(proc.pid)
      }
      running.set(proc.pid, () => stop("interrupt"))
      const timer = setTimeout(() => stop("timeout"), timeout * 1000)
      try {
        const [out, err, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ])
        const output = truncate([out, err].filter(Boolean).join("\n"))
        if (stopped === "timeout")
          return text(
            `${output}\n[killed after ${timeout}s timeout. For long-running processes, pass background: true.]`,
            true,
          )
        if (stopped === "interrupt") return text(`${output}\n[killed: interrupted by user]`, true)
        return text(`${output}\n[exit code ${code}]`, code !== 0)
      } finally {
        clearTimeout(timer)
        running.delete(proc.pid)
      }
    },
  )

export type Question = { question: string; options: { label: string; description?: string }[] }
// What the user picked: an option's label, their own text, or undefined when dismissed.
export type Answer = { choice: string } | { text: string } | undefined

// Shows a question to the user; set by the app. The signal aborts when the turn is interrupted.
let asker: ((q: Question, signal: AbortSignal) => Promise<Answer>) | undefined
export const setAsker = (fn: typeof asker) => (asker = fn)
let asking: AbortController | undefined

const ASK_DESCRIPTION =
  "Ask the user a question and wait for the answer. Show 2 to 6 short options to pick from; the user can also type their own answer. Use it only when you're blocked or a choice really matters to the user, never for things you can find out yourself. Ask one question per call. Put the option you recommend first."

const askShape = {
  question: z.string().describe("The question, in one or two short sentences"),
  options: z
    .array(
      z.object({
        label: z.string().describe("A few words"),
        description: z.string().optional().describe("One short line on what it means"),
      }),
    )
    .min(2)
    .max(6),
}
// Ask the user `q`; the answer as the tool's result text.
async function askUser(q: Question) {
  if (!asker || asking) return text("Can't ask right now. Ask in your reply instead.", true)
  asking = new AbortController()
  try {
    const a = await asker(q, asking.signal)
    if (!a) return text("The user dismissed the question.")
    return text("choice" in a ? `User chose: ${a.choice}` : `User answered: ${a.text}`)
  } finally {
    asking = undefined
  }
}

const ask = tool("ask", ASK_DESCRIPTION, askShape, askUser)

const show = tool(
  "show",
  "Show an image file (png, jpg, jpeg, gif, webp) to the user, drawn inline in the conversation. Use it when a picture helps: a screenshot, a chart, a render. It doesn't return the image to you; use read for that.",
  { path: z.string().describe("Image path, absolute or relative to the working directory") },
  async ({ path }) => {
    const file = Bun.file(resolve(path))
    if (!(await file.exists())) return text(`File not found: ${path}`, true)
    if (!IMAGE_TYPES[path.split(".").pop()!.toLowerCase()])
      return text("Not an image (png, jpg, jpeg, gif, webp).", true)
    return text("Shown to the user.")
  },
)

// A lemur tool server for one query, with the tools' full names. The main session gets `ask`
// and any `extra` tools; a delegated task (main: false) runs its own commands, so stopping it
// doesn't touch the main session's and vice versa.
export function lemurServer({ main = true, extra = [] as SdkMcpToolDefinition<any>[] } = {}) {
  const running: Running = main ? mainRunning : new Map()
  allRunning.add(running)
  const tools = [
    read,
    write,
    makeBash(running),
    ...(main ? [ask, show] : []),
    ...extra,
  ] as LemurTool[]
  return {
    tools,
    server: createSdkMcpServer({ name: "lemur", version: "0.0.0", tools }),
    names: tools.map((t) => `mcp__lemur__${t.name}`),
    kill: () => killAll(running),
  }
}

export const displayName = (name: string) => name.replace(/^mcp__lemur__/, "")

export type LemurTool = SdkMcpToolDefinition<any>

// A tool's input as JSON Schema, for providers that take plain function definitions.
export const jsonSchema = (t: LemurTool) => z.toJSONSchema(z.object(t.inputSchema))

// Run a tool by name outside the SDK's MCP server, validating its input first.
export async function runTool(tools: LemurTool[], name: string, args: unknown) {
  const t = tools.find((t) => t.name === name)
  if (!t) return text(`Unknown tool: ${name}`, true)
  const parsed = z.object(t.inputSchema).safeParse(args ?? {})
  if (!parsed.success) return text(`Invalid input: ${z.prettifyError(parsed.error)}`, true)
  try {
    return await t.handler(parsed.data, {})
  } catch (e) {
    return text(`Tool failed: ${(e as Error).message}`, true)
  }
}
