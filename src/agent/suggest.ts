import { query } from "@anthropic-ai/claude-agent-sdk"
import type { Turn } from "../events"
import { sdkEnv } from "./agent"

// Keep the prompt bounded: long sessions send only their most recent part.
const MAX_CHARS = 50_000

const SUGGEST_SYSTEM = `You predict the next message the user will send in a chat with their coding agent.
The user is the human: they give instructions, ask questions, and react to the agent's work.
The agent is the AI that answers and does the work. You get the conversation so far.

Write the user's next message, as the user, in their voice: for example a follow-up request,
a question about what the agent just did, or a reaction to it. Never write as the agent: no
reporting on work done, no offering to do things, no asking the user how something turned out.

Your reply is put into the user's input box as-is, ready to send, so reply with only that
message: no quotes, labels, preamble, alternatives, or notes about it. Plain text, no markdown.
Write it the way they write (length, tone, casing, punctuation) without describing how they
write. Keep it to the point: plain and direct, the way someone actually types to get work
done. No cute or catchy phrasing, jokes, enthusiasm, or filler. Usually a few words to one
short line; never longer than the user's own messages tend to be. Don't be redundant: don't
repeat what the conversation already says or restate the agent's words back. If the agent
just asked a question, answer it the way a person would, as briefly as it allows: "yes", not
"yes, I want you to build it".

Always suggest something: if you're unsure, give the most likely short reply.`

function transcript(turns: Turn[]) {
  const t = turns
    .map((t) => `${t.role === "user" ? "User" : "Agent"}: ${t.text.trim()}`)
    .join("\n\n")
  return t.length > MAX_CHARS ? "…" + t.slice(-MAX_CHARS) : t
}

// Ask the latest Haiku for the user's likely next message; undefined if it fails or has none.
export async function suggest(turns: Turn[]) {
  const text = await ask(
    SUGGEST_SYSTEM,
    `<conversation>\n${transcript(turns)}\n</conversation>\n\nThe user's next message, written as the user:`,
  )
  return text?.trim() || undefined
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
