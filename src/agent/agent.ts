import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import type { Ev } from "../events"
import { startClaude } from "./claude"
import { startCodex } from "./codex"
import { deepseekKey, deepseekTool } from "./deepseek"
import { delegateTools } from "./delegate"
import delegatePrompt from "./delegate.md" with { type: "text" }
import basePrompt from "./system.md" with { type: "text" }
import { lemurServer } from "./tools"

export type Provider = "claude" | "openai"

export const efforts = ["low", "medium", "high", "xhigh", "max"] as const
export type Effort = (typeof efforts)[number]
export const defaultEffort: Effort = "medium"

// What an agent emits, the same for every provider.
export type AgentOut =
  | { t: "session"; id: string }
  | { t: "init"; model: string; effort?: string | null }
  | { t: "ev"; ev: Ev }
  | { t: "compacting"; on: boolean }
  | { t: "result"; ok: boolean; text?: string; subtype: string }

export type Agent = {
  messages: AsyncIterable<AgentOut>
  send(text: string): void
  // Replace the conversation so far with a summary, between turns; it ends with a result like a
  // turn does. Agents also do this on their own when the context window fills up. Only Claude
  // takes a `focus`, what the summary should keep.
  compact(focus?: string): void
  close(): void
  // Stop the current turn; it still ends with a result.
  interrupt(): Promise<void>
  // Context window usage (percentage) and model, when the provider reports it.
  context(): Promise<{ percentage: number; model: string } | undefined>
  // Percentage of the plan's usage limit used, when the provider reports it: Claude's five-hour
  // window, or the fullest of Codex's windows.
  usage(): Promise<number | undefined>
  // Use another model of the same provider from the next turn on.
  setModel(model: string): Promise<void>
  // Use another reasoning effort from the next turn on.
  setEffort(effort: Effort): Promise<void>
}

// The main session's tools and prompt, the same for every provider. `delegate` adds the tools
// that hand work to background tasks.
export function mainSession(delegate: boolean) {
  const tools = lemurServer({
    extra: [...(delegate ? delegateTools : []), ...(deepseekKey() ? [deepseekTool] : [])],
  })
  const prompt = buildSystemPrompt(delegate ? `${basePrompt}\n${delegatePrompt}` : basePrompt)
  return { tools, prompt }
}

// `delegate` starts the main session of delegate mode.
export function startAgent(
  provider: Provider = "claude",
  model?: string,
  resume?: string,
  delegate = false,
  effort: Effort = defaultEffort,
): Agent {
  return provider === "openai"
    ? startCodex(model, resume, delegate, effort)
    : startClaude(model, resume, delegate, effort)
}

// A message for an agent that takes over a conversation from another provider.
export const withCarry = (carry: string, text: string) =>
  `<previous_conversation>\n${carry}\n</previous_conversation>\n\nThat was this conversation so far, with another model. Continue from it.\n\n${text}`

const CLAUDE_ALIASES = ["opus", "sonnet", "haiku"]

// The models Codex lists for the user's account, from the CLI's cache.
function codexModels(): string[] {
  try {
    const cache = JSON.parse(readFileSync(`${homedir()}/.codex/models_cache.json`, "utf8"))
    return cache.models
      .filter((m: { visibility?: string }) => m.visibility !== "hide")
      .map((m: { slug: string }) => m.slug)
  } catch {
    return []
  }
}

const version = (slug: string) => (slug.match(/\d+/g) ?? []).map(Number)
function newer(a: string, b: string) {
  const [va, vb] = [version(a), version(b)]
  for (let i = 0; i < Math.max(va.length, vb.length); i++)
    if ((va[i] ?? 0) !== (vb[i] ?? 0)) return (va[i] ?? 0) > (vb[i] ?? 0) ? a : b
  return a
}

// A model by name: a Claude alias ("opus") or id, a Codex model id, or a Codex family ("sol"),
// which picks its newest model. A version can follow an alias or family ("opus 5.5", "sol 6.1").
// Undefined when nothing matches; Claude ids are only checked by the agent's setModel.
export function resolveModel(name: string): { provider: Provider; model: string } | undefined {
  const n = name.trim().toLowerCase()
  if (CLAUDE_ALIASES.includes(n) || n.startsWith("claude-")) return { provider: "claude", model: n }
  const slugs = codexModels()
  if (slugs.includes(n)) return { provider: "openai", model: n }
  const [, base, wanted] = n.match(/^([a-z]+)\s+(\d+(?:\.\d+)*)$/) ?? [undefined, n]
  if (wanted && CLAUDE_ALIASES.includes(base!))
    return { provider: "claude", model: `claude-${base}-${wanted.replaceAll(".", "-")}` }
  const family = slugs.filter((s) => {
    const parts = s.split("-")
    return parts.includes(base!) && (!wanted || parts.includes(wanted))
  })
  return family.length ? { provider: "openai", model: family.reduce(newer) } : undefined
}

// The user's global instructions, ~/.config/lemur/AGENTS.md, appended to the system prompt if present.
function userInstructions() {
  try {
    return readFileSync(`${homedir()}/.config/lemur/AGENTS.md`, "utf8").trim()
  } catch {
    return ""
  }
}

export function buildSystemPrompt(base: string) {
  const extra = userInstructions()
  return extra ? `${base}\n\n# User instructions (~/.config/lemur/AGENTS.md)\n\n${extra}\n` : base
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
