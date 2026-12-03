#!/usr/bin/env bun
import { tmpdir } from "node:os"
import { RELOAD_CODE } from "./reload"

// Supervisor: run the app as a child so /reload can restart it with fresh code.
// The child writes its state (session id, render log) to stateFile before exiting with RELOAD_CODE.
if (process.env.LEMUR_WORKER) {
  await import("./app")
} else {
  const stateFile = `${tmpdir()}/lemur-${process.pid}.json`
  await Bun.file(stateFile)
    .delete()
    .catch(() => {})
  while (true) {
    const child = Bun.spawn([process.execPath, import.meta.path, ...process.argv.slice(2)], {
      stdio: ["inherit", "inherit", "inherit"],
      env: { ...process.env, LEMUR_WORKER: "1", LEMUR_STATE_FILE: stateFile },
    })
    const code = await child.exited
    if (code !== RELOAD_CODE) {
      await Bun.file(stateFile)
        .delete()
        .catch(() => {})
      process.exit(code)
    }
  }
}
