import { query, type EffortLevel, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import systemPrompt from "./system.md" with { type: "text" };
import { server, toolNames } from "./tools";

export function startAgent() {
  const pending: SDKUserMessage[] = [];
  let wake: (() => void) | null = null;

  async function* input(): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (pending.length) yield pending.shift()!;
      await new Promise<void>((r) => (wake = r));
    }
  }

  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;

  const q = query({
    prompt: input(),
    options: {
      model: "opus",
      // "summarized" streams thinking text; the default may omit it.
      thinking: { type: "adaptive", display: "summarized" },
      ...(process.env.LEMUR_EFFORT && { effort: process.env.LEMUR_EFFORT as EffortLevel }),
      systemPrompt,
      tools: [],
      allowedTools: toolNames,
      mcpServers: { lemur: server },
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      includePartialMessages: true,
      settingSources: [],
      env,
    },
  });

  return {
    messages: q as AsyncIterable<SDKMessage>,
    send(text: string) {
      pending.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
      wake?.();
      wake = null;
    },
    close: () => q.close(),
  };
}
