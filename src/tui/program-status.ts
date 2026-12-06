// Program Status Protocol (OSC 7501): tells the terminal whether lemur is idle, working, done,
// or failed, so it can badge the tab or send a notification.
// Spec: https://www.superlogical.com/rex/docs/build/program-status

type State = "idle" | "working" | "done" | "blocked" | "error" | "clear"
// With "blocked": what the user needs to do.
type Kind = "permission" | "question" | "auth"

const b64 = (s: string) => Buffer.from(s).toString("base64")

function oneLine(s: string, max = 200) {
  const line = s.replace(/\s+/g, " ").trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export function programStatus(state: State, msg?: string, kind?: Kind) {
  if (!process.stdout.isTTY) return
  const pairs = [`state=${state}`]
  if (kind) pairs.push(`kind=${kind}`)
  if (state !== "clear") pairs.push("app=lemur")
  const text = msg && oneLine(msg)
  if (text) pairs.push(`msg=${b64(text)}`)
  process.stdout.write(`\x1b]7501;${pairs.join(":")}\x1b\\`)
}
