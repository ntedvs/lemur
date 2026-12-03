import { homedir } from "node:os"

export const RELOAD_CODE = 75

// Where lemur keeps its files (saved sessions, pasted images): the standard macOS app-data folder.
export const DATA_DIR = `${homedir()}/Library/Application Support/lemur`

// Render events: plain data that app.ts replays after /reload so old output picks up new styling.
export type Ev =
  | { k: "user"; text: string }
  | { k: "msg"; id: string }
  | { k: "start"; block: string }
  | { k: "text"; text: string }
  | { k: "thinking"; text: string }
  | { k: "stop" }
  | {
      k: "final"
      id: string
      content: ({ text: string } | { tool: string; input: Record<string, unknown> })[]
    }
  | { k: "error"; subtype: string }
  | { k: "reloaded" }

export type ReloadState = { sessionId?: string; log: Ev[] }

const file = () => Bun.file(process.env.LEMUR_STATE_FILE!)

// Only present after a /reload; the supervisor deletes it on a fresh start.
export async function loadState(): Promise<ReloadState | undefined> {
  return (await file().exists()) ? file().json() : undefined
}

export async function saveState(state: ReloadState) {
  await Bun.write(file(), JSON.stringify(state))
}

// Latest session per working directory, for `lemur -c`.
const lastFile = () => Bun.file(`${DATA_DIR}/last/${Bun.hash(process.cwd()).toString(36)}.json`)

export async function loadLast(): Promise<ReloadState | undefined> {
  return (await lastFile().exists()) ? lastFile().json() : undefined
}

// Skip sessions where nothing happened, so an idle open-and-quit doesn't clobber the last real one.
export async function saveLast(state: ReloadState) {
  if (state.sessionId && state.log.some((ev) => ev.k === "user"))
    await Bun.write(lastFile(), JSON.stringify(state))
}
