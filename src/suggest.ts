import { query } from "@anthropic-ai/claude-agent-sdk";

// Keep the prompt bounded: long sessions send only their most recent part.
const MAX_CHARS = 50_000;

const SYSTEM = `You predict the next message a user will send to their coding agent.
You get the conversation so far. Reply with only the user's likely next message: no quotes,
no preamble, no explanation. Match how this user writes (length, tone, casing, punctuation).
Keep it short, usually one line. If nothing is likely, reply with an empty message.`;

// Ask the latest Haiku for the user's likely next message; undefined if it fails or has none.
export async function suggest(turns: { role: "user" | "assistant"; text: string }[]) {
  let transcript = turns.map((t) => `${t.role === "user" ? "User" : "Agent"}: ${t.text.trim()}`).join("\n\n");
  if (transcript.length > MAX_CHARS) transcript = "…" + transcript.slice(-MAX_CHARS);

  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY; // same login as the main agent
  const q = query({
    prompt: `<conversation>\n${transcript}\n</conversation>\n\nThe user's next message:`,
    options: {
      model: "haiku",
      systemPrompt: SYSTEM,
      tools: [],
      maxTurns: 1,
      thinking: { type: "disabled" },
      settingSources: [],
      persistSession: false,
      env,
    },
  });
  try {
    for await (const msg of q) {
      if (msg.type === "result") {
        const text = msg.subtype === "success" ? msg.result.trim() : "";
        return text || undefined;
      }
    }
  } catch {
    return undefined;
  } finally {
    q.close();
  }
}
