import type { BunFile } from "bun"
import { mkdir, readdir, rename } from "node:fs/promises"
import { homedir } from "node:os"
import type { Effort, Provider } from "./agent/agent"
import type { Ev } from "./events"

// Where lemur keeps its files (saved sessions, pasted images): the standard macOS app-data folder.
export const DATA_DIR = `${homedir()}/Library/Application Support/lemur`

// The exit code a worker uses to ask the supervisor (main.ts) to restart it.
export const RELOAD_CODE = 75

// A session: lemur's id for it (its file name), the provider, model and session id (to resume
// it), and the transcript's events (to redraw it). Older sessions without a provider are Claude's.
// `carry` is the conversation to hand to a new agent after a switch of provider, until it's sent.
export type Session = {
  id: string
  provider?: Provider
  model?: string
  effort?: Effort
  sessionId?: string
  carry?: string
  log: Ev[]
}

const load = async <T>(f: BunFile): Promise<T | undefined> =>
  (await f.exists()) ? f.json() : undefined

// Handed from a worker to the next across a /reload; the supervisor deletes it on a fresh start.
// Read once, so app.ts can clear the env var before anything spawns a nested lemur.
const STATE_FILE = process.env.LEMUR_STATE_FILE
const reloadFile = () => Bun.file(STATE_FILE!)
export const loadReload = () => load<Session>(reloadFile())
export const saveReload = (s: Session) => Bun.write(reloadFile(), JSON.stringify(s))

// Saved sessions, one folder per working directory.
const dirKey = Bun.hash(process.cwd()).toString(36)
const SESSIONS = `${DATA_DIR}/sessions/${dirKey}`
const sessionPath = (id: string) => `${SESSIONS}/${id}.json`

// Skip sessions where nothing happened, so an idle open-and-quit isn't listed.
export async function saveSession(s: Session) {
  if (s.sessionId && s.log.some((ev) => ev.k === "user"))
    await Bun.write(sessionPath(s.id), JSON.stringify(s))
}

// Move the single saved session of older versions into the sessions folder.
async function migrate() {
  const old = `${DATA_DIR}/last/${dirKey}.json`
  if (!(await Bun.file(old).exists())) return
  await mkdir(SESSIONS, { recursive: true })
  await rename(old, sessionPath(crypto.randomUUID()))
}

export type Saved = Session & { updated: number }

// This directory's saved sessions, newest first.
export async function listSessions(): Promise<Saved[]> {
  await migrate()
  const names = await readdir(SESSIONS).catch(() => [] as string[])
  const all = await Promise.all(
    names
      .filter((n) => n.endsWith(".json") && n !== "summaries.json")
      .map(async (n) => {
        const f = Bun.file(`${SESSIONS}/${n}`)
        const s = await load<Session>(f).catch(() => undefined)
        return s && { ...s, id: n.slice(0, -5), updated: f.lastModified }
      }),
  )
  return all.filter((s) => s !== undefined).sort((a, b) => b.updated - a.updated)
}

// Cached one-line summaries by session id, with how many user messages each covers, so a
// summary is only redone once its session has new messages.
export type Summaries = Record<string, { text: string; turns: number }>
const summariesFile = () => Bun.file(`${SESSIONS}/summaries.json`)
export const loadSummaries = async () =>
  (await load<Summaries>(summariesFile()).catch(() => undefined)) ?? {}
export const saveSummaries = (s: Summaries) => Bun.write(summariesFile(), JSON.stringify(s))
