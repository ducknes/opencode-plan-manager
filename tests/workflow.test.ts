import assert from "node:assert/strict"
import { test } from "node:test"
import { MAX_CLEANUP_RETRIES, type Checkout } from "../src/store.ts"
import {
  awaitDecision, awaitInput, beginCleanup, beginCleanupRetry, canContinueInSession, checked, completePlan, finalVerified,
  initialize, interruptPlan, isCompleted, nativeTodos, pausePlan, recordCleanupFailure, resume, updateTodos,
} from "../src/workflow.ts"

const location: Checkout = { project: "/tmp/project", worktree: "/tmp/project", branch: "main" }
const plan = { path: "/tmp/plans/deploy.md", hash: "a".repeat(64) }
const initial = [
  { content: "T1 [high] Implement one — test one", status: "pending" as const },
  { content: "T2 [low] Implement two — test two", status: "pending" as const },
]

function startTaskOne() {
  const index = initialize([...initial], plan, location, "session-1")
  const todos = nativeTodos(index)
  todos[0].status = "in_progress"
  return updateTodos(index, todos, false)
}

function finishAllTasks(index = initialize([...initial], plan, location, "session-1")) {
  let current = index
  for (let offset = 0; offset < current.tasks.length; offset++) {
    const task = current.tasks[offset]
    const todos = nativeTodos(current)
    todos[offset].status = "in_progress"
    current = updateTodos(current, todos, false)
    current = checked(current, task.id, `test ${task.id}`, 0)
    todos[offset].status = "completed"
    current = updateTodos(current, todos, false)
  }
  return checked(current, "final", "npm test", 0)
}

test("failed verification keeps task running and forbids automatic skip or manual acceptance", () => {
  const running = startTaskOne()
  const failed = checked(running, "T1", "npm test", 1)
  assert.equal(failed.status, "running")
  assert.equal(failed.stopReason, null)
  assert.equal(failed.tasks[0].status, "in_progress")
  assert.equal(failed.tasks[1].status, "pending")
  assert.equal(failed.verification[0].exitCode, 1)

  // Cannot manually accept T1 without passing check
  const acceptT1 = nativeTodos(failed)
  acceptT1[0].status = "completed"
  assert.throws(() => updateTodos(failed, acceptT1, false), /pass its checks/)

  // Cannot skip T1 to start T2
  const skipToT2 = nativeTodos(failed)
  skipToT2[1].status = "in_progress"
  assert.throws(() => updateTodos(failed, skipToT2, false), /first unfinished/)

  // Fixing and re-running the check allows completion
  const passed = checked(failed, "T1", "npm test", 0)
  const completeT1 = nativeTodos(passed)
  completeT1[0].status = "completed"
  const doneT1 = updateTodos(passed, completeT1, false)
  assert.equal(doneT1.tasks[0].status, "completed")
  assert.equal(doneT1.status, "running")
})

test("distinguishes awaiting_input, awaiting_decision, paused, interrupted, and completed transitions", () => {
  const running = startTaskOne()

  const userStop = awaitInput(running, "user_interrupt", "Stopped by user")
  assert.equal(userStop.status, "awaiting_input")
  assert.equal(userStop.stopReason, "user_interrupt")
  assert.equal(userStop.activeSessionID, null)
  assert.equal(userStop.lastSessionID, "session-1")
  assert.equal(canContinueInSession(userStop), true)

  const vpnWait = awaitInput(running, "input_requested", "Connect VPN and reply")
  assert.equal(vpnWait.status, "awaiting_input")
  assert.equal(vpnWait.stopReason, "input_requested")
  assert.equal(vpnWait.stopDetail, "Connect VPN and reply")
  assert.equal(canContinueInSession(vpnWait), true)

  const decision = awaitDecision(running, "Conflicting migration strategy")
  assert.equal(decision.status, "awaiting_decision")
  assert.equal(decision.stopReason, "decision_required")
  assert.equal(decision.stopDetail, "Conflicting migration strategy")
  assert.equal(canContinueInSession(decision), true)
  // Cannot overwrite awaiting_decision with pause without resuming first
  assert.throws(() => pausePlan(decision), /Cannot transition/)

  const paused = pausePlan(running, "Paused via /plan-pause")
  assert.equal(paused.status, "paused")
  assert.equal(paused.stopReason, "explicit_pause")
  assert.equal(paused.activeSessionID, null)
  assert.equal(canContinueInSession(paused), false)

  const interrupted = interruptPlan(running, "server_shutdown", "Server stopped")
  assert.equal(interrupted.status, "interrupted")
  assert.equal(interrupted.stopReason, "server_shutdown")
  assert.equal(interrupted.activeSessionID, null)
  assert.equal(canContinueInSession(interrupted), true)

  // Resuming from any non-completed state returns to running and clears stopReason
  const resumed = resume(interrupted, location, plan.hash, "session-2")
  assert.equal(resumed.status, "running")
  assert.equal(resumed.stopReason, null)
  assert.equal(resumed.stopDetail, null)
  assert.equal(resumed.activeSessionID, "session-2")
  assert.equal(resumed.lastSessionID, "session-2")
  assert.equal(resumed.revalidateTaskID, "T1")
})

test("completed and cleanup plans cannot transition back to running or paused", () => {
  const verified = finishAllTasks()
  assert.equal(finalVerified(verified), true)

  const kept = completePlan(verified, location, plan.hash, false)
  assert.equal(kept.status, "completed")
  assert.equal(kept.activeSessionID, null)
  assert.equal(kept.stopReason, null)
  assert.equal(isCompleted(kept), true)
  assert.equal(canContinueInSession(kept), false)
  assert.throws(() => resume(kept, location, plan.hash, "session-2"), /Completed plans/)
  assert.throws(() => pausePlan(kept), /Cannot transition/)

  const cleaning = completePlan(verified, location, plan.hash, true)
  assert.equal(cleaning.status, "cleanup")
  assert.equal(cleaning.cleanupRetries, 0)
  assert.equal(isCompleted(cleaning), true)
  assert.throws(() => resume(cleaning, location, plan.hash, "session-2"), /Completed plans/)

  const updatedAt = cleaning.updatedAt
  let retried = recordCleanupFailure(cleaning, "EACCES: permission denied")
  assert.equal(retried.updatedAt, updatedAt)
  assert.equal(retried.cleanupError, "EACCES: permission denied")
  for (let attempt = 1; attempt <= MAX_CLEANUP_RETRIES; attempt++) {
    retried = beginCleanupRetry(retried)
    assert.equal(retried.cleanupRetries, attempt)
    assert.equal(retried.updatedAt, updatedAt)
  }
  assert.throws(() => beginCleanupRetry(retried), /retry limit/)
})

test("2.1 beginCleanup transitions completed to cleanup while preserving verified run data and rejecting other states", () => {
  const verified = finishAllTasks()
  const completed = completePlan(verified, location, plan.hash, false)

  const journal = beginCleanup(completed)
  assert.equal(journal.version, 2)
  assert.equal(journal.status, "cleanup")
  assert.equal(journal.cleanupRetries, 0)
  assert.equal(journal.cleanupError, null)
  assert.equal(journal.planHash, completed.planHash)
  assert.equal(journal.updatedAt, completed.updatedAt)
  assert.equal(journal.lastSessionID, completed.lastSessionID)
  assert.equal(journal.activeSessionID, null)
  assert.deepEqual(journal.tasks, completed.tasks)
  assert.deepEqual(journal.verification, completed.verification)

  // Cannot start cleanup from unfinished states
  const running = startTaskOne()
  assert.throws(() => beginCleanup(running), /Cannot start cleanup/)
  assert.throws(() => beginCleanup(pausePlan(running)), /Cannot start cleanup/)
  assert.throws(() => beginCleanup(interruptPlan(running, "server_shutdown")), /Cannot start cleanup/)
  assert.throws(() => beginCleanup(awaitInput(running, "input_requested")), /Cannot start cleanup/)
  assert.throws(() => beginCleanup(awaitDecision(running, "choice")), /Cannot start cleanup/)

  // Cannot re-enter cleanup to reset used retries
  const afterRetry = beginCleanupRetry(journal)
  assert.equal(afterRetry.cleanupRetries, 1)
  assert.throws(() => beginCleanup(afterRetry), /Cannot start cleanup/)
})
