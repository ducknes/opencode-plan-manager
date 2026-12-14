import {
  type Checkout, type Index, MAX_CLEANUP_RETRIES, type StopReason, type Task, assertCheckout, now, record, text,
  verified,
} from "./store.ts"

type NativeTodo = { content: string; status: Task["status"] }
type InputReason = Extract<StopReason, "user_interrupt" | "input_requested">
type InterruptedReason = Extract<
  StopReason,
  "execution_failed" | "server_shutdown" | "inactivity" | "superseded" | "owner_lost" | "incomplete_turn"
>
const priorities = ["high", "medium", "low"] as const

export function isCompleted(index: Index) {
  return index.status === "completed" || index.status === "cleanup"
}

export function canContinueInSession(index: Index) {
  return index.status === "awaiting_input" || index.status === "awaiting_decision" || index.status === "interrupted"
}

function requireRunning(index: Index) {
  if (index.status !== "running") throw new Error(`Cannot transition plan from status "${index.status}"`)
}

export function nativeTodos(index: Index): NativeTodo[] {
  return index.tasks.map((task) => ({
    content: `${task.id} [${task.priority}] ${task.description}`,
    status: task.status,
  }))
}

export function parseTodos(input: unknown): NativeTodo[] {
  if (!record(input) || !Array.isArray(input.todos) || !input.todos.length) throw new Error("Provide all TODOs")
  return input.todos.map((item) => {
    if (!record(item) || !text(item.content) ||
      (item.status !== "pending" && item.status !== "in_progress" && item.status !== "completed")) {
      throw new Error("Every TODO needs content and a supported status; tasks cannot be cancelled")
    }
    return { content: item.content, status: item.status }
  })
}

export function initialize(
  todos: NativeTodo[], plan: { path: string; hash: string }, current: Checkout, sessionID: string,
): Index {
  const tasks = todos.map((todo, offset): Task => {
    const id = `T${offset + 1}`
    const parts = /^(T[1-9]\d*) \[(high|medium|low)\] (.+)$/.exec(todo.content)
    if (!parts || parts[1] !== id || todo.status !== "pending" || !text(parts[3])) {
      throw new Error(`Initialize in dependency order with "${id} [high|medium|low] task — verification" and pending status`)
    }
    const priority = priorities.find((value) => value === parts[2])!
    return { id, description: parts[3], priority, status: todo.status }
  })
  if (new Set(tasks.map((task) => task.description)).size !== tasks.length) throw new Error("Duplicate tasks")
  const timestamp = now()
  return {
    ...current, version: 2, planPath: plan.path, planHash: plan.hash, createdAt: timestamp, updatedAt: timestamp,
    status: "running", activeSessionID: sessionID, lastSessionID: sessionID,
    stopReason: null, stopDetail: null, cleanupRetries: 0, cleanupError: null,
    tasks, verification: [], blockers: [], revalidateTaskID: null,
  }
}

export function resume(index: Index, current: Checkout, planHash: string, sessionID: string): Index {
  if (isCompleted(index)) throw new Error("Completed plans cannot transition back to running")
  assertCheckout(index, current)
  if (index.planHash !== planHash) throw new Error("Plan content changed. Restore the original Markdown before resuming.")
  const interrupted = index.tasks.find((task) => task.status === "in_progress")
  return {
    ...index, version: 2, status: "running", activeSessionID: sessionID, lastSessionID: sessionID,
    stopReason: null, stopDetail: null, cleanupRetries: 0, cleanupError: null, updatedAt: now(),
    revalidateTaskID: interrupted?.id ?? index.revalidateTaskID,
    verification: index.verification.map((check) =>
      check.scope === interrupted?.id || check.scope === "final" ? { ...check, exitCode: null } : check),
  }
}

export function hasDecisionBlocker(index: Index): boolean {
  return index.status === "awaiting_decision" ||
    index.blockers.some((reason) => index.blockerKinds?.[reason] === "decision")
}

export function handoffBlocked(index: Index, current: Checkout, planHash: string, sessionID: string): Index {
  if (isCompleted(index)) throw new Error("Completed plans cannot be handed off")
  assertCheckout(index, current)
  if (index.planHash !== planHash) throw new Error("Plan content changed. Restore the original Markdown before resuming.")
  const interrupted = index.tasks.find((task) => task.status === "in_progress")
  const isDecision = hasDecisionBlocker(index)
  const status: Index["status"] = isDecision ? "awaiting_decision" : "awaiting_input"
  const stopReason: Index["stopReason"] = isDecision
    ? "decision_required"
    : index.stopReason === "user_interrupt" ? "user_interrupt" : "input_requested"
  const decisionDetail = isDecision
    ? [...index.blockers].reverse().find((reason) => index.blockerKinds?.[reason] === "decision")
    : undefined
  const stopDetail = decisionDetail ?? index.stopDetail ?? index.blockers[index.blockers.length - 1] ?? null
  return {
    ...index, version: 2, status, activeSessionID: null, lastSessionID: sessionID,
    stopReason, stopDetail, cleanupRetries: 0, cleanupError: null, updatedAt: now(),
    revalidateTaskID: interrupted?.id ?? index.revalidateTaskID,
    verification: index.verification.map((check) =>
      check.scope === interrupted?.id || check.scope === "final" ? { ...check, exitCode: null } : check),
  }
}

export function updateTodos(index: Index, todos: NativeTodo[], restoring: boolean): Index {
  requireRunning(index)
  const expected = nativeTodos(index)
  if (todos.length !== expected.length || todos.some((todo, offset) => todo.content !== expected[offset].content)) {
    throw new Error("TODO task contents, IDs, and order must match the persistent index")
  }
  const changed = todos.flatMap((todo, offset) => todo.status === expected[offset].status ? [] : [offset])
  if (!changed.length) return index
  const first = index.tasks.findIndex((task) => task.status !== "completed")
  if (restoring || changed.length !== 1 || first !== changed[0]) {
    throw new Error("Restore exactly as listed, then update only the first unfinished task")
  }
  const task = index.tasks[first]
  const status = todos[first].status
  if (!(task.status === "pending" && status === "in_progress") &&
    !(task.status === "in_progress" && status === "completed" && verified(index, task.id) && !index.blockers.length)) {
    throw new Error("Start the task first, then pass its checks and resolve blockers before completing it")
  }
  return {
    ...index, version: 2, updatedAt: now(), revalidateTaskID: null,
    tasks: index.tasks.map((item, offset) => offset === first ? { ...item, status } : item),
  }
}

export function checked(index: Index, scope: string, command: string, exitCode: number | null, directory = index.worktree): Index {
  return {
    ...index, version: 2, updatedAt: now(),
    verification: [
      ...index.verification.filter((check) => check.scope !== scope || check.command !== command || check.directory !== directory),
      { scope, directory, command, exitCode, at: now() },
    ],
  }
}

export function invalidateChecks(index: Index, scope: string): Index {
  if (!index.verification.some((check) => check.scope === scope && check.exitCode === 0)) return index
  return {
    ...index, version: 2, updatedAt: now(),
    verification: index.verification.map((check) =>
      check.scope === scope && check.exitCode === 0 ? { ...check, exitCode: null } : check),
  }
}

export function finalVerified(index: Index) {
  return index.tasks.every((task) => task.status === "completed" && verified(index, task.id)) &&
    !index.blockers.length && verified(index, "final")
}

export function awaitInput(index: Index, reason: InputReason, detail?: string | null): Index {
  requireRunning(index)
  return {
    ...index, version: 2, status: "awaiting_input", activeSessionID: null,
    stopReason: reason, stopDetail: detail?.trim() || null, updatedAt: now(),
  }
}

export function awaitDecision(index: Index, detail: string): Index {
  requireRunning(index)
  if (!text(detail)) throw new Error("Provide diagnostic details when requesting a decision")
  return {
    ...index, version: 2, status: "awaiting_decision", activeSessionID: null,
    stopReason: "decision_required", stopDetail: detail.trim(), updatedAt: now(),
  }
}

export function pausePlan(index: Index, detail?: string | null): Index {
  requireRunning(index)
  return {
    ...index, version: 2, status: "paused", activeSessionID: null,
    stopReason: "explicit_pause", stopDetail: detail?.trim() || null, updatedAt: now(),
  }
}

export function interruptPlan(index: Index, reason: InterruptedReason, detail?: string | null): Index {
  requireRunning(index)
  return {
    ...index, version: 2, status: "interrupted", activeSessionID: null,
    stopReason: reason, stopDetail: detail?.trim() || null, updatedAt: now(),
  }
}

export function completePlan(index: Index, current: Checkout, planHash: string, autoCleanup: boolean): Index {
  requireRunning(index)
  assertCheckout(index, current)
  if (index.planHash !== planHash) throw new Error("Plan changed; completion stopped")
  if (!finalVerified(index)) throw new Error("Complete all tasks, pass final checks, and clear blockers first")
  return {
    ...index, version: 2, status: autoCleanup ? "cleanup" : "completed", activeSessionID: null,
    stopReason: null, stopDetail: null, cleanupRetries: 0, cleanupError: null, updatedAt: now(),
  }
}

// Starts deletion of a retained result. The journal keeps the verified run data unchanged:
// original plan hash, completion time, tasks, checks and the completing session.
export function beginCleanup(index: Index): Index {
  if (index.status !== "completed") {
    throw new Error(`Cannot start cleanup for plan status "${index.status}"`)
  }
  return { ...index, version: 2, status: "cleanup", cleanupRetries: 0, cleanupError: null }
}

export function beginCleanupRetry(index: Index): Index {
  if (index.status !== "cleanup") throw new Error("No verified cleanup to retry")
  if (index.cleanupRetries >= MAX_CLEANUP_RETRIES) {
    throw new Error(`Cleanup retry limit (${MAX_CLEANUP_RETRIES}) reached`)
  }
  return { ...index, version: 2, cleanupRetries: index.cleanupRetries + 1 }
}

export function recordCleanupFailure(index: Index, error: string): Index {
  if (index.status !== "cleanup") throw new Error("No verified cleanup journal")
  if (!text(error)) throw new Error("Provide a cleanup failure reason")
  return { ...index, version: 2, cleanupError: error.trim() }
}
