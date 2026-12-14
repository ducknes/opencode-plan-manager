import type { EarlyPause, PlanRow } from "./rpc.ts"
import { type Index, MAX_CLEANUP_RETRIES, type StopReason } from "./store.ts"

const reasonLabels: Record<StopReason, string> = {
  user_interrupt: "stopped by user",
  input_requested: "waiting for user input",
  decision_required: "waiting for decision",
  explicit_pause: "paused via /plan-pause",
  execution_failed: "execution failed",
  server_shutdown: "server stopped",
  inactivity: "inactivity timeout",
  superseded: "superseded",
  owner_lost: "owner session lost",
  incomplete_turn: "turn ended before finish",
}

export function statusLabel(index?: Index) {
  if (!index) return "new"
  if (index.status === "completed") return "completed (retained)"
  if (index.status === "cleanup") {
    const left = Math.max(0, MAX_CLEANUP_RETRIES - index.cleanupRetries)
    return left > 0 ? `cleanup pending (${left}/${MAX_CLEANUP_RETRIES} retries left)` : "cleanup exhausted"
  }
  if (index.status === "awaiting_input") {
    return index.stopReason ? `awaiting input (${reasonLabels[index.stopReason]})` : "awaiting input"
  }
  if (index.status === "awaiting_decision") return "awaiting decision"
  if (index.status === "running" && index.blockers.some((b) => index.blockerKinds?.[b] === "decision")) {
    return "awaiting decision"
  }
  if (index.status === "running" && index.blockers.length > 0) {
    return `awaiting input (${reasonLabels.input_requested})`
  }
  if (index.status === "interrupted") {
    return index.stopReason ? `interrupted (${reasonLabels[index.stopReason]})` : "interrupted"
  }
  if (index.status === "paused") {
    return index.stopReason ? `paused (${reasonLabels[index.stopReason]})` : "paused"
  }
  return index.status
}

export function progress(index?: Index) {
  const total = index?.tasks.length ?? 0
  const done = index?.tasks.filter((task) => task.status === "completed").length ?? 0
  return { done, total, percent: total ? Math.round(done * 100 / total) : 0 }
}

export function orderForImplement(rows: PlanRow[]): PlanRow[] {
  const others: PlanRow[] = []
  const completed: PlanRow[] = []
  for (const row of rows) {
    if (row.index?.status === "completed") completed.push(row)
    else others.push(row)
  }
  return [...others, ...completed]
}

export function summary(row: PlanRow) {
  const { done, total, percent } = progress(row.index)
  const status = row.error
    ? "index error"
    : !row.index && row.earlyPause
      ? `paused (${reasonLabels.explicit_pause})`
      : statusLabel(row.index)
  return `${status} · ${done}/${total} · ${percent}%`
}

export function earlyPauseDetails(pause: EarlyPause) {
  return [
    `Status: paused (${reasonLabels.explicit_pause})`,
    `Stop reason: ${reasonLabels.explicit_pause}`,
    "Detail: Paused before TODO initialization",
    ...(pause.project ? [`Project: ${pause.project}`] : []),
    ...(pause.worktree ? [`Worktree: ${pause.worktree}`] : []),
    ...(pause.branch !== undefined ? [`Branch: ${pause.branch ?? "—"}`] : []),
    `Session: ${pause.sessionID}`,
  ]
}

export function details(index: Index) {
  return [
    `Status: ${statusLabel(index)}`,
    ...(index.stopReason ? [`Stop reason: ${reasonLabels[index.stopReason]}`] : []),
    ...(index.stopDetail ? [`Detail: ${index.stopDetail}`] : []),
    ...(index.status === "cleanup" ? [
      `Cleanup retries: ${index.cleanupRetries}/${MAX_CLEANUP_RETRIES} (${Math.max(0, MAX_CLEANUP_RETRIES - index.cleanupRetries)} left)`,
      ...(index.cleanupError ? [`Cleanup error: ${index.cleanupError}`] : []),
    ] : []),
    `Project: ${index.project}`,
    `Worktree: ${index.worktree}`,
    `Branch: ${index.branch ?? "—"}`,
    `Session: ${index.activeSessionID ?? index.lastSessionID}`,
    ...index.tasks.map((task) => `${task.id} [${task.priority}] ${task.status}: ${task.description}`),
    ...index.blockers.map((blocker) => {
      const kind = index.blockerKinds?.[blocker]
      return kind ? `Blocker (${kind}): ${blocker}` : `Blocker: ${blocker}`
    }),
    ...(index.failedBlockerChecks ?? []).map((check) =>
      `Failed availability check: ${check.command}\nDirectory: ${check.directory}`),
    ...index.verification.map((check) =>
      `${check.scope} ${check.exitCode === 0 ? "passed" : check.exitCode === null ? "unverified" :
        `failed (${check.exitCode})`}: ${check.command}\nDirectory: ${check.directory}`),
  ]
}
