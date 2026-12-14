import { query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import { toEvents } from "../events"
import { buildSystemPrompt, effort, userMcpServers, type Agent, type AgentOut } from "./agent"
import { deepseekKey, deepseekTool, stopDeepseek } from "./deepseek"
import { delegateTools, MAIN_MODEL } from "./delegate"
import delegatePrompt from "./delegate.md" with { type: "text" }
import basePrompt from "./system.md" with { type: "text" }
import { killRunning, lemurServer } from "./tools"

// The environment for the SDK's Claude Code process: without ANTHROPIC_API_KEY, so it uses the
// claude.ai login rather than API billing.
export function sdkEnv() {
  const env = { ...process.env }
  delete env.ANTHROPIC_API_KEY
  env.ENABLE_CLAUDEAI_MCP_SERVERS = "false"
  return env
}

async function* toOut(messages: AsyncIterable<SDKMessage>): AsyncGenerator<AgentOut> {
  for await (const msg of messages) {
    if ("session_id" in msg && msg.session_id) yield { t: "session", id: msg.session_id }
    if (msg.type === "system" && msg.subtype === "init")
      yield { t: "init", model: msg.model, effort: msg.effort }
    for (const ev of toEvents(msg)) yield { t: "ev", ev }
    if (msg.type === "result")
      yield {
        t: "result",
        ok: msg.subtype === "success",
        subtype: msg.subtype,
        text: msg.subtype === "success" ? msg.result : undefined,
      }
  }
}

// The coding agent on Claude: a long-running query fed messages as they're sent. With
// `delegate`, it's the main session of delegate mode and hands bigger work to background tasks.
export function startClaude(model?: string, resume?: string, delegate = false): Agent {
  model ??= delegate ? MAIN_MODEL : "opus"
  const pending: SDKUserMessage[] = []
  let wake: (() => void) | null = null

  async function* input(): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (pending.length) yield pending.shift()!
      await new Promise<void>((r) => (wake = r))
    }
  }

  const extraServers = userMcpServers()
  const tools = lemurServer({
    extra: [...(delegate ? delegateTools : []), ...(deepseekKey() ? [deepseekTool] : [])],
  })
  const q = query({
    prompt: input(),
    options: {
      model,
      // "summarized" streams thinking text; the default may omit it.
      thinking: { type: "adaptive", display: "summarized" },
      effort,
      systemPrompt: buildSystemPrompt(delegate ? `${basePrompt}\n${delegatePrompt}` : basePrompt),
      tools: [],
      allowedTools: [...tools.names, ...Object.keys(extraServers).map((n) => `mcp__${n}`)],
      mcpServers: { ...extraServers, lemur: tools.server },
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      includePartialMessages: true,
      settingSources: [],
      env: sdkEnv(),
      resume,
    },
  })

  return {
    messages: toOut(q),
    send(text) {
      pending.push({
        type: "user",
        message: { role: "user", content: text },
        parent_tool_use_id: null,
      })
      wake?.()
      wake = null
    },
    close: () => {
      killRunning()
      stopDeepseek()
      q.close()
    },
    interrupt: async () => {
      killRunning()
      stopDeepseek()
      await q.interrupt()
    },
    setModel: (model) => q.setModel(model),
    context: () => q.getContextUsage({ detail: "summary" }),
    usage: async () => {
      const u = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
        skipBehaviors: true,
      })
      return u.rate_limits?.five_hour?.utilization ?? undefined
    },
  }
}
