import {
  query,
  type EffortLevel,
  type McpServerConfig,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import basePrompt from "./system.md" with { type: "text" }
import { killRunning, server, toolNames } from "./tools"

// The user's global instructions, ~/.config/lemur/AGENTS.md, appended to the system prompt if present.
function userInstructions() {
  try {
    return readFileSync(`${homedir()}/.config/lemur/AGENTS.md`, "utf8").trim()
  } catch {
    return ""
  }
}

// Extra MCP servers from ~/.config/lemur/mcp.json, listed under a top-level "servers" key.
export function userMcpServers(): Record<string, McpServerConfig> {
  let raw: string
  try {
    raw = readFileSync(`${homedir()}/.config/lemur/mcp.json`, "utf8")
  } catch {
    return {}
  }
  try {
    const servers = JSON.parse(raw)?.servers ?? {}
    delete servers.lemur
    return servers
  } catch (e) {
    process.stderr.write(`lemur: ignoring ~/.config/lemur/mcp.json: ${(e as Error).message}\n`)
    return {}
  }
}

function buildSystemPrompt() {
  const extra = userInstructions()
  return extra
    ? `${basePrompt}\n\n# User instructions (~/.config/lemur/AGENTS.md)\n\n${extra}\n`
    : basePrompt
}

export const effort: EffortLevel = "medium"

// The environment for the SDK's Claude Code process: without ANTHROPIC_API_KEY, so it uses the
// claude.ai login rather than API billing.
export function sdkEnv() {
  const env = { ...process.env }
  delete env.ANTHROPIC_API_KEY
  env.ENABLE_CLAUDEAI_MCP_SERVERS = "false"
  return env
}

// The coding agent: a long-running query fed messages as they're sent.
export function startAgent(resume?: string) {
  const pending: SDKUserMessage[] = []
  let wake: (() => void) | null = null

  async function* input(): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (pending.length) yield pending.shift()!
      await new Promise<void>((r) => (wake = r))
    }
  }

  const extraServers = userMcpServers()
  const q = query({
    prompt: input(),
    options: {
      model: "opus",
      // "summarized" streams thinking text; the default may omit it.
      thinking: { type: "adaptive", display: "summarized" },
      effort,
      systemPrompt: buildSystemPrompt(),
      tools: [],
      allowedTools: [...toolNames, ...Object.keys(extraServers).map((n) => `mcp__${n}`)],
      mcpServers: { ...extraServers, lemur: server },
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      includePartialMessages: true,
      settingSources: [],
      env: sdkEnv(),
      resume,
    },
  })

  return {
    messages: q as AsyncIterable<SDKMessage>,
    send(text: string) {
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
      q.close()
    },
    // Stop the current turn; the SDK still ends it with a result message.
    interrupt: () => {
      killRunning()
      return q.interrupt()
    },
    // Current context window usage (percentage) and model, from the last response's usage.
    context: () => q.getContextUsage({ detail: "summary" }),
    // Percentage of the claude.ai five-hour usage window used, or undefined when not available.
    fiveHourUsage: async () => {
      const u = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
        skipBehaviors: true,
      })
      return u.rate_limits?.five_hour?.utilization ?? undefined
    },
  }
}
