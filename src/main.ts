#!/usr/bin/env bun
import { startAgent } from "./agent";
import { displayName } from "./tools";
import { createTui } from "./tui";

const agent = startAgent();

let first = true;
const tui = createTui(
  (text) => {
    // Blank (untinted) line separating the user's message from the replies around it.
    tui.line(`${first ? "" : "\n"}${tui.tint(`\n${text}\n`)}\n`);
    first = false;
    agent.send(text);
  },
  () => {
    tui.stop();
    agent.close();
    process.exit(0);
  },
);

function summarize(input: Record<string, unknown>) {
  const v = input.command ?? input.path ?? "";
  const s = String(v).split("\n")[0]!;
  return s.length > 80 ? s.slice(0, 77) + "..." : s;
}

for await (const msg of agent.messages) {
  if (msg.type === "stream_event") {
    const e = msg.event;
    if (e.type === "content_block_delta" && e.delta.type === "text_delta") tui.print(e.delta.text);
    // Dim each line separately so partial-line redraws keep their styling.
    if (e.type === "content_block_delta" && e.delta.type === "thinking_delta")
      tui.print(e.delta.thinking.split("\n").map((l) => (l ? tui.dim(l) : l)).join("\n"));
    if (e.type === "content_block_stop") tui.endLine();
  } else if (msg.type === "assistant") {
    for (const block of msg.message.content) {
      if (block.type === "tool_use")
        tui.line(tui.dim(`• ${displayName(block.name)} ${summarize(block.input as Record<string, unknown>)}`));
    }
  } else if (msg.type === "result" && msg.subtype !== "success") {
    tui.line(`error: ${msg.subtype}`);
  }
}
