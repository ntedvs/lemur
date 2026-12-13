// The status line under the input box: model • effort • context % • five-hour usage %.
// A null effort means none is sent, so the model uses its default.
export type Status = { model?: string; effort?: string | null; context?: number; usage?: number }

const capitalize = (s: string) => s[0]!.toUpperCase() + s.slice(1)

// "claude-opus-5-5[1m]" / "claude-opus-5-5-20261101" -> "Opus 5.5", "gpt-6.2-sol" -> "Sol 6.2"
export function modelName(id: string) {
  if (id.startsWith("gpt-")) {
    const parts = id.slice(4).split("-")
    const isVersion = (p: string) => /^[\d.]+$/.test(p)
    const name =
      parts
        .filter((p) => !isVersion(p))
        .map(capitalize)
        .join(" ") || "GPT"
    return [name, parts.filter(isVersion).join(".")].filter(Boolean).join(" ")
  }
  const parts = id
    .replace(/\[.*\]$/, "")
    .replace(/^claude-/, "")
    .split("-")
    .filter((p) => !/^\d{8}$/.test(p))
  const name = parts
    .filter((p) => !/^\d+$/.test(p))
    .map(capitalize)
    .join(" ")
  const version = parts.filter((p) => /^\d+$/.test(p)).join(".")
  return [name, version].filter(Boolean).join(" ")
}

export function formatStatus(s: Status) {
  return [
    s.model && modelName(s.model),
    s.effort ? capitalize(s.effort) : "Default effort",
    s.context !== undefined && `Context ${Math.round(s.context)}%`,
    s.usage !== undefined && `Usage ${Math.round(s.usage)}%`,
  ]
    .filter(Boolean)
    .join(" • ")
}
