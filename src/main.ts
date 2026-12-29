#!/usr/bin/env bun
import { tmpdir } from "node:os"
import { enterSession, RELOAD_CODE, resumeId } from "./session"

// Supervisor: run the app as a child so /reload can restart it with fresh code.
// The child writes its state (session id, render log) to stateFile before exiting with RELOAD_CODE.
// Combined short flags split apart, so `-dq` means `-d -q`.
const argv = process.argv.slice(2).flatMap((a) =>
  /^-[cdqr]{2,}$/.test(a)
    ? a
        .slice(1)
        .split("")
        .map((c) => `-${c}`)
    : [a],
)
process.argv = [...process.argv.slice(0, 2), ...argv]
if (argv.includes("-h") || argv.includes("--help")) {
  console.log(`Usage: lemur [options]

  -x <prompt>     Run headless: no UI, print the reply and exit (reads stdin if no prompt)
  -c, --continue  Continue the latest session here
  -r, --resume [id]
                  Pick a session to resume, or give its id (or the start of it)
                  to open it from any directory
  -q, --quiet     Show only messages: hide thinking, tool calls, and edits
  -d, --delegate  Talk to a main session that hands work to background tasks:
                  an Opus orchestrator with Haiku workers, reporting back once
  --openai        Use OpenAI through Codex and your ChatGPT login
  -h, --help      Show this help`)
  process.exit(0)
}

// Resolve `-r <id>` once, here, so the worker starts in the session's directory with its full id.
const wanted = process.env.LEMUR_WORKER ? undefined : resumeId(argv)
if (wanted) {
  try {
    argv[argv.findIndex((a) => a === "-r" || a === "--resume") + 1] = await enterSession(wanted)
  } catch (e) {
    console.error(`lemur: ${(e as Error).message}`)
    process.exit(1)
  }
  process.argv = [...process.argv.slice(0, 2), ...argv]
}

if (argv.includes("-x")) {
  await import("./headless")
} else if (process.env.LEMUR_WORKER) {
  await import("./app")
} else {
  const stateFile = `${tmpdir()}/lemur-${process.pid}.json`
  const clear = () =>
    Bun.file(stateFile)
      .delete()
      .catch(() => {})
  await clear()
  while (true) {
    const child = Bun.spawn([process.execPath, import.meta.path, ...argv], {
      stdio: ["inherit", "inherit", "inherit"],
      env: { ...process.env, LEMUR_WORKER: "1", LEMUR_STATE_FILE: stateFile },
    })
    const code = await child.exited
    if (code !== RELOAD_CODE) {
      await clear()
      process.exit(code)
    }
  }
}
