import { summarize } from "./agent/suggest"
import { turns } from "./events"
import { listSessions, loadSummaries, saveSummaries, type Saved } from "./session"
import type { PickItem, Tui } from "./tui"

// Haiku calls running at once while filling in summaries.
const CONCURRENCY = 4

// "just now", "5m ago", "3h ago", "yesterday", "4d ago", then a date.
function ago(t: number) {
  const m = Math.floor((Date.now() - t) / 60_000)
  if (m < 1) return "just now"
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.floor(h / 24)
  if (d === 1) return "yesterday"
  if (d < 7) return `${d}d ago`
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

const userCount = (s: Saved) => s.log.filter((ev) => ev.k === "user").length
const firstMessage = (s: Saved) => s.log.find((ev) => ev.k === "user")?.text ?? ""

// `lemur -r`: pick one of this directory's saved sessions. Each shows a Haiku-written summary,
// cached until the session gets new messages; until then, its first message stands in.
// Undefined when there are none, or on Escape.
export async function pickSession(tui: Tui) {
  const sessions = await listSessions()
  if (!sessions.length) return
  const summaries = await loadSummaries()
  const fresh = (s: Saved) => summaries[s.id]?.turns === userCount(s)
  const items: PickItem[] = sessions.map((s) => ({
    label: fresh(s) ? summaries[s.id]!.text : firstMessage(s),
    note: ago(s.updated),
  }))

  let picked = false
  const todo = sessions.map((s, i) => [s, i] as const).filter(([s]) => !fresh(s))
  async function worker() {
    for (let next = todo.shift(); next && !picked; next = todo.shift()) {
      const [s, i] = next
      const text = await summarize(turns(s.log))
      if (!text) continue
      summaries[s.id] = { text, turns: userCount(s) }
      await saveSummaries(summaries)
      items[i]!.label = text
      if (!picked) tui.refresh()
    }
  }
  for (let n = 0; n < CONCURRENCY; n++) void worker()

  const i = await tui.pick(items)
  picked = true
  return i === undefined ? undefined : sessions[i]
}
