export type Message = {
  role: "system" | "user" | "assistant" | "tool"
  content: string | null
  reasoning_content?: string
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[]
  tool_call_id?: string
}

// Room kept free for the next reply and for writing the summary.
const RESERVE_SHARE = 0.15
const TOKENS_PER_CHAR = 0.3
// Recent conversation kept word for word beside the summary, about 20k tokens.
const KEEP_CHARS = 65_000
// What's left of a tool result once it's clipped.
const CLIP_CHARS = 2_000

const SUMMARY_PROMPT = `Your context is almost full. Write a summary of the work so far for another agent that will finish the task. It will see the original task, your summary, and only the last few steps.

Use these sections, leaving out empty ones:

## Done
## In progress
## Next steps
## Decisions
Each with its reason.
## Relevant files
At most 15 paths, each with why it matters.
## Key facts
What the next agent needs and can't easily find again.

Use short bullets. Keep exact paths, names, commands, and error messages. If there's an earlier summary, merge it in, and drop what's no longer true. Don't continue the task or call tools. Reply with only the summary.`

const size = (m: Message) =>
  (m.content?.length ?? 0) +
  (m.reasoning_content?.length ?? 0) +
  (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0)

// Whether a conversation is due for compaction: `tokens` is its size as of the last reply, and
// `added` are the messages since.
export const isFull = (tokens: number, added: Message[], window: number) =>
  tokens + added.reduce((n, m) => n + size(m), 0) * TOKENS_PER_CHAR > window * (1 - RESERVE_SHARE)

function clip(m: Message): Message {
  if (m.role !== "tool" || !m.content || m.content.length <= CLIP_CHARS) return m
  const half = CLIP_CHARS / 2
  const cut = m.content.length - CLIP_CHARS
  return {
    ...m,
    content: `${m.content.slice(0, half)}\n[${cut} characters removed]\n${m.content.slice(-half)}`,
  }
}

// The last steps that fit in KEEP_CHARS. A step is an assistant message with its tool results,
// which can't be sent without each other.
function recent(messages: Message[]) {
  let start = messages.length
  let total = 0
  for (let i = messages.length - 1; i >= 2; i--) {
    total += size(messages[i]!)
    if (total > KEEP_CHARS) break
    if (messages[i]!.role === "assistant") start = i
  }
  return messages.slice(start)
}

// Shrink an agent's conversation (system prompt, task, then steps) to its task, a summary, and
// the latest steps. `ask` sends a conversation and returns the reply's text, or undefined if it
// failed. The first try sends the conversation unchanged, so it's read from the prompt cache; if
// that fails, long tool results are clipped. With no summary at all, the clipped steps remain.
export async function compact(
  messages: Message[],
  task: string,
  ask: (messages: Message[]) => Promise<string | undefined>,
): Promise<Message[]> {
  const prompt: Message = { role: "user", content: SUMMARY_PROMPT }
  const clipped = messages.map(clip)
  const summary = (await ask([...messages, prompt])) ?? (await ask([...clipped, prompt]))
  if (!summary) return clipped
  return [
    messages[0]!,
    {
      role: "user",
      content: `${task}\n\n<progress_summary>\n${summary}\n</progress_summary>\n\nThe summary covers your work on this task so far. Continue from it without redoing finished work.`,
    },
    ...recent(messages),
  ]
}
