import { tool } from "@anthropic-ai/claude-agent-sdk"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { z } from "zod"
import { buildSystemPrompt } from "./agent"
import { compact, isFull, type Message } from "./compact"
import { lemurServer } from "./tools"
import workerPrompt from "./worker.md" with { type: "text" }

const BASE_URL = "https://api.deepseek.com"
const MODEL = "deepseek-flash"
const CONTEXT_WINDOW = 1_048_576
const MAX_STEPS = 100

// From "deepseek_api_key" (or "deepseek") in ~/.config/lemur/config.json, else DEEPSEEK_API_KEY.
export function deepseekKey(): string | undefined {
  try {
    const config = JSON.parse(readFileSync(`${homedir()}/.config/lemur/config.json`, "utf8"))
    const key = config?.deepseek_api_key ?? config?.deepseek
    if (key) return key
  } catch {}
  return process.env.DEEPSEEK_API_KEY
}

type Reply = {
  finish_reason: string
  message: Message & {
    annotations?: { url_citation?: { url: string } }[]
    server_tool_calls?: { calls: { sources?: { url: string }[]; page?: { url: string } }[] }[]
  }
}

// A reply and the conversation's size in tokens with it, or an error.
type ChatResult = (Reply & { tokens: number }) | string

const isOverflow = (r: ChatResult) =>
  typeof r === "string" && /context (length|window)|too long/i.test(r)

async function chat(body: object, signal: AbortSignal): Promise<ChatResult> {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${deepseekKey()}` },
    body: JSON.stringify({ model: MODEL, ...body }),
    signal,
  })
  if (!res.ok) return `DeepSeek API error ${res.status}: ${await res.text()}`
  const data = (await res.json()) as { choices: Reply[]; usage?: { total_tokens: number } }
  return { ...data.choices[0]!, tokens: data.usage?.total_tokens ?? 0 }
}

// DeepSeek's server-side web tools don't fire in a request that also has function tools, so
// agents get this function, which asks a separate request with only the web tools.
const webSearch = (signal: AbortSignal) =>
  tool(
    "web_search",
    "Search the web and read pages. Ask a full question; it returns an answer with source URLs. Paste URLs into the question to read those pages.",
    { question: z.string().describe("What to find out, with any URLs to read") },
    async ({ question }) => {
      const r = await chat(
        {
          messages: [{ role: "user", content: question }],
          tools: [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }],
        },
        signal,
      )
      if (typeof r === "string")
        return { content: [{ type: "text" as const, text: r }], isError: true }
      const m = r.message
      const urls = new Set([
        ...(m.annotations ?? []).flatMap((a) => (a.url_citation ? [a.url_citation.url] : [])),
        ...(m.server_tool_calls ?? []).flatMap((s) =>
          s.calls.flatMap((c) => [
            ...(c.sources ?? []).map((x) => x.url),
            ...(c.page ? [c.page.url] : []),
          ]),
        ),
      ])
      const sources = urls.size ? `\n\nSources:\n${[...urls].slice(0, 20).join("\n")}` : ""
      return {
        content: [{ type: "text" as const, text: (m.content || "(no answer)") + sources }],
        isError: false,
      }
    },
  )

const running = new Set<AbortController>()
export const stopDeepseek = () => {
  for (const c of running) c.abort()
}

type Spec = { task: string; system?: string }

// One DeepSeek agent with lemur's read, write, and bash, run until it replies without tool calls.
async function runAgent({ task, system }: Spec, signal: AbortSignal) {
  const lemur = lemurServer({ main: false })
  const all = [...lemur.tools, webSearch(signal)]
  const byName = new Map(all.map((t) => [t.name, t]))
  const tools = all.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: z.toJSONSchema(z.object(t.inputSchema)),
    },
  }))
  let messages: Message[] = [
    { role: "system", content: buildSystemPrompt(system ?? workerPrompt) },
    { role: "user", content: task },
  ]
  const shrink = () =>
    compact(messages, task, async (messages) => {
      const r = await chat({ messages, tools }, signal)
      if (typeof r === "string" || r.finish_reason !== "stop") return
      return r.message.content?.trim() || undefined
    })
  signal.addEventListener("abort", lemur.kill)
  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      let r = await chat({ messages, tools }, signal)
      if (isOverflow(r)) {
        messages = await shrink()
        r = await chat({ messages, tools }, signal)
      }
      if (typeof r === "string") return r
      const msg = r.message
      messages.push({
        role: "assistant",
        content: msg.content ?? "",
        reasoning_content: msg.reasoning_content,
        tool_calls: msg.tool_calls,
      })
      if (!msg.tool_calls?.length) return msg.content || "(no reply)"
      const results = await Promise.all(
        msg.tool_calls.map(async (call) => {
          const t = byName.get(call.function.name)
          let out: string
          try {
            if (!t) throw new Error(`Unknown tool ${call.function.name}`)
            const r = await t.handler(JSON.parse(call.function.arguments || "{}"), {})
            out = r.content
              .map((c) => (c.type === "text" ? c.text : `[${c.type} not shown]`))
              .join("\n")
          } catch (e) {
            out = `Error: ${(e as Error).message}`
          }
          return { role: "tool" as const, tool_call_id: call.id, content: out }
        }),
      )
      messages.push(...results)
      if (isFull(r.tokens, results, CONTEXT_WINDOW)) messages = await shrink()
    }
    return `Stopped after ${MAX_STEPS} steps without a final reply.`
  } finally {
    signal.removeEventListener("abort", lemur.kill)
    lemur.kill()
  }
}

const agentSpec = z.object({
  task: z
    .string()
    .describe("A complete, standalone brief: the goal, files involved, and how to check it"),
  system: z
    .string()
    .optional()
    .describe("A custom system prompt for this agent (default: a focused coding worker)"),
})

export const deepseekTool = tool(
  "deepseek",
  "Run DeepSeek Flash subagents in parallel, each with its own read, write, and bash tools plus web search and URL reading, and wait for their final replies. Pass as many agents as the work splits into. They can't see this conversation, so each task must stand alone. Give agents that edit files separate files.",
  { agents: z.array(agentSpec).min(1) },
  async ({ agents }) => {
    const controller = new AbortController()
    running.add(controller)
    try {
      const replies = await Promise.all(
        agents.map((a) =>
          runAgent(a, controller.signal).catch((e) =>
            controller.signal.aborted ? "Stopped." : `Failed: ${(e as Error).message}`,
          ),
        ),
      )
      const text = replies.map((r, i) => `<agent id="${i + 1}">\n${r}\n</agent>`).join("\n\n")
      return { content: [{ type: "text" as const, text }], isError: false }
    } finally {
      running.delete(controller)
    }
  },
)
