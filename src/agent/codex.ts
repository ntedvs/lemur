import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk"
import { readFileSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { writeRows } from "../diff"
import type { Ev, Turn } from "../events"
import {
  defaultEffort,
  mainSession,
  userMcpServers,
  withCarry,
  type Agent,
  type AgentOut,
  type Effort,
} from "./agent"
import { stopDeepseek } from "./deepseek"
import { formatTurns } from "./suggest"
import { jsonSchema, killRunning, runTool } from "./tools"

// The Codex CLI from the pinned @openai/codex package, so its app-server protocol matches this file.
const CODEX = Bun.resolveSync("@openai/codex/bin/codex.js", import.meta.dir)

type Json = any
type Pending = { resolve: (v: Json) => void; reject: (e: Error) => void }

// The environment for the Codex CLI: without API keys, so it uses the ChatGPT login rather than
// API billing.
function codexEnv() {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  delete env.OPENAI_API_KEY
  delete env.CODEX_API_KEY
  return env
}

// mcp.json servers in Codex's config format. Codex has no SSE transport, so those are skipped.
function mcpServers(servers: Record<string, McpServerConfig>) {
  const out: Record<string, Json> = {}
  for (const [name, s] of Object.entries(servers)) {
    if ("command" in s) out[name] = { command: s.command, args: s.args ?? [], env: s.env ?? {} }
    else if (s.type === "http") out[name] = { url: s.url, http_headers: s.headers ?? {} }
  }
  return out
}

// Codex features that add tools or context of their own. All off, so the model sees only lemur's
// tools and prompt, as on Claude.
const CODEX_FEATURES_OFF = [
  "shell_tool",
  "unified_exec",
  "apply_patch_freeform",
  "view_image",
  "sleep_tool",
  "code_mode",
  "code_mode_host",
  "multi_agent",
  "multi_agent_v2",
  "apps",
  "plugins",
  "tool_suggest",
  "image_generation",
  "goals",
  "memories",
  "browser_use",
  "computer_use",
  "in_app_browser",
]

// The Codex model catalog with each model's own tool setup (code mode, sub-agents, apply_patch,
// web search, skills) turned off. Undefined when Codex hasn't cached a catalog yet.
function plainCatalog() {
  try {
    const cache = JSON.parse(readFileSync(`${homedir()}/.codex/models_cache.json`, "utf8"))
    for (const m of cache.models) {
      m.tool_mode = "direct"
      m.experimental_supported_tools = []
      m.supports_search_tool = false
      m.include_skills_usage_instructions = false
      m.include_plugin_usage_instructions = false
      m.include_apps_usage_instructions = false
      delete m.multi_agent_version
      delete m.apply_patch_tool_type
      delete m.web_search_tool_type
    }
    const path = join(tmpdir(), `lemur-codex-models-${process.pid}.json`)
    writeFileSync(path, JSON.stringify({ models: cache.models }))
    return path
  } catch {
    return undefined
  }
}

// The MCP servers in the user's own Codex config, turned off: lemur's come from mcp.json.
function codexOwnServersOff() {
  try {
    const config = Bun.TOML.parse(readFileSync(`${homedir()}/.codex/config.toml`, "utf8")) as Json
    const out: Record<string, Json> = {}
    for (const [name, s] of Object.entries(config.mcp_servers ?? {}))
      out[name] = { ...(s as Json), enabled: false }
    return out
  } catch {
    return {}
  }
}

function codexConfig() {
  const catalog = plainCatalog()
  return {
    web_search: "disabled",
    include_apply_patch_tool: false,
    include_permissions_instructions: false,
    include_apps_instructions: false,
    include_collaboration_mode_instructions: false,
    project_doc_max_bytes: 0,
    skills: { bundled: { enabled: false } },
    features: Object.fromEntries(CODEX_FEATURES_OFF.map((f) => [f, false])),
    mcp_servers: { ...codexOwnServersOff(), ...mcpServers(userMcpServers()) },
    ...(catalog && { model_catalog_json: catalog }),
  }
}

// JSON with object keys sorted, to compare values regardless of key order.
function canonical(v: Json): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`
  return JSON.stringify(v)
}

// What a thread's prompt and tools are, to compare a thread with the current ones.
const setup = (base: string, tools: Json[]) =>
  canonical({
    base,
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  })

// A Codex thread's rollout file: its first line holds the prompt and tools it was started with,
// which Codex keeps for the thread's whole life.
function rollout(path: string) {
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean)
  const meta = JSON.parse(lines[0]!).payload
  const turns: Turn[] = []
  for (const line of lines) {
    const p = JSON.parse(line)
    if (p.type !== "response_item" || p.payload?.type !== "message") continue
    const role = p.payload.role
    if (role !== "user" && role !== "assistant") continue
    const text = (p.payload.content ?? [])
      .map((c: Json) => c.text ?? "")
      .join("")
      .trim()
    if (text && !/^<(environment_context|turn_aborted)/.test(text)) turns.push({ role, text })
  }
  return {
    setup: setup(meta.base_instructions?.text, meta.dynamic_tools ?? []),
    turns,
  }
}

// A queue read as an async iterable.
function channel<T>() {
  const items: T[] = []
  let wake: (() => void) | undefined
  let ended = false
  return {
    push(x: T) {
      items.push(x)
      wake?.()
    },
    end() {
      ended = true
      wake?.()
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        while (items.length) yield items.shift()!
        if (ended) return
        await new Promise<void>((r) => (wake = r))
        wake = undefined
      }
    },
  }
}

// The coding agent on OpenAI, through `codex app-server` and the user's ChatGPT login, with the
// same tools and prompt as on Claude.
export function startCodex(
  model?: string,
  resume?: string,
  delegate = false,
  effort: Effort = defaultEffort,
): Agent {
  const { tools, prompt } = mainSession(delegate)
  const proc = Bun.spawn([process.execPath, CODEX, "app-server"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env: codexEnv(),
  })
  const out = channel<AgentOut>()
  const emit = (ev: Ev) => out.push({ t: "ev", ev })
  const pending = new Map<number, Pending>()
  let nextId = 1
  let closed = false

  const write = (msg: object) => {
    if (!closed) proc.stdin.write(`${JSON.stringify(msg)}\n`)
  }
  const request = (method: string, params: Json) =>
    new Promise<Json>((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      write({ id, method, params })
    })

  let threadId = ""
  let turnId: string | undefined
  let usage: { tokens: number; window: number } | undefined
  // The usage from before the compaction that's running.
  let beforeCompact: typeof usage
  // The block being streamed: an agent message's text or a reasoning item's thinking.
  let open: { id: string; kind: "text" | "thinking"; streamed: boolean } | undefined
  let reply = ""
  // The conversation of a replaced thread, handed to the new one with the next message.
  let carry: string | undefined

  function openBlock(id: string, kind: "text" | "thinking") {
    if (open?.id === id) return
    closeBlock()
    open = { id, kind, streamed: false }
    emit({ k: "start", block: kind })
  }
  function closeBlock() {
    if (!open) return
    if (open.kind === "thinking") emit({ k: "thinking", text: "\n\n" })
    emit({ k: "stop" })
    open = undefined
  }
  function endTurn(ok: boolean, subtype: string, message?: string) {
    closeBlock()
    turnId = undefined
    if (message) emit({ k: "notice", text: message })
    if (!ok) emit({ k: "error", subtype })
    out.push({ t: "result", ok, subtype, text: ok ? reply : undefined })
    reply = ""
  }
  const tool = (id: string, tool: string, input: Record<string, unknown>) =>
    emit({
      k: "final",
      id,
      content: [{ tool, input, ...(tool === "write" && { rows: writeRows(input) }) }],
    })

  function itemStarted(item: Json) {
    if (item.type === "agentMessage") openBlock(item.id, "text")
    else if (item.type === "mcpToolCall")
      tool(item.id, `mcp__${item.server}__${item.tool}`, item.arguments ?? {})
    else if (item.type === "dynamicToolCall") tool(item.id, item.tool, item.arguments ?? {})
    else if (item.type === "contextCompaction") {
      closeBlock()
      beforeCompact = usage
      out.push({ t: "compacting", on: true })
    }
  }

  function itemCompleted(item: Json) {
    if (item.type === "agentMessage") {
      if (open?.id !== item.id) openBlock(item.id, "text")
      if (!open!.streamed) emit({ k: "text", text: item.text })
      closeBlock()
      reply = item.text
    } else if (item.type === "reasoning") {
      if (open?.id === item.id) closeBlock()
    } else if (item.type === "contextCompaction") {
      out.push({ t: "compacting", on: false })
      const after = usage === beforeCompact ? undefined : usage?.tokens
      emit({ k: "compacted", before: beforeCompact?.tokens, after })
    }
  }

  function delta(itemId: string, kind: "text" | "thinking", text: string) {
    openBlock(itemId, kind)
    open!.streamed = true
    emit(kind === "text" ? { k: "text", text } : { k: "thinking", text })
  }

  function notification(method: string, p: Json) {
    if (p?.threadId && threadId && p.threadId !== threadId) return
    switch (method) {
      case "turn/started":
        turnId = p.turn.id
        return
      case "item/started":
        return itemStarted(p.item)
      case "item/completed":
        return itemCompleted(p.item)
      case "item/agentMessage/delta":
        return delta(p.itemId, "text", p.delta)
      case "item/reasoning/summaryTextDelta":
        return delta(p.itemId, "thinking", p.delta.replaceAll("**", ""))
      case "item/reasoning/summaryPartAdded":
        if (open?.id === p.itemId && open?.streamed) emit({ k: "thinking", text: "\n\n" })
        return
      case "thread/tokenUsage/updated":
        if (p.tokenUsage.modelContextWindow)
          usage = { tokens: p.tokenUsage.last.totalTokens, window: p.tokenUsage.modelContextWindow }
        return
      case "model/rerouted":
        model = p.toModel
        out.push({ t: "init", model: p.toModel })
        return
      case "error":
        if (!p.willRetry) emit({ k: "notice", text: p.error.message })
        return
      case "turn/completed": {
        const { status, error } = p.turn
        if (status === "completed") return endTurn(true, "success")
        if (status === "interrupted") return endTurn(false, "interrupted")
        return endTurn(false, "error_during_execution", error?.message)
      }
    }
  }

  async function serverRequest(id: number, method: string, p: Json) {
    if (method === "item/tool/call") {
      const r = await runTool(tools.tools, p.tool, p.arguments)
      const contentItems = r.content.flatMap((c): Json[] =>
        c.type === "text"
          ? [{ type: "inputText", text: c.text }]
          : c.type === "image"
            ? [{ type: "inputImage", imageUrl: `data:${c.mimeType};base64,${c.data}` }]
            : [],
      )
      return write({ id, result: { success: !r.isError, contentItems } })
    }
    write({ id, error: { code: -32601, message: `lemur doesn't handle ${method}` } })
  }

  async function read() {
    let buf = ""
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      buf += chunk
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        let msg: Json
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg.method && msg.id !== undefined) void serverRequest(msg.id, msg.method, msg.params)
        else if (msg.method) notification(msg.method, msg.params)
        else {
          const p = pending.get(msg.id)
          pending.delete(msg.id)
          if (msg.error) p?.reject(new Error(msg.error.message))
          else p?.resolve(msg.result)
        }
      }
    }
    if (!closed) {
      if (turnId) endTurn(false, "error_during_execution", "Codex stopped unexpectedly")
      out.end()
    }
  }
  void read()

  const threadParams = {
    model,
    cwd: process.cwd(),
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    baseInstructions: prompt,
    config: codexConfig(),
  }
  const ready = (async () => {
    await request("initialize", {
      clientInfo: { name: "lemur", title: "lemur", version: "0.0.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    write({ method: "initialized" })
    const dynamicTools = tools.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      inputSchema: jsonSchema(t),
    }))
    const start = () => request("thread/start", { ...threadParams, dynamicTools })
    let r = resume
      ? await request("thread/resume", { threadId: resume, ...threadParams, excludeTurns: true })
      : await start()
    // A thread started with other tools or another prompt can't be updated, so its conversation
    // moves to a new thread that has the current ones.
    if (resume && r.thread.path) {
      let old: ReturnType<typeof rollout> | undefined
      try {
        old = rollout(r.thread.path)
      } catch {}
      if (old && old.setup !== setup(prompt, dynamicTools)) {
        carry = formatTurns(old.turns) || undefined
        r = await start()
      }
    }
    threadId = r.thread.id
    model = r.model
    out.push({ t: "session", id: threadId })
    out.push({ t: "init", model: r.model, effort })
  })()
  ready.catch((e) => {
    emit({ k: "notice", text: `Codex didn't start: ${(e as Error).message}` })
    out.push({ t: "result", ok: false, subtype: "error_during_execution" })
  })

  // Messages go out in order: into the running turn if there is one, else as a new turn.
  let sending = Promise.resolve()
  async function deliver(text: string) {
    await ready
    const input = [{ type: "text", text: carry ? withCarry(carry, text) : text, text_elements: [] }]
    carry = undefined
    if (turnId)
      try {
        await request("turn/steer", { threadId, expectedTurnId: turnId, input })
        return
      } catch {}
    const r = await request("turn/start", { threadId, input, model, effort, summary: "auto" })
    turnId ??= r.turn.id
  }

  function enqueue(fn: () => Promise<void>) {
    sending = sending
      .then(fn)
      .catch((e) => endTurn(false, "error_during_execution", (e as Error).message))
  }

  return {
    messages: out,
    send: (text) => enqueue(() => deliver(text)),
    compact: () =>
      enqueue(async () => {
        await ready
        if (carry) throw new Error("Nothing to compact yet")
        await request("thread/compact/start", { threadId })
      }),
    close() {
      closed = true
      killRunning()
      stopDeepseek()
      out.end()
      proc.kill()
    },
    async interrupt() {
      killRunning()
      stopDeepseek()
      if (turnId) await request("turn/interrupt", { threadId, turnId })
    },
    async setModel(m) {
      model = m
    },
    async setEffort(e) {
      effort = e
    },
    context: async () =>
      usage && model ? { percentage: (usage.tokens / usage.window) * 100, model } : undefined,
    async usage() {
      const r = await request("account/rateLimits/read", {})
      const windows = [r.rateLimits?.primary, r.rateLimits?.secondary].filter(Boolean)
      return windows.length ? Math.max(...windows.map((w: Json) => w.usedPercent)) : undefined
    },
  }
}
