import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk"
import { realpathSync } from "node:fs"
import { relative } from "node:path"
import { z } from "zod"
import type { Row } from "../diff"
import type { Ev } from "../events"
import { buildSystemPrompt, effort, userMcpServers, type Agent, type AgentOut } from "./agent"
import basePrompt from "./codex.md" with { type: "text" }
import { ASK_DESCRIPTION, askSchema, askUser, killRunning } from "./tools"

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

// "/bin/zsh -lc 'ls -la'" -> "ls -la"
function shellCommand(command: string) {
  const m = command.match(/^\S*\/(?:ba|z)?sh -lc (.*)$/s)
  if (!m) return command
  const arg = m[1]!
  return arg.startsWith("'") && arg.endsWith("'") ? arg.slice(1, -1).replaceAll(`'\\''`, "'") : arg
}

// A path as shown: relative to the working directory when inside it.
function shownPath(path: string) {
  const rel = relative(realpathSync(process.cwd()), path)
  return rel && !rel.startsWith("..") ? rel : path
}

// A file change's diff as rows: a unified diff, or a new file's whole content.
function diffRows(diff: string, added: boolean): Row[] {
  if (added && !diff.startsWith("@@"))
    return diff
      .replace(/\n$/, "")
      .split("\n")
      .map((text, i) => ({ op: "+", n: i + 1, text }))
  const rows: Row[] = []
  let a = 0
  let b = 0
  for (const line of diff.split("\n")) {
    const h = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/)
    if (h) {
      if (rows.length) rows.push({ op: "..." })
      a = Number(h[1])
      b = Number(h[2])
    } else if (line.startsWith("-") && !line.startsWith("---"))
      rows.push({ op: "-", n: a++, text: line.slice(1) })
    else if (line.startsWith("+") && !line.startsWith("+++"))
      rows.push({ op: "+", n: b++, text: line.slice(1) })
    else if (line.startsWith(" ")) {
      rows.push({ op: " ", n: b++, text: line.slice(1) })
      a++
    }
  }
  return rows
}

// A message as Codex input: its text, plus the images it references attached.
function toInput(text: string) {
  const images = [...text.matchAll(/\[Image: ([^\]]+)\]/g)].map((m) => m[1]!)
  return [
    { type: "text", text, text_elements: [] },
    ...images.map((path) => ({ type: "localImage", path })),
  ]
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

// The coding agent on OpenAI, through `codex app-server` and the user's ChatGPT login.
export function startCodex(model?: string, resume?: string): Agent {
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
  // The block being streamed: an agent message's text or a reasoning item's thinking.
  let open: { id: string; kind: "text" | "thinking"; streamed: boolean } | undefined
  let reply = ""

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
  const tool = (id: string, tool: string, input: Record<string, unknown>, rows?: Row[]) =>
    emit({ k: "final", id, content: [{ tool, input, ...(rows && { rows }) }] })

  function itemStarted(item: Json) {
    if (item.type === "agentMessage") openBlock(item.id, "text")
    else if (item.type === "commandExecution")
      tool(item.id, "bash", { command: shellCommand(item.command) })
    else if (item.type === "mcpToolCall")
      tool(item.id, `mcp__${item.server}__${item.tool}`, item.arguments ?? {})
    else if (item.type === "dynamicToolCall") tool(item.id, item.tool, item.arguments ?? {})
  }

  function itemCompleted(item: Json) {
    if (item.type === "agentMessage") {
      if (open?.id !== item.id) openBlock(item.id, "text")
      if (!open!.streamed) emit({ k: "text", text: item.text })
      closeBlock()
      reply = item.text
    } else if (item.type === "reasoning") {
      if (open?.id === item.id) closeBlock()
    } else if (item.type === "fileChange" && item.status === "completed") {
      for (const c of item.changes)
        tool(
          item.id,
          "write",
          { path: shownPath(c.path) },
          diffRows(c.diff ?? "", c.kind?.type === "add"),
        )
    } else if (item.type === "webSearch" && item.query)
      tool(item.id, "web_search", { query: item.query })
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
    if (method === "item/tool/call" && p.tool === "ask") {
      const q = askSchema.safeParse(p.arguments)
      const r = q.success
        ? await askUser(q.data)
        : { content: [{ text: `Invalid input: ${z.prettifyError(q.error)}` }], isError: true }
      return write({
        id,
        result: {
          success: !r.isError,
          contentItems: [{ type: "inputText", text: r.content[0]!.text }],
        },
      })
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
    developerInstructions: buildSystemPrompt(basePrompt),
    config: { mcp_servers: mcpServers(userMcpServers()) },
  }
  const ready = (async () => {
    await request("initialize", {
      clientInfo: { name: "lemur", title: "lemur", version: "0.0.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    write({ method: "initialized" })
    const r = resume
      ? await request("thread/resume", { threadId: resume, ...threadParams, excludeTurns: true })
      : await request("thread/start", {
          ...threadParams,
          dynamicTools: [
            {
              type: "function",
              name: "ask",
              description: ASK_DESCRIPTION,
              inputSchema: z.toJSONSchema(askSchema),
            },
          ],
        })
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
    const input = toInput(text)
    if (turnId)
      try {
        await request("turn/steer", { threadId, expectedTurnId: turnId, input })
        return
      } catch {}
    const r = await request("turn/start", { threadId, input, model, effort, summary: "auto" })
    turnId ??= r.turn.id
  }

  return {
    messages: out,
    send(text) {
      sending = sending
        .then(() => deliver(text))
        .catch((e) => endTurn(false, "error_during_execution", (e as Error).message))
    },
    close() {
      closed = true
      out.end()
      proc.kill()
    },
    async interrupt() {
      killRunning()
      if (turnId) await request("turn/interrupt", { threadId, turnId })
    },
    async setModel(m) {
      model = m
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
