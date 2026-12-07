import { type Checkout, type Index, type Task, assertCheckout, now, record, text, verified } from "./store.ts"

type NativeTodo = { content: string; status: Task["status"] }
const priorities = ["high", "medium", "low"] as const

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
    ...current, version: 1, planPath: plan.path, planHash: plan.hash, createdAt: timestamp, updatedAt: timestamp,
    status: "running", activeSessionID: sessionID, lastSessionID: sessionID,
    tasks, verification: [], blockers: [], revalidateTaskID: null,
  }
}

export function resume(index: Index, current: Checkout, planHash: string, sessionID: string): Index {
  assertCheckout(index, current)
  if (index.planHash !== planHash) throw new Error("Plan content changed. Restore the original Markdown before resuming.")
  const interrupted = index.tasks.find((task) => task.status === "in_progress")
  return {
    ...index, status: "running", activeSessionID: sessionID, lastSessionID: sessionID, updatedAt: now(),
    revalidateTaskID: interrupted?.id ?? index.revalidateTaskID,
    verification: index.verification.map((check) =>
      check.scope === interrupted?.id || check.scope === "final" ? { ...check, exitCode: null } : check),
  }
}

export function updateTodos(index: Index, todos: NativeTodo[], restoring: boolean): Index {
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
    ...index, updatedAt: now(), revalidateTaskID: null,
    tasks: index.tasks.map((item, offset) => offset === first ? { ...item, status } : item),
  }
}

export function checked(index: Index, scope: string, command: string, exitCode: number | null, directory = index.worktree): Index {
  return {
    ...index, updatedAt: now(),
    verification: [
      ...index.verification.filter((check) => check.scope !== scope || check.command !== command || check.directory !== directory),
      { scope, directory, command, exitCode, at: now() },
    ],
  }
}

export function invalidateChecks(index: Index, scope: string): Index {
  if (!index.verification.some((check) => check.scope === scope && check.exitCode === 0)) return index
  return {
    ...index, updatedAt: now(),
    verification: index.verification.map((check) =>
      check.scope === scope && check.exitCode === 0 ? { ...check, exitCode: null } : check),
  }
}

export function finalVerified(index: Index) {
  return index.tasks.every((task) => task.status === "completed" && verified(index, task.id)) &&
    !index.blockers.length && verified(index, "final")
}
