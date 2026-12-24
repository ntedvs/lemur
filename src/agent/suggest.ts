import { query } from "@anthropic-ai/claude-agent-sdk"
import type { Turn } from "../events"
import { sdkEnv } from "./claude"

// Keep the prompt bounded: long sessions send only their most recent part.
const MAX_CHARS = 50_000

const SUGGEST_SYSTEM = `Predict the human user's next message in their own words, under 20 words. Never mimic automatic notifications. If there's no clear follow-up, reply with only NONE. Output only the message. Do not use tools.`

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
  const message = text?.trim()
  return message && !/^NONE\.?$/i.test(message) ? message : undefined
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
