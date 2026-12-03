import { query } from "@anthropic-ai/claude-agent-sdk"
import type { Turn } from "../events"
import { sdkEnv } from "./agent"

// Keep the prompt bounded: long sessions send only their most recent part.
const MAX_CHARS = 50_000

// What Haiku replies when it has nothing to suggest (it can't reliably send an empty reply).
const NONE = "NONE"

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

const COMPLETE_SYSTEM = `A user is partway through typing a message to their coding agent.
You get the conversation so far and the text they've typed. Your job is to type the next few
words for them, as autocomplete.

First decide whether to suggest anything. Suggest ${NONE} when:
- the typed text already reads as a complete question, request, or sentence, even without
  ending punctuation ("what should we work on next" is complete), or
- you're not fairly sure how it continues.
A wrong or padded suggestion is worse than none.

Otherwise, write only the missing words that finish the current thought: usually two to six
words, never a second clause or thought. Write as the user, in first person ("when I type",
not "when the user types"), matching their casing and punctuation. Never restate or
paraphrase what they've typed. If you're told how the next word starts, your first word must
start with exactly those letters.

Reply with nothing but <rest>the missing words</rest>, or <rest>${NONE}</rest>. No reasoning,
quotes, or notes outside the tags.

Examples (made-up; base yours on the actual conversation):
- typed "can you rename the ", next word starts with "confi": <rest>config loader to loadSettings</rest>
- typed "the login page breaks when ": <rest>the password is empty</rest>
- typed "what's left to do on the parser ": <rest>${NONE}</rest>
- typed "why did you delete that file": <rest>${NONE}</rest>`

// Longest completion worth showing; anything longer is a second thought or a ramble.
const MAX_WORDS = 10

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

// The reply as a suggestion, or undefined when it's empty or says there's none.
function usable(text: string | undefined) {
  const t = text?.trim()
  return t && t !== NONE ? t : undefined
}

// The likely rest of `typed`, the message being written; undefined if it fails or has none.
export async function complete(turns: Turn[], typed: string) {
  // Text ending a sentence is finished; there's nothing to complete.
  if (/[?.!]\s*$/.test(typed)) return undefined
  // Haiku works in whole words, not letters, so it can't reliably continue from inside a
  // half-typed word. It sees the text up to that word plus the word's start, writes from the
  // next whole word on, and the letters already typed are cut off its reply.
  const word = typed.match(/\S*$/)![0]
  const before = typed.slice(0, typed.length - word.length)
  const hint = word
    ? `The next word starts with "${word}", so your reply begins with those letters: ${word}… `
    : ""
  const text = await ask(
    COMPLETE_SYSTEM,
    `<conversation>\n${transcript(turns)}\n</conversation>\n\n<typed>${before}</typed>\n\n${hint}Reply with <rest>…</rest>:`,
  )
  // Only what's inside the tags counts, so any reasoning Haiku writes around them is dropped.
  const rest = text?.match(/<rest>([^\n]*?)<\/rest>/)?.[1]
  const reply = usable(rest)
  if (!reply?.startsWith(word) || reply.split(/\s+/).length > MAX_WORDS) return undefined
  return reply.slice(word.length) || undefined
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
