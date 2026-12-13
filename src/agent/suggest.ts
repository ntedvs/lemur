import { query } from "@anthropic-ai/claude-agent-sdk"
import type { Turn } from "../events"
import { sdkEnv } from "./claude"

// Keep the prompt bounded: long sessions send only their most recent part.
const MAX_CHARS = 50_000

const SUGGEST_SYSTEM = `You predict the user's next message in a chat with their coding agent.
Reply with only that message, written as the user, in their style. Never write as the agent:
no reporting work, offering to do things, or asking how something went. It goes straight into
their input box, so no quotes, labels, or notes. Keep it short and plain: usually a few
words. If the agent just asked something, answer it briefly. Always suggest something.`

export function formatTurns(turns: Turn[]) {
  const t = turns
    .map((t) => `${t.role === "user" ? "User" : "Agent"}: ${t.text.trim()}`)
    .join("\n\n")
  return t.length > MAX_CHARS ? "..." + t.slice(-MAX_CHARS) : t
}

// Ask the latest Haiku for the user's likely next message; undefined if it fails or has none.
export async function suggest(turns: Turn[]) {
  const text = await ask(
    SUGGEST_SYSTEM,
    `<conversation>\n${formatTurns(turns)}\n</conversation>\n\nThe user's next message, written as the user:`,
  )
  return text?.trim() || undefined
}

const SUMMARY_SYSTEM = `You title coding sessions for a list the user picks from to resume one.
Reply with only the title: one plain line of about 6 to 12 words, lowercase, no quotes or
ending period. Say what the session worked on specifically enough to tell it apart from
similar sessions: name the feature, file, or bug, and what was done to it. Prefer the main
task over side questions.`

// A short title for a session; undefined if it fails.
export async function summarize(turns: Turn[]) {
  const text = await ask(
    SUMMARY_SYSTEM,
    `<conversation>\n${formatTurns(turns)}\n</conversation>\n\nThe session's title:`,
  )
  return text?.trim().split("\n")[0] || undefined
}

// One Haiku reply to `prompt`; undefined if it fails.
async function ask(system: string, prompt: string) {
  const q = query({
    prompt,
    options: {
      model: "haiku",
      systemPrompt: system,
      tools: [],
      maxTurns: 1,
      thinking: { type: "disabled" },
      settingSources: [],
      persistSession: false,
      env: sdkEnv(),
    },
  })
  try {
    for await (const msg of q) {
      if (msg.type === "result") return msg.subtype === "success" ? msg.result : undefined
    }
  } catch {
    return undefined
  } finally {
    q.close()
  }
}
