import { query, tool, type SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { z } from "zod"
import { buildSystemPrompt, defaultEffort } from "./agent"
import { sdkEnv } from "./claude"
import orchestratorPrompt from "./orchestrator.md" with { type: "text" }
import { displayName, lemurServer } from "./tools"
import workerPrompt from "./worker.md" with { type: "text" }

export const MAIN_MODEL = "opus"
const ORCHESTRATOR_MODEL = "opus"
const WORKER_MODEL = "haiku"
const WORKER_EFFORT = "medium"

// A task that ended: finished, failed, or stopped by the main session.
export type TaskEvent = { id: number; ok: boolean; stopped: boolean; report: string }

type Task = { id: number; log: string[]; done: boolean; stop: () => void }

const tasks = new Map<number, Task>()
let nextId = 1
let listener: ((e: TaskEvent) => void) | undefined

export const onTaskEvent = (fn: typeof listener) => (listener = fn)
export const runningTasks = () => [...tasks.values()].filter((t) => !t.done).length
export const stopAllTasks = () => {
  for (const t of tasks.values()) if (!t.done) t.stop()
}

// A signal (a closed terminal, `kill`) skips lemur's normal quit, which would leave orchestrators
// running on their own.
for (const [signal, code] of [
  ["SIGHUP", 129],
  ["SIGTERM", 143],
] as const)
  process.on(signal, () => {
    stopAllTasks()
    process.exit(code)
  })

// The message that hands a finished task's report to the main session.
export const reportMessage = (e: TaskEvent) =>
  `<task_report id="${e.id}" status="${e.ok ? "done" : "failed"}">\n${e.report}\n</task_report>`

const short = (input: Record<string, unknown>) => {
  const s = String(input.command ?? input.path ?? input.description ?? "").split("\n")[0]!
  return s.length > 100 ? s.slice(0, 97) + "..." : s
}

// A task's progress as log lines: what the orchestrator and its workers say and do.
function progress(msg: SDKMessage): string[] {
  if (msg.type !== "assistant") return []
  const who = msg.parent_tool_use_id ? "worker" : "orchestrator"
  return msg.message.content.flatMap((c) =>
    c.type === "text"
      ? [`${who}: ${c.text}`]
      : c.type === "tool_use"
        ? [`${who} > ${displayName(c.name)} ${short(c.input as Record<string, unknown>)}`]
        : [],
  )
}

// Run a task in the background: an orchestrator in its own session, with workers it briefs.
// Its final report is the only thing that comes back, through the listener.
function start(brief: string) {
  const id = nextId++
  const tools = lemurServer({ main: false })
  const q = query({
    prompt: brief,
    options: {
      model: ORCHESTRATOR_MODEL,
      thinking: { type: "adaptive" },
      effort: defaultEffort,
      systemPrompt: buildSystemPrompt(orchestratorPrompt),
      tools: ["Agent"],
      allowedTools: ["Agent", ...tools.names],
      agents: {
        worker: {
          description:
            "A fast worker for one focused, well-specified piece of the task: building, reviewing, or fixing specific files.",
          prompt: buildSystemPrompt(workerPrompt),
          model: WORKER_MODEL,
          effort: WORKER_EFFORT,
          tools: tools.names,
        },
      },
      mcpServers: { lemur: tools.server },
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      settingSources: [],
      // Workers run in the foreground, so the orchestrator's turn stays open until they're back.
      env: { ...sdkEnv(), CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
    },
  })

  let stopped = false
  const task: Task = {
    id,
    log: [],
    done: false,
    stop: () => {
      stopped = true
      tools.kill()
      q.close()
    },
  }
  tasks.set(id, task)

  void (async () => {
    let ok = false
    let report = "The task ended without a report."
    try {
      for await (const msg of q) {
        task.log.push(...progress(msg))
        if (msg.type === "result") {
          ok = msg.subtype === "success"
          report = msg.subtype === "success" ? msg.result : `The task failed (${msg.subtype}).`
          break
        }
      }
    } catch (e) {
      report = `The task failed: ${(e as Error).message}`
    }
    task.done = true
    tools.kill()
    q.close()
    listener?.({ id, ok: ok && !stopped, stopped, report })
  })()
  return id
}

const text = (t: string, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  isError,
})

const taskId = { id: z.number().int().describe("The task's id, from delegate") }

// The main session's tools in delegate mode.
export const delegateTools = [
  tool(
    "delegate",
    "Hand a task to an orchestrator that runs it in the background with its own workers. Returns right away; its final report arrives later as a <task_report> message. Write a complete brief: the goal, context you already know, constraints, and what done looks like.",
    { task: z.string().describe("The full brief for the task") },
    async ({ task }) =>
      text(
        `Started task ${start(task)}. Its report will arrive as a message when it's done. Don't wait or poll for it.`,
      ),
  ),
  tool(
    "task_status",
    "See what a delegated task has been doing so far: its orchestrator's and workers' recent messages and tool calls.",
    taskId,
    async ({ id }) => {
      const task = tasks.get(id)
      if (!task) return text(`No task ${id}.`, true)
      const recent = task.log.slice(-40).join("\n").slice(-8000)
      return text(
        `Task ${id} is ${task.done ? "finished" : "running"}.\n\n${recent || "No activity yet."}`,
      )
    },
  ),
  tool("stop_task", "Stop a delegated task that's still running.", taskId, async ({ id }) => {
    const task = tasks.get(id)
    if (!task) return text(`No task ${id}.`, true)
    if (task.done) return text(`Task ${id} already finished.`)
    task.stop()
    return text(`Stopped task ${id}.`)
  }),
]
