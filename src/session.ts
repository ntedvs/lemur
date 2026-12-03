import type { BunFile } from "bun"
import { homedir } from "node:os"
import type { Ev } from "./events"

// Where lemur keeps its files (saved sessions, pasted images): the standard macOS app-data folder.
export const DATA_DIR = `${homedir()}/Library/Application Support/lemur`

// The exit code a worker uses to ask the supervisor (main.ts) to restart it.
export const RELOAD_CODE = 75

// A session: the agent's session id (to resume it) and the transcript's events (to redraw it).
export type Session = { sessionId?: string; log: Ev[] }

const load = async (f: BunFile): Promise<Session | undefined> =>
  (await f.exists()) ? f.json() : undefined

// Handed from a worker to the next across a /reload; the supervisor deletes it on a fresh start.
const reloadFile = () => Bun.file(process.env.LEMUR_STATE_FILE!)
export const loadReload = () => load(reloadFile())
export const saveReload = (s: Session) => Bun.write(reloadFile(), JSON.stringify(s))

// The latest session per working directory, for `lemur -c`.
const lastFile = () => Bun.file(`${DATA_DIR}/last/${Bun.hash(process.cwd()).toString(36)}.json`)
export const loadLast = () => load(lastFile())

// Skip sessions where nothing happened, so an idle open-and-quit doesn't clobber the last real one.
export async function saveLast(s: Session) {
  if (s.sessionId && s.log.some((ev) => ev.k === "user"))
    await Bun.write(lastFile(), JSON.stringify(s))
}
