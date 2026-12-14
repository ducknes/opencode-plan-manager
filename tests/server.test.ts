import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { details, earlyPauseDetails, summary } from "../src/plan-view.ts"
import { type CleanupResult, type OutcomeEvent, type PlanRow, type StartResult } from "../src/rpc.ts"
import { setupPlanManager } from "../src/server.ts"
import { Store } from "../src/store.ts"

type MockSession = {
  id: string
  title?: string
  metadata: Record<string, unknown>
  permissions?: Array<{ action: string; resource: string; effect: string }>
}

function createHarness(t: TestContext, opts: { autoCleanup?: boolean; git?: boolean } = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "plan-manager-server-test-"))
  t.after(() => {
    try { chmodSync(join(root, "plan"), 0o700) } catch {}
    try { chmodSync(join(root, "todo"), 0o700) } catch {}
    rmSync(root, { recursive: true, force: true })
  })
  const project = join(root, "project")
  const plansDir = join(root, "plan")
  const indexesDir = join(root, "todo")
  mkdirSync(project, { recursive: true })
  mkdirSync(plansDir, { recursive: true })
  mkdirSync(indexesDir, { recursive: true })
  if (opts.git) {
    const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { stdio: "pipe" })
    git("init", "-b", "main")
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init")
  }
  const store = new Store(plansDir, indexesDir)
  const planName = "demo.md"
  writeFileSync(join(plansDir, planName), "# Demo plan\n\nDo step one.\n")

  const sessions = new Map<string, MockSession>()
  let sessionSeq = 1
  const hooks: Record<string, Array<(event: any) => any>> = {}
  const tools = new Map<string, { execute: (input: any, context: any) => Promise<any> }>()
  tools.set("todowrite", { execute: async () => ({ content: "ok" }) })
  let rpcHandlers: Record<string, (input: any, rpc: any) => Promise<any>> = {}
  const outcomes: OutcomeEvent[] = []
  let failMetadataUpdate = false
  let onMetadataUpdate: ((sessionID: string, metadata?: Record<string, unknown>) => void) | undefined
  const eventQueue: Array<any> = []
  let eventWake: (() => void) | undefined

  const pushEvent = (event: any) => {
    eventQueue.push(event)
    eventWake?.()
    eventWake = undefined
  }

  const ctx: any = {
    options: { plansDirectory: plansDir, indexesDirectory: indexesDir, autoCleanup: opts.autoCleanup ?? true },
    location: { directory: project },
    tool: {
      hook: async (name: string, fn: any) => { (hooks[`tool.${name}`] ??= []).push(fn) },
      list: async () => Array.from(tools.keys(), (id) => ({ id })),
      transform: async (fn: any) => {
        fn({
          update: (id: string, cb: any) => { const tObj = tools.get(id)!; cb(tObj) },
          add: (def: any) => { tools.set(def.name, def) },
        })
      },
    },
    permission: {
      hook: async (name: string, fn: any) => { (hooks[`permission.${name}`] ??= []).push(fn) },
    },
    session: {
      hook: async (name: string, fn: any) => { (hooks[`session.${name}`] ??= []).push(fn) },
      create: async (input: any) => {
        const id = `ses_${sessionSeq++}`
        const session: MockSession = { id, title: input.title, metadata: { ...(input.metadata ?? {}) }, permissions: input.permissions }
        sessions.set(id, session)
        return session
      },
      get: async ({ sessionID }: { sessionID: string }) => {
        const s = sessions.get(sessionID)
        if (!s) throw Object.assign(new Error("Not found"), { _tag: "SessionNotFoundError", status: 404 })
        return { ...s, metadata: { ...s.metadata } }
      },
      update: async ({ sessionID, metadata }: { sessionID: string; metadata?: Record<string, unknown> }) => {
        onMetadataUpdate?.(sessionID, metadata)
        if (failMetadataUpdate) throw new Error("Simulated metadata update failure")
        const s = sessions.get(sessionID)
        if (!s) throw new Error("Not found")
        if (metadata) s.metadata = { ...metadata }
        return s
      },
      prompt: async () => {},
      interrupt: async () => {},
      wait: async () => {},
    },
    rpc: {
      register: async (_def: any, handlers: any) => {
        rpcHandlers = handlers
        return {
          events: {
            emit: async (_name: string, payload: OutcomeEvent) => { outcomes.push(payload) },
          },
        }
      },
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal.aborted) {
            if (eventQueue.length) {
              yield eventQueue.shift()
              continue
            }
            await new Promise<void>((done) => {
              eventWake = done
              signal.addEventListener("abort", () => done(), { once: true })
            })
          }
        },
      }),
    },
  }

  const rpcErr = { error: (_code: string, msg: string) => new Error(msg) }
  const rpc = {
    list: () => rpcHandlers.list({}, rpcErr) as Promise<{ plans: PlanRow[] }>,
    start: (name: string) => rpcHandlers.start({ name }, rpcErr) as Promise<StartResult>,
    cleanup: (name: string) => rpcHandlers.cleanup({ name }, rpcErr) as Promise<CleanupResult>,
    pause: (sessionID: string) => rpcHandlers.pause({ sessionID }, rpcErr) as Promise<{ message: string }>,
  }

  async function fire(hookName: string, event: any) {
    for (const fn of hooks[hookName] ?? []) await fn(event)
  }

  async function runTool(sessionID: string, tool: string, input: any, result?: any) {
    const id = `call_${Math.random().toString(36).slice(2)}`
    await fire("tool.execute.before", { id, sessionID, tool, input })
    let out: any = result ?? { output: { exitCode: 0 }, metadata: { exit: 0 } }
    if (tools.has(tool)) {
      out = await tools.get(tool)!.execute(input, { sessionID, signal: new AbortController().signal })
    }
    await fire("tool.execute.after", { id, sessionID, tool, status: "completed", result: out })
    return out
  }

  async function flushEvents(expectedOutcomes = outcomes.length + 1) {
    for (let i = 0; i < 100; i++) {
      if (outcomes.length >= expectedOutcomes) break
      await new Promise((r) => setTimeout(r, 20))
    }
    await new Promise((r) => setTimeout(r, 10))
  }

  return {
    root, project, plansDir, indexesDir, store, planName, sessions, outcomes, ctx, rpc, fire, runTool,
    pushEvent, flushEvents,
    setFailMetadataUpdate: (v: boolean) => { failMetadataUpdate = v },
    setOnMetadataUpdate: (fn: ((sessionID: string, metadata?: Record<string, unknown>) => void) | undefined) => {
      onMetadataUpdate = fn
    },
    startServer: async () => {
      const dispose = await setupPlanManager(ctx)
      t.after(async () => { await dispose() })
      return dispose
    },
  }
}

const taskLine = "T1 [high] Step one — verify step one"

async function completePlanTurn(h: ReturnType<typeof createHarness>, sessionID: string) {
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sessionID, "shell", { command: "# plan-check\necho ok" })
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "completed" }] })
  await h.runTool(sessionID, "shell", { command: "# plan-check\necho final" })
  await h.runTool(sessionID, "plan_checkpoint", { action: "finish" })
}

test("2.1 finish only marks readiness; blocks completion on blockers, incomplete checks, stop, checkout/plan change, and late events", async (t) => {
  const h = createHarness(t, { autoCleanup: false, git: true })
  await h.startServer()

  // Start and verify finish is rejected before final checks or with blockers
  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await assert.rejects(() => h.runTool(sessionID, "plan_checkpoint", { action: "finish" }), /Complete all tasks/)

  await h.runTool(sessionID, "shell", { command: "# plan-check\necho ok" })
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "completed" }] })
  await h.runTool(sessionID, "shell", { command: "# plan-check\necho final" })
  await h.runTool(sessionID, "plan_checkpoint", { action: "block", reason: "Need approval", kind: "decision" })
  await assert.rejects(() => h.runTool(sessionID, "plan_checkpoint", { action: "finish" }), /clear blockers/)
  // Cannot self-clear without a user reply
  await assert.rejects(() => h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Need approval" }), /Wait for the user's reply/)
  // User replies in the same session -> now decision blocker can be cleared
  await h.fire("session.prompt", { sessionID, metadata: {} })
  await h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Need approval" })
  await h.runTool(sessionID, "plan_checkpoint", { action: "finish" })

  // Plan is NOT completed yet before session.execution.succeeded
  assert.equal(h.store.load(h.planName)?.status, "running")
  // Stop/Esc after finish cancels readiness and does NOT complete
  h.pushEvent({ type: "session.execution.interrupted", data: { sessionID, reason: "user" } })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName)?.status, "awaiting_input")
  assert.equal(h.store.load(h.planName)?.stopReason, "user_interrupt")
  // Late succeeded event for the already-settled run is ignored
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID } })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName)?.status, "awaiting_input")

  // Resume, finish, then modify Markdown before turn succeeds -> rejected
  const res2 = await h.rpc.start(h.planName)
  assert.ok(res2.sessionID)
  await h.runTool(res2.sessionID, "todowrite", { todos: [{ content: taskLine, status: "completed" }] })
  await h.runTool(res2.sessionID, "shell", { command: "# plan-check\necho final" })
  await h.runTool(res2.sessionID, "plan_checkpoint", { action: "finish" })
  const origContent = readFileSync(join(h.plansDir, h.planName), "utf8")
  writeFileSync(join(h.plansDir, h.planName), "# Modified plan\n")
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: res2.sessionID } })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName)?.status, "interrupted")
  assert.equal(h.outcomes.at(-1)?.success, false)
  // Restore Markdown and verify checkout change blocks completion
  writeFileSync(join(h.plansDir, h.planName), origContent)
  const res3 = await h.rpc.start(h.planName)
  assert.ok(res3.sessionID)
  await h.runTool(res3.sessionID, "todowrite", { todos: [{ content: taskLine, status: "completed" }] })
  await h.runTool(res3.sessionID, "shell", { command: "# plan-check\necho final" })
  await h.runTool(res3.sessionID, "plan_checkpoint", { action: "finish" })
  execFileSync("git", ["-C", h.project, "switch", "-c", "other-branch"], { stdio: "pipe" })
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: res3.sessionID } })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName)?.status, "interrupted")
  assert.equal(h.outcomes.at(-1)?.success, false)
})

test("2.2 & 2.3 session binding, crash between index and metadata, foreign metadata preservation, unified mode, and isolation", async (t) => {
  const h = createHarness(t, { autoCleanup: true })
  await h.startServer()

  // Unrelated normal session is completely unaffected
  h.sessions.set("normal-ses", { id: "normal-ses", metadata: { otherPlugin: "keep" } })
  await h.fire("tool.execute.before", { id: "c1", sessionID: "normal-ses", tool: "write", input: {} })
  const normalPerm = { sessionID: "normal-ses", action: "shell", effect: "allow", source: { type: "user" } }
  await h.fire("permission.evaluate", normalPerm)
  assert.equal(normalPerm.effect, "allow")

  // Simulate crash between index save and session.update
  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  // Attach foreign metadata to verify it is preserved
  h.sessions.get(sessionID)!.metadata.foreignKey = "preserve-me"
  // Verify storage directory permissions are set on the session
  assert.ok(h.sessions.get(sessionID)!.permissions?.some((p) => p.resource === `${h.plansDir}/**` && p.effect === "deny"))
  assert.ok(h.sessions.get(sessionID)!.permissions?.some((p) => p.resource === `${h.indexesDir}/**` && p.effect === "deny"))

  await completePlanTurn(h, sessionID)
  h.setFailMetadataUpdate(true)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID } })
  await h.flushEvents()

  // Journal MUST NOT be deleted because metadata update failed!
  assert.equal(h.store.load(h.planName)?.status, "cleanup")
  assert.ok(existsSync(join(h.plansDir, h.planName)))

  // Manual cleanup retry while metadata update STILL fails must NOT delete the journal or block Build!
  const deferredCleanup = await h.rpc.cleanup(h.planName)
  assert.equal(deferredCleanup.cleaned, false)
  assert.match(deferredCleanup.message, /metadata/)
  assert.equal(h.store.load(h.planName)?.status, "cleanup")
  assert.ok(existsSync(join(h.plansDir, h.planName)))
  // Build is still available via the valid journal
  await h.fire("tool.execute.before", { id: "c2a", sessionID, tool: "write", input: {} })

  // Now metadata update works again -> manual cleanup syncs metadata FIRST and then removes both files!
  h.setFailMetadataUpdate(false)
  const manualCleanup = await h.rpc.cleanup(h.planName)
  assert.equal(manualCleanup.cleaned, true)
  assert.equal(h.store.load(h.planName), undefined)
  assert.equal(existsSync(join(h.plansDir, h.planName)), false)
  // Build remains available even after both files are gone
  await h.fire("tool.execute.before", { id: "c2", sessionID, tool: "write", input: {} })
  const releasedMeta = h.sessions.get(sessionID)!.metadata
  assert.equal(releasedMeta.foreignKey, "preserve-me")
  assert.equal((releasedMeta["local.plan-manager"] as any).state, "completed")
  assert.equal((releasedMeta["local.plan-manager"] as any).completedSessionID, sessionID)

  // Context hook injects nothing, shell permission is not denied, native todowrite runs without modifying index
  const ctxEvent = { sessionID, system: [] as any[] }
  await h.fire("session.context", ctxEvent)
  assert.equal(ctxEvent.system.length, 0)
  const permEvent = { sessionID, action: "shell", effect: "allow", source: { type: "user" } }
  await h.fire("permission.evaluate", permEvent)
  assert.equal(permEvent.effect, "allow")

  // Ambiguous legacy session without valid index remains protected
  h.sessions.set("legacy-ambiguous", { id: "legacy-ambiguous", metadata: { "local.plan-manager": true } })
  await assert.rejects(
    () => h.fire("tool.execute.before", { id: "c3", sessionID: "legacy-ambiguous", tool: "write", input: {} }),
    /Cannot confirm plan completion state/,
  )
  const legacyPerm = { sessionID: "legacy-ambiguous", action: "shell", effect: "allow", source: { type: "user" } }
  await h.fire("permission.evaluate", legacyPerm)
  assert.equal(legacyPerm.effect, "deny")

  // Copied completed metadata onto another session ID is rejected!
  h.sessions.set("stolen-ses", { id: "stolen-ses", metadata: { ...releasedMeta } })
  await assert.rejects(
    () => h.fire("tool.execute.before", { id: "c4", sessionID: "stolen-ses", tool: "write", input: {} }),
    /belongs to a different session/,
  )
})

test("3.1 & 3.4 & 3.5 pause vs Stop/Esc vs technical reasons, same-session continuation, handoff protection, and plan-view", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })

  // Stop/Esc -> awaiting_input (user_interrupt)
  h.pushEvent({ type: "session.execution.interrupted", data: { sessionID: sesA, reason: "user" } })
  await h.flushEvents()
  const afterStop = h.store.load(h.planName)!
  assert.equal(afterStop.status, "awaiting_input")
  assert.equal(afterStop.stopReason, "user_interrupt")
  assert.match(summary({ name: h.planName, index: afterStop }), /awaiting input \(stopped by user\)/)
  assert.ok(details(afterStop).some((line) => line.includes("Stop reason: stopped by user")))

  // User replies in sesA -> continues without /implement!
  await h.fire("session.prompt", { sessionID: sesA, metadata: {} })
  assert.equal(h.store.load(h.planName)?.status, "running")
  assert.equal(h.store.load(h.planName)?.activeSessionID, sesA)

  // Explicit /plan-pause -> paused (explicit_pause)
  await h.rpc.pause(sesA)
  const afterPause = h.store.load(h.planName)!
  assert.equal(afterPause.status, "paused")
  assert.equal(afterPause.stopReason, "explicit_pause")

  // Plain user prompt after explicit pause does NOT auto-resume!
  await h.fire("session.prompt", { sessionID: sesA, metadata: {} })
  assert.equal(h.store.load(h.planName)?.status, "paused")
  await assert.rejects(
    () => h.fire("tool.execute.before", { id: "c5", sessionID: sesA, tool: "write", input: {} }),
    /Plan is paused/,
  )

  // Hand off to sesB via /implement and complete in sesB -> sesB released, sesA remains protected!
  const { sessionID: sesB } = await h.rpc.start(h.planName)
  assert.ok(sesB && sesB !== sesA)
  await h.runTool(sesB, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sesB, "shell", { command: "# plan-check\necho ok" })
  await h.runTool(sesB, "todowrite", { todos: [{ content: taskLine, status: "completed" }] })
  await h.runTool(sesB, "shell", { command: "# plan-check\necho final" })
  await h.runTool(sesB, "plan_checkpoint", { action: "finish" })
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sesB } })
  await h.flushEvents()

  // sesB is released to normal Build; /plan-pause on sesB leaves Build available
  await h.fire("tool.execute.before", { id: "c6", sessionID: sesB, tool: "write", input: {} })
  const pauseReleased = await h.rpc.pause(sesB)
  assert.match(pauseReleased.message, /Build remains available/)

  // sesA is NOT released!
  await assert.rejects(
    () => h.fire("tool.execute.before", { id: "c7", sessionID: sesA, tool: "write", input: {} }),
    /handed off to another session|completed in another session/,
  )
})

test("4.1 & 4.3 cleanup failure keeps Build available and limits explicit retries to 3", async (t) => {
  const h = createHarness(t, { autoCleanup: true })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await completePlanTurn(h, sessionID)

  // Make plans directory read-only so automatic cleanup fails when unlinking demo.md
  chmodSync(h.plansDir, 0o500)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID } })
  await h.flushEvents()

  // Implementation succeeded, Build is immediately available, cleanup warning emitted, 0 retries used
  const outcome = h.outcomes.at(-1)!
  assert.equal(outcome.success, true)
  assert.ok(outcome.cleanupWarning)
  assert.equal(outcome.cleanupRetriesRemaining, 3)
  assert.equal(h.store.load(h.planName)?.status, "cleanup")
  assert.equal(h.store.load(h.planName)?.cleanupRetries, 0)
  await h.fire("tool.execute.before", { id: "c8", sessionID, tool: "write", input: {} })

  // Viewing via /implement (start) returns pending info without consuming a retry
  const pending = await h.rpc.start(h.planName)
  assert.equal(pending.cleanupPending, true)
  assert.equal(pending.retriesRemaining, 3)
  assert.equal(h.store.load(h.planName)?.cleanupRetries, 0)

  // Three explicit failed retries exhaust the limit
  for (let i = 1; i <= 3; i++) {
    const res = await h.rpc.cleanup(h.planName)
    assert.equal(res.cleaned, false)
    assert.equal(res.retriesRemaining, 3 - i)
    assert.equal(h.store.load(h.planName)?.cleanupRetries, i)
  }

  // Fourth retry is refused even if permissions are restored
  chmodSync(h.plansDir, 0o700)
  const fourth = await h.rpc.cleanup(h.planName)
  assert.equal(fourth.cleaned, false)
  assert.equal(fourth.retriesRemaining, 0)
  assert.ok(fourth.remainingFiles?.length === 2)
  assert.ok(existsSync(join(h.plansDir, h.planName)))
  assert.equal(h.store.load(h.planName)?.cleanupRetries, 3)

  // Tampered plan stops cleanup without consuming retries
  const plan2 = "tampered.md"
  writeFileSync(join(h.plansDir, plan2), "# Original\n")
  const { sessionID: s2 } = await h.rpc.start(plan2)
  assert.ok(s2)
  await completePlanTurn(h, s2)
  chmodSync(h.plansDir, 0o500)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s2 } })
  await h.flushEvents()
  chmodSync(h.plansDir, 0o700)
  unlinkSync(join(h.plansDir, plan2))
  symlinkSync(join(h.plansDir, h.planName), join(h.plansDir, plan2))
  const tampered = await h.rpc.cleanup(plan2)
  assert.equal(tampered.cleaned, false)
  assert.ok(tampered.suspicious)
  assert.equal(h.store.load(plan2)?.cleanupRetries, 0)
})

test("regression: swapped journal between commit and auto-cleanup is not deleted or overwritten", async (t) => {
  const h = createHarness(t, { autoCleanup: true })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await completePlanTurn(h, sessionID)

  // Swap both the plan and index with another run's valid cleanup journal during metadata sync
  h.setOnMetadataUpdate((_sid, metadata) => {
    const binding = metadata?.["local.plan-manager"] as any
    if (binding?.state !== "completed") return
    const current = h.store.load(h.planName)!
    writeFileSync(join(h.plansDir, h.planName), "# Another run's plan\n")
    const otherPlan = h.store.readPlan(h.planName)
    h.store.save(h.planName, {
      ...current,
      planHash: otherPlan.hash,
      lastSessionID: "ses_other_run",
    })
  })

  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID } })
  await h.flushEvents()
  h.setOnMetadataUpdate(undefined)

  const outcome = h.outcomes.at(-1)!
  assert.equal(outcome.success, true)
  assert.ok(outcome.suspicious)
  assert.match(outcome.suspicious, /Cleanup journal/)
  // Files of the other run were NOT deleted and the journal was NOT overwritten
  assert.ok(existsSync(join(h.plansDir, h.planName)))
  assert.equal(h.store.load(h.planName)?.lastSessionID, "ses_other_run")
})

test("regression: blocker cannot be self-cleared without user reply or cleared after failed availability check", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sessionID, "plan_checkpoint", { action: "block", reason: "Need VPN access", kind: "input" })

  // Same turn: cannot clear blocker or edit or run shell checks before user replies
  await assert.rejects(
    () => h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Need VPN access" }),
    /Wait for the user's reply/,
  )
  await assert.rejects(
    () => h.runTool(sessionID, "write", { path: "x.txt", content: "hi" }),
    /Wait for the user's reply/,
  )
  await assert.rejects(
    () => h.runTool(sessionID, "shell", { command: "# plan-check\necho vpn" }),
    /Wait for the user's reply/,
  )

  // Turn ends -> awaiting_input
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID } })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName)?.status, "awaiting_input")

  // User replies -> session resumes
  await h.fire("session.prompt", { sessionID, metadata: {} })
  // Availability check FAILS (exitCode 1)
  await h.runTool(sessionID, "shell", { command: "# plan-check\ncurl -sf https://vpn.internal" }, { output: { exitCode: 1 }, metadata: { exit: 1 } })
  // Clearing blocker after failed availability check is REJECTED and edits remain blocked
  await assert.rejects(
    () => h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Need VPN access" }),
    /failed availability check/,
  )
  await assert.rejects(
    () => h.runTool(sessionID, "write", { path: "x.txt", content: "hi" }),
    /Edits are blocked/,
  )

  // Availability check PASSES (exitCode 0) -> now clear is allowed; revalidate resumed task before editing
  await h.runTool(sessionID, "shell", { command: "# plan-check\ncurl -sf https://vpn.internal" }, { output: { exitCode: 0 }, metadata: { exit: 0 } })
  await h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Need VPN access" })
  await h.runTool(sessionID, "shell", { command: "# plan-check\necho revalidate" })
  await h.runTool(sessionID, "write", { path: "x.txt", content: "hi" })
})

test("regression: /plan-pause before first todowrite persists pause and blocks plain prompt continuation", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  assert.equal(h.store.load(h.planName), undefined)

  // Pause before any todowrite
  await h.rpc.pause(sessionID)
  assert.equal((h.sessions.get(sessionID)!.metadata["local.plan-manager"] as any).state, "paused")

  // Plain user prompt must NOT resume execution
  await h.fire("session.prompt", { sessionID, metadata: {} })
  await assert.rejects(
    () => h.fire("tool.execute.before", { id: "p1", sessionID, tool: "write", input: {} }),
    /Plan is paused/,
  )
  const perm = { sessionID, action: "shell", effect: "allow", source: { type: "user" } }
  await h.fire("permission.evaluate", perm)
  assert.equal(perm.effect, "deny")

  // Lock was released so /implement can start cleanly
  const next = await h.rpc.start(h.planName)
  assert.ok(next.sessionID && next.sessionID !== sessionID)
})

test("regression: session A cannot restart a plan completed in session B after identical Markdown is restored", async (t) => {
  const h = createHarness(t, { autoCleanup: true })
  await h.startServer()
  const originalMarkdown = readFileSync(join(h.plansDir, h.planName), "utf8")

  // Session A initializes and pauses
  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.rpc.pause(sesA)

  // Session B resumes and completes with autoCleanup: true (deletes plan + index)
  const { sessionID: sesB } = await h.rpc.start(h.planName)
  assert.ok(sesB && sesB !== sesA)
  await h.runTool(sesB, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sesB, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sesB, "shell", { command: "# plan-check\necho ok" })
  await h.runTool(sesB, "todowrite", { todos: [{ content: taskLine, status: "completed" }] })
  await h.runTool(sesB, "shell", { command: "# plan-check\necho final" })
  await h.runTool(sesB, "plan_checkpoint", { action: "finish" })
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sesB } })
  await h.flushEvents()
  assert.equal(existsSync(join(h.plansDir, h.planName)), false)
  assert.equal(h.store.load(h.planName), undefined)

  // Restore identical Markdown
  writeFileSync(join(h.plansDir, h.planName), originalMarkdown)

  // Session A must NOT re-attach or start the plan on a plain prompt
  await h.fire("session.prompt", { sessionID: sesA, metadata: {} })
  assert.equal(h.store.load(h.planName), undefined)
  await assert.rejects(
    () => h.fire("tool.execute.before", { id: "r1", sessionID: sesA, tool: "write", input: {} }),
    /handed off|Cannot confirm/,
  )
})

test("regression: lock is not released before an in-flight operation finishes or cancels", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })

  // Start a shell check without firing execute.after yet
  const callID = "in_flight_shell"
  await h.fire("tool.execute.before", { id: callID, sessionID, tool: "shell", input: { command: "# plan-check\nsleep 1" } })

  // User presses Stop/Esc while the shell call is still running
  h.pushEvent({ type: "session.execution.interrupted", data: { sessionID, reason: "user" } })
  await new Promise((r) => setTimeout(r, 150))

  // Lock MUST still be held while the operation has not finished/cancelled
  await assert.rejects(() => h.store.lock(h.planName), /already running/)
  assert.equal(h.store.load(h.planName)?.status, "running")

  // Operation finishes/cancels -> now settle completes and releases the lock
  await h.fire("tool.execute.after", { id: callID, sessionID, tool: "shell", status: "cancelled" })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName)?.status, "awaiting_input")
  const release = await h.store.lock(h.planName)
  await release()
})

test("regression: awaiting_decision survives /implement restore followed by server restart", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  let dispose = await h.startServer()

  // Session A records a decision blocker and ends turn
  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sesA, "plan_checkpoint", { action: "block", reason: "Choose strategy A or B", kind: "decision" })
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sesA } })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName)?.status, "awaiting_decision")
  assert.equal(h.store.load(h.planName)?.stopReason, "decision_required")

  // Restore via /implement in Session B (waiting for decision, no reply yet)
  const { sessionID: sesB } = await h.rpc.start(h.planName)
  assert.ok(sesB && sesB !== sesA)

  // Server restarts before user replies!
  await dispose()
  const afterRestart = h.store.load(h.planName)!
  assert.equal(afterRestart.status, "awaiting_decision")
  assert.equal(afterRestart.stopReason, "decision_required")
  assert.deepEqual(afterRestart.blockers, ["Choose strategy A or B"])

  // Restart server and restore again -> still awaiting_decision
  dispose = await h.startServer()
  const { sessionID: sesC, message: msgC } = await h.rpc.start(h.planName)
  assert.ok(sesC)
  assert.match(msgC, /awaiting decision/i)
})

test("regression (P1 #1): manual cleanup retry refuses to delete files swapped during metadata sync", async (t) => {
  const h = createHarness(t, { autoCleanup: true })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await completePlanTurn(h, sessionID)

  // Defer cleanup due to initial metadata sync failure
  h.setFailMetadataUpdate(true)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID } })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName)?.status, "cleanup")

  // On manual retry, swap both plan and journal during ensureCompletedMetadataSynced
  h.setFailMetadataUpdate(false)
  h.setOnMetadataUpdate((_sid, metadata) => {
    const binding = metadata?.["local.plan-manager"] as any
    if (binding?.state !== "completed") return
    const current = h.store.load(h.planName)!
    writeFileSync(join(h.plansDir, h.planName), "# Foreign plan swapped during retry\n")
    const otherPlan = h.store.readPlan(h.planName)
    h.store.save(h.planName, {
      ...current,
      planHash: otherPlan.hash,
      lastSessionID: "ses_foreign_retry",
    })
  })

  const res = await h.rpc.cleanup(h.planName)
  h.setOnMetadataUpdate(undefined)
  assert.equal(res.cleaned, false)
  assert.ok(res.suspicious)
  assert.match(res.suspicious, /Cleanup journal/)
  // Neither foreign file was deleted, and foreign journal was not modified
  assert.ok(existsSync(join(h.plansDir, h.planName)))
  assert.equal(readFileSync(join(h.plansDir, h.planName), "utf8"), "# Foreign plan swapped during retry\n")
  assert.equal(h.store.load(h.planName)?.lastSessionID, "ses_foreign_retry")
})

test("regression (P1 #2): auto-cleanup does not overwrite a foreign completed journal swapped before cleanup", async (t) => {
  const h = createHarness(t, { autoCleanup: true })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await completePlanTurn(h, sessionID)

  // Replace the journal with a foreign status="completed" journal during metadata sync
  h.setOnMetadataUpdate((_sid, metadata) => {
    const binding = metadata?.["local.plan-manager"] as any
    if (binding?.state !== "completed") return
    const current = h.store.load(h.planName)!
    h.store.save(h.planName, {
      ...current,
      status: "completed",
      lastSessionID: "ses_foreign_completed",
      cleanupRetries: 0,
      cleanupError: null,
    })
  })

  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID } })
  await h.flushEvents()
  h.setOnMetadataUpdate(undefined)

  const outcome = h.outcomes.at(-1)!
  assert.equal(outcome.success, true)
  assert.ok(outcome.suspicious)
  // Foreign completed journal MUST NOT be overwritten back to cleanup
  const after = h.store.load(h.planName)!
  assert.equal(after.status, "completed")
  assert.equal(after.lastSessionID, "ses_foreign_completed")
  assert.ok(existsSync(join(h.plansDir, h.planName)))
})

test("regression (P1 #3): erroneous lastSessionID in cleanup journal cannot unprotect a paused session of another plan", async (t) => {
  const h = createHarness(t, { autoCleanup: true })
  await h.startServer()

  // Create and pause plan-b in sesB
  const planB = "plan-b.md"
  writeFileSync(join(h.plansDir, planB), "# Plan B\n")
  const { sessionID: sesB } = await h.rpc.start(planB)
  assert.ok(sesB)
  await h.runTool(sesB, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.rpc.pause(sesB)
  assert.equal(h.store.load(planB)?.status, "paused")

  // Complete demo.md with deferred metadata sync
  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  await completePlanTurn(h, sesA)
  h.setFailMetadataUpdate(true)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sesA } })
  await h.flushEvents()
  h.setFailMetadataUpdate(false)

  // Tamper demo.md's cleanup journal to point lastSessionID at sesB
  const tampered = h.store.load(h.planName)!
  h.store.save(h.planName, { ...tampered, lastSessionID: sesB })

  const res = await h.rpc.cleanup(h.planName)
  assert.equal(res.cleaned, false)
  assert.ok(res.suspicious)

  // sesB MUST remain bound to plan-b and protected (not converted to completed!)
  const metaB = h.sessions.get(sesB)!.metadata["local.plan-manager"] as any
  assert.equal(metaB.plan, planB)
  assert.equal(metaB.state, "managed")
  await assert.rejects(
    () => h.fire("tool.execute.before", { id: "p1_3", sessionID: sesB, tool: "write", input: {} }),
    /Plan is paused/,
  )
})

test("regression (P1 #4): input blocker cannot be cleared before check or bypassed with an unrelated passing check", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sessionID, "plan_checkpoint", { action: "block", reason: "Need VPN", kind: "input" })

  // User replies
  await h.fire("session.prompt", { sessionID, metadata: {} })

  // Bypass #1: clearing BEFORE running any availability check is rejected
  await assert.rejects(
    () => h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Need VPN" }),
    /# plan-check/,
  )

  // Availability check fails
  await h.runTool(sessionID, "shell", { command: "# plan-check\ncurl -sf https://vpn.internal" }, { output: { exitCode: 1 }, metadata: { exit: 1 } })

  // Bypass #2: running a different trivial passing check (pwd) does NOT clear the failed check
  await h.runTool(sessionID, "shell", { command: "# plan-check\npwd" }, { output: { exitCode: 0 }, metadata: { exit: 0 } })
  await assert.rejects(
    () => h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Need VPN" }),
    /failed availability check/,
  )
  await assert.rejects(
    () => h.runTool(sessionID, "write", { path: "x.txt", content: "hi" }),
    /Edits are blocked/,
  )

  // Rerunning the EXACT failed check command with exit 0 allows clearing and writing
  await h.runTool(sessionID, "shell", { command: "# plan-check\ncurl -sf https://vpn.internal" }, { output: { exitCode: 0 }, metadata: { exit: 0 } })
  await h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Need VPN" })
  await h.runTool(sessionID, "write", { path: "x.txt", content: "hi" })
})

test("regression (P1 #5): uninitialized session A cannot restart after B completes and checks branch on restore", async (t) => {
  const h = createHarness(t, { autoCleanup: true, git: true })
  await h.startServer()
  const originalMarkdown = readFileSync(join(h.plansDir, h.planName), "utf8")

  // Session A starts and is stopped BEFORE first todowrite
  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  h.pushEvent({ type: "session.execution.interrupted", data: { sessionID: sesA, reason: "user" } })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName), undefined)

  // Session B starts, completes, and deletes both files
  const { sessionID: sesB } = await h.rpc.start(h.planName)
  assert.ok(sesB && sesB !== sesA)
  await completePlanTurn(h, sesB)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sesB } })
  await h.flushEvents()
  assert.equal(existsSync(join(h.plansDir, h.planName)), false)
  assert.equal(h.store.load(h.planName), undefined)

  // Restore identical Markdown
  writeFileSync(join(h.plansDir, h.planName), originalMarkdown)

  // Session A MUST NOT re-attach or restart the plan
  await h.fire("session.prompt", { sessionID: sesA, metadata: {} })
  await assert.rejects(
    () => h.fire("tool.execute.before", { id: "p1_5a", sessionID: sesA, tool: "todowrite", input: {} }),
    /handed off/,
  )

  // Part B: uninitialized session verifies original branch on restore
  const plan2 = "branch-check.md"
  writeFileSync(join(h.plansDir, plan2), "# Branch check plan\n")
  const { sessionID: sesC } = await h.rpc.start(plan2)
  assert.ok(sesC)
  h.pushEvent({ type: "session.execution.interrupted", data: { sessionID: sesC, reason: "user" } })
  await h.flushEvents()

  // Switch branch before user replies in sesC
  execFileSync("git", ["-C", h.project, "switch", "-c", "other-branch"], { stdio: "pipe" })
  await h.fire("session.prompt", { sessionID: sesC, metadata: {} })
  // sesC must NOT have re-attached on the wrong branch
  await assert.rejects(
    () => h.fire("tool.execute.before", { id: "p1_5b", sessionID: sesC, tool: "todowrite", input: {} }),
    /Plan was not initialized/,
  )
})

test("regression (P2 #1): process crash after /implement restore preserves awaiting_decision on disk", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sesA, "plan_checkpoint", { action: "block", reason: "Choose A or B", kind: "decision" })
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sesA } })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName)?.status, "awaiting_decision")

  // Restore via /implement -> Session B created, waiting for user reply
  const { sessionID: sesB, message: msgB } = await h.rpc.start(h.planName)
  assert.ok(sesB && sesB !== sesA)
  assert.match(msgB, /awaiting decision/i)

  // WITHOUT graceful dispose() (simulating SIGKILL crash!), on-disk index MUST already be awaiting_decision!
  const onDisk = h.store.load(h.planName)!
  assert.equal(onDisk.status, "awaiting_decision")
  assert.equal(onDisk.stopReason, "decision_required")
  assert.equal(onDisk.activeSessionID, null)
  assert.equal(onDisk.lastSessionID, sesB)

  // Replying in sesB re-attaches, requires todowrite restore, and allows clearing the decision blocker
  await h.fire("session.prompt", { sessionID: sesB, metadata: {} })
  assert.equal(h.store.load(h.planName)?.status, "running")
  await assert.rejects(
    () => h.runTool(sesB, "plan_checkpoint", { action: "clear", reason: "Choose A or B" }),
    /Native TODO initialization or restoration must finish/,
  )
  await h.runTool(sesB, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sesB, "plan_checkpoint", { action: "clear", reason: "Choose A or B" })
  assert.deepEqual(h.store.load(h.planName)?.blockers, [])
})

test("regression (P2 #2): clearing decision blocker leaves remaining input blocker as input, not decision", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sessionID, "plan_checkpoint", { action: "block", reason: "Need VPN", kind: "input" })
  await h.runTool(sessionID, "plan_checkpoint", { action: "block", reason: "Choose A or B", kind: "decision" })

  // User replies -> clear decision blocker
  await h.fire("session.prompt", { sessionID, metadata: {} })
  await h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Choose A or B" })

  // Remaining blocker is "input" -> # plan-check availability check MUST be allowed (not blocked as decision!)
  await h.runTool(sessionID, "shell", { command: "# plan-check\necho vpn-check" }, { output: { exitCode: 1 }, metadata: { exit: 1 } })

  // If turn ends now, status MUST be awaiting_input (NOT awaiting_decision)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID } })
  await h.flushEvents()
  const saved = h.store.load(h.planName)!
  assert.equal(saved.status, "awaiting_input")
  assert.equal(saved.stopReason, "input_requested")
  assert.deepEqual(saved.blockers, ["Need VPN"])
})

test("regression (P2 #3): early pause metadata write failure rejects RPC instead of reporting success", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  h.setFailMetadataUpdate(true)

  await assert.rejects(
    () => h.rpc.pause(sessionID),
    /Failed to save paused state/,
  )
})

test("regression (P2 #4): user clarification arriving while waiting for operation cancellation is not lost", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })

  // Start an in-flight shell call
  const callID = "slow_shell_call"
  await h.fire("tool.execute.before", { id: callID, sessionID, tool: "shell", input: { command: "# plan-check\nsleep 1" } })

  // User presses Stop/Esc
  h.pushEvent({ type: "session.execution.interrupted", data: { sessionID, reason: "user" } })
  await new Promise((r) => setTimeout(r, 50))

  // User sends clarification BEFORE the shell call finishes cancelling
  const promptPromise = h.fire("session.prompt", { sessionID, metadata: {} })
  await new Promise((r) => setTimeout(r, 30))

  // Now the shell call finishes cancelling
  await h.fire("tool.execute.after", { id: callID, sessionID, tool: "shell", status: "cancelled" })
  await promptPromise

  // Session MUST have automatically re-attached to running without needing a second message!
  assert.equal(h.store.load(h.planName)?.status, "running")
  assert.equal(h.store.load(h.planName)?.activeSessionID, sessionID)
  // Agent can immediately run the revalidation check
  await h.runTool(sessionID, "shell", { command: "# plan-check\necho revalidated" })
})

test("regression (round 2 P1 #1): completed session keeps Build when plan filename is reused and erroneous owner does not block foreign session", async (t) => {
  const h = createHarness(t, { autoCleanup: true })
  await h.startServer()

  // 1. Session A completes demo.md with autoCleanup: true
  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  await completePlanTurn(h, sesA)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sesA } })
  await h.flushEvents()
  assert.equal(existsSync(join(h.plansDir, h.planName)), false)

  // 2. Normal Build edit in A succeeds
  await h.fire("tool.execute.before", { id: "r2_1a", sessionID: sesA, tool: "write", input: {} })

  // 3. Create a completely different plan under the same filename demo.md
  writeFileSync(join(h.plansDir, h.planName), "# Brand new plan\n\nDo something else.\n")

  // 4. Session B runs the new plan
  const { sessionID: sesB } = await h.rpc.start(h.planName)
  assert.ok(sesB && sesB !== sesA)

  // 5. Session A MUST STILL keep Build (its completed metadata must NOT be overwritten to superseded!)
  assert.equal((h.sessions.get(sesA)!.metadata["local.plan-manager"] as any).state, "completed")
  await h.fire("tool.execute.before", { id: "r2_1b", sessionID: sesA, tool: "write", input: {} })

  // Complete B and test erroneous owner ID pointing to an unrelated normal session
  await completePlanTurn(h, sesB)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sesB } })
  await h.flushEvents()

  h.sessions.set("unrelated-ses", { id: "unrelated-ses", metadata: { otherPlugin: true } })
  writeFileSync(join(h.plansDir, h.planName), "# Third plan\n")
  h.store.writeOwner(h.planName, "unrelated-ses")
  const { sessionID: sesC } = await h.rpc.start(h.planName)
  assert.ok(sesC)
  // Unrelated session MUST NOT be modified or blocked
  assert.equal(h.sessions.get("unrelated-ses")!.metadata["local.plan-manager"], undefined)
  await h.fire("tool.execute.before", { id: "r2_1c", sessionID: "unrelated-ses", tool: "write", input: {} })
})

test("regression (round 2 P1 #2): failed availability check persists across turns and cannot be bypassed with pwd", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sessionID, "plan_checkpoint", { action: "block", reason: "Need VPN", kind: "input" })

  // Turn 1 ends -> awaiting_input
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID } })
  await h.flushEvents()

  // Turn 2: user replies -> availability check FAILS (exit 1) -> turn ends
  await h.fire("session.prompt", { sessionID, metadata: {} })
  await h.runTool(sessionID, "shell", { command: "# plan-check\ncurl -sf https://vpn.internal" }, { output: { exitCode: 1 }, metadata: { exit: 1 } })
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID } })
  await h.flushEvents()

  // Turn 3: new user reply -> running pwd (exit 0) MUST NOT bypass the failed curl check from Turn 2!
  await h.fire("session.prompt", { sessionID, metadata: {} })
  await h.runTool(sessionID, "shell", { command: "# plan-check\npwd" }, { output: { exitCode: 0 }, metadata: { exit: 0 } })
  await assert.rejects(
    () => h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Need VPN" }),
    /failed availability check/,
  )
  await assert.rejects(
    () => h.runTool(sessionID, "write", { path: "x.txt", content: "hi" }),
    /Edits are blocked/,
  )

  // Rerunning the exact failed check with exit 0 clears it
  await h.runTool(sessionID, "shell", { command: "# plan-check\ncurl -sf https://vpn.internal" }, { output: { exitCode: 0 }, metadata: { exit: 0 } })
  await h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Need VPN" })
  await h.runTool(sessionID, "shell", { command: "# plan-check\necho revalidate" })
  await h.runTool(sessionID, "write", { path: "x.txt", content: "hi" })
})

test("regression (round 2 P1 #3): mixed input and decision blockers preserve individual kinds across turns", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sessionID, "plan_checkpoint", { action: "block", reason: "Need VPN", kind: "input" })
  await h.runTool(sessionID, "plan_checkpoint", { action: "block", reason: "Choose A or B", kind: "decision" })

  // Turn ends -> awaiting_decision on disk, with per-blocker kinds preserved
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID } })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName)?.status, "awaiting_decision")

  // Next turn: user replies -> clear decision blocker
  await h.fire("session.prompt", { sessionID, metadata: {} })
  await h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Choose A or B" })

  // Remaining "Need VPN" MUST STILL be an "input" blocker and require # plan-check before clearing!
  await assert.rejects(
    () => h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Need VPN" }),
    /# plan-check/,
  )
  await h.runTool(sessionID, "shell", { command: "# plan-check\necho vpn-ok" })
  await h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "Need VPN" })
})

test("regression (round 2 P1 #4): /implement rejects branch switch after early pause before first TODO", async (t) => {
  const h = createHarness(t, { autoCleanup: false, git: true })
  await h.startServer()

  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  assert.equal(h.store.load(h.planName), undefined)

  // Pause before first todowrite on main
  await h.rpc.pause(sesA)
  assert.equal((h.sessions.get(sesA)!.metadata["local.plan-manager"] as any).state, "paused")

  // Switch branch to other-branch and try /implement
  execFileSync("git", ["-C", h.project, "switch", "-c", "other-branch"], { stdio: "pipe" })
  await assert.rejects(
    () => h.rpc.start(h.planName),
    /Different project, worktree, or branch/,
  )
})

test("regression (round 2 P2 #1): crash immediately after block(decision) before turn ends preserves awaiting_decision", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sesA, "plan_checkpoint", { action: "block", reason: "Choose A or B", kind: "decision" })

  // Simulate SIGKILL crash BEFORE turn ends (index is still status="running", no settle() called!)
  const crashedIndex = h.store.load(h.planName)!
  assert.equal(crashedIndex.status, "running")
  assert.equal(crashedIndex.blockerKinds?.["Choose A or B"], "decision")

  // Copy plansDir/indexesDir to a fresh server context (simulating OS releasing lock on SIGKILL)
  const root2 = mkdtempSync(join(realpathSync(tmpdir()), "plan-manager-crash-test-"))
  t.after(() => rmSync(root2, { recursive: true, force: true }))
  const project2 = join(root2, "project")
  const plans2 = join(root2, "plan")
  const indexes2 = join(root2, "todo")
  mkdirSync(project2, { recursive: true })
  mkdirSync(plans2, { recursive: true })
  mkdirSync(indexes2, { recursive: true })
  writeFileSync(join(plans2, h.planName), readFileSync(join(h.plansDir, h.planName)))
  const store2 = new Store(plans2, indexes2)
  store2.save(h.planName, {
    ...crashedIndex,
    project: project2,
    worktree: project2,
    planPath: join(plans2, h.planName),
  })
  const ctx2: any = {
    ...h.ctx,
    options: { plansDirectory: plans2, indexesDirectory: indexes2, autoCleanup: false },
    location: { directory: project2 },
  }
  let rpc2: any
  ctx2.rpc = {
    register: async (_def: any, handlers: any) => {
      rpc2 = handlers
      return { events: { emit: async () => {} } }
    },
  }
  const dispose2 = await setupPlanManager(ctx2)
  t.after(async () => { await dispose2() })
  const restored = await rpc2.start({ name: h.planName }, { error: (_c: string, m: string) => new Error(m) }) as StartResult
  assert.match(restored.message, /awaiting decision/i)
  const afterRestore = store2.load(h.planName)!
  assert.equal(afterRestore.status, "awaiting_decision")
  assert.equal(afterRestore.stopReason, "decision_required")
})

test("regression (round 2 P2 #2): slow cancellation in plan 1 does not delay events or lose clarification in plan 2", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const plan2 = "second.md"
  writeFileSync(join(h.plansDir, plan2), "# Second plan\n\nDo step one.\n")

  // Start Plan 1 and Plan 2
  const { sessionID: ses1 } = await h.rpc.start(h.planName)
  const { sessionID: ses2 } = await h.rpc.start(plan2)
  assert.ok(ses1 && ses2)

  await h.runTool(ses1, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(ses1, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(ses2, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(ses2, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })

  // Plan 1 starts a slow in-flight shell call and receives Stop/Esc (still waiting for cancellation!)
  await h.fire("tool.execute.before", { id: "p1_slow", sessionID: ses1, tool: "shell", input: { command: "# plan-check\nsleep 5" } })
  h.pushEvent({ type: "session.execution.interrupted", data: { sessionID: ses1, reason: "user" } })

  // Plan 2 ALSO receives Stop/Esc while Plan 1 is still waiting for p1_slow to cancel!
  h.pushEvent({ type: "session.execution.interrupted", data: { sessionID: ses2, reason: "user" } })
  await new Promise((r) => setTimeout(r, 80))

  // Plan 2 MUST already have settled to awaiting_input even though Plan 1 is STILL blocked on p1_slow!
  assert.equal(h.store.load(plan2)?.status, "awaiting_input")
  assert.equal(h.store.load(h.planName)?.status, "running")

  // User sends clarification in Plan 2 -> re-attaches immediately without waiting for Plan 1!
  await h.fire("session.prompt", { sessionID: ses2, metadata: {} })
  assert.equal(h.store.load(plan2)?.status, "running")
  assert.equal(h.store.load(plan2)?.activeSessionID, ses2)

  // Clean up Plan 1's in-flight call so dispose() exits cleanly
  await h.fire("tool.execute.after", { id: "p1_slow", sessionID: ses1, tool: "shell", status: "cancelled" })
})

test("regression (round 3 P1 #1): no deadlock between failed input check and decision blocker (including after handoff)", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })

  // 1. Request access via block(input)
  await h.runTool(sesA, "plan_checkpoint", { action: "block", reason: "Need VPN", kind: "input" })
  // 2. User replies, availability check fails with exit 1
  await h.fire("session.prompt", { sessionID: sesA, metadata: {} })
  await h.runTool(sesA, "shell", { command: "# plan-check\ncurl -sf https://vpn.internal" }, { output: { exitCode: 1 }, metadata: { exit: 1 } })
  // 3. Agent requests decision via block(decision) and turn ends
  await h.runTool(sesA, "plan_checkpoint", { action: "block", reason: "Choose fallback", kind: "decision" })
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sesA } })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName)?.status, "awaiting_decision")

  // Hand off to a new session via /implement
  const { sessionID: sesB } = await h.rpc.start(h.planName)
  assert.ok(sesB && sesB !== sesA)
  // 4. User replies with decision
  await h.fire("session.prompt", { sessionID: sesB, metadata: {} })
  await h.runTool(sesB, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })

  // Clearing decision MUST succeed even though failedBlockerChecks has curl!
  await h.runTool(sesB, "plan_checkpoint", { action: "clear", reason: "Choose fallback" })

  // Input blocker MUST STILL require rerunning the exact failed availability check
  await assert.rejects(
    () => h.runTool(sesB, "plan_checkpoint", { action: "clear", reason: "Need VPN" }),
    /failed availability check/,
  )
  // Now availability check can run (decision is cleared!) and succeeds -> input blocker can be cleared
  await h.runTool(sesB, "shell", { command: "# plan-check\ncurl -sf https://vpn.internal" }, { output: { exitCode: 0 }, metadata: { exit: 0 } })
  await h.runTool(sesB, "plan_checkpoint", { action: "clear", reason: "Need VPN" })
  assert.deepEqual(h.store.load(h.planName)?.blockers, [])
})

test("regression (round 3 P1 #2): modifying Markdown after early pause does not bypass branch or plan-hash checks on /implement", async (t) => {
  const h = createHarness(t, { autoCleanup: false, git: true })
  await h.startServer()

  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  await h.rpc.pause(sesA)

  // Switch branch AND modify Markdown -> MUST still be rejected by branch check!
  execFileSync("git", ["-C", h.project, "switch", "-c", "other-branch"], { stdio: "pipe" })
  writeFileSync(join(h.plansDir, h.planName), "# Modified plan on another branch\n")
  await assert.rejects(
    () => h.rpc.start(h.planName),
    /Different project, worktree, or branch/,
  )

  // Switch back to main with modified Markdown -> MUST be rejected by plan-hash check!
  execFileSync("git", ["-C", h.project, "switch", "main"], { stdio: "pipe" })
  await assert.rejects(
    () => h.rpc.start(h.planName),
    /Plan changed/,
  )
})

test("regression (round 3 P2 #1): failedBlockerChecks are exposed in model system context and plan-view details", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sesA, "plan_checkpoint", { action: "block", reason: "Need VPN", kind: "input" })
  await h.fire("session.prompt", { sessionID: sesA, metadata: {} })
  await h.runTool(sesA, "shell", { command: "# plan-check\ncurl -sf https://vpn.internal" }, { output: { exitCode: 1 }, metadata: { exit: 1 } })
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sesA } })
  await h.flushEvents()

  // /plan-status details() includes the failed availability check command and directory
  const saved = h.store.load(h.planName)!
  const detailLines = details(saved)
  assert.ok(detailLines.some((line) => line.includes("Failed availability check: curl -sf https://vpn.internal")))

  // Hand off to a new session and reply -> session.context system prompt includes failedBlockerChecks
  const { sessionID: sesB } = await h.rpc.start(h.planName)
  assert.ok(sesB && sesB !== sesA)
  await h.fire("session.prompt", { sessionID: sesB, metadata: {} })
  const ctxEvent = { sessionID: sesB, system: [] as Array<{ type: string; text: string }> }
  await h.fire("session.context", ctxEvent)
  assert.equal(ctxEvent.system.length, 1)
  assert.match(ctxEvent.system[0].text, /failedBlockerChecks/)
  assert.match(ctxEvent.system[0].text, /curl -sf https:\/\/vpn\.internal/)
})

test("regression (round 3 P2 #2): rpc.list shows awaiting_decision immediately after crash right after block(decision)", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sesA, "plan_checkpoint", { action: "block", reason: "Choose A or B", kind: "decision" })
  const crashedIndex = h.store.load(h.planName)!
  assert.equal(crashedIndex.status, "running")

  // Fresh server after SIGKILL crash (no rpc.start called yet!)
  const root2 = mkdtempSync(join(realpathSync(tmpdir()), "plan-manager-list-crash-"))
  t.after(() => rmSync(root2, { recursive: true, force: true }))
  const project2 = join(root2, "project")
  const plans2 = join(root2, "plan")
  const indexes2 = join(root2, "todo")
  mkdirSync(project2, { recursive: true })
  mkdirSync(plans2, { recursive: true })
  mkdirSync(indexes2, { recursive: true })
  writeFileSync(join(plans2, h.planName), readFileSync(join(h.plansDir, h.planName)))
  const store2 = new Store(plans2, indexes2)
  store2.save(h.planName, {
    ...crashedIndex,
    project: project2,
    worktree: project2,
    planPath: join(plans2, h.planName),
  })
  const ctx2: any = {
    ...h.ctx,
    options: { plansDirectory: plans2, indexesDirectory: indexes2, autoCleanup: false },
    location: { directory: project2 },
  }
  let rpc2: any
  ctx2.rpc = {
    register: async (_def: any, handlers: any) => {
      rpc2 = handlers
      return { events: { emit: async () => {} } }
    },
  }
  const dispose2 = await setupPlanManager(ctx2)
  t.after(async () => { await dispose2() })

  const { plans } = await rpc2.list({}, { error: (_c: string, m: string) => new Error(m) }) as { plans: PlanRow[] }
  const row = plans.find((p) => p.name === h.planName)!
  assert.equal(row.index?.status, "awaiting_decision")
  assert.equal(row.index?.stopReason, "decision_required")
  assert.match(summary(row), /awaiting decision/)
})

test("regression (round 4 P1): cannot overwrite existing input blocker kind with decision using the same reason", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sessionID, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sessionID, "plan_checkpoint", { action: "block", reason: "VPN unavailable", kind: "input" })
  await h.fire("session.prompt", { sessionID, metadata: {} })
  await h.runTool(sessionID, "shell", { command: "# plan-check\ncurl -sf https://vpn.internal" }, { output: { exitCode: 1 }, metadata: { exit: 1 } })

  // Attempting to re-record the SAME reason as "decision" MUST be rejected!
  await assert.rejects(
    () => h.runTool(sessionID, "plan_checkpoint", { action: "block", reason: "VPN unavailable", kind: "decision" }),
    /already recorded as "input"/,
  )

  // Original input blocker and failed check MUST remain intact
  assert.equal(h.store.load(h.planName)?.blockerKinds?.["VPN unavailable"], "input")
  await assert.rejects(
    () => h.runTool(sessionID, "plan_checkpoint", { action: "clear", reason: "VPN unavailable" }),
    /failed availability check/,
  )
  await assert.rejects(
    () => h.runTool(sessionID, "write", { path: "x.txt", content: "hi" }),
    /Edits are blocked/,
  )
})

test("regression (round 4 P2 #1): rpc.list shows awaiting_input immediately after crash right after block(input)", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const { sessionID: sesA } = await h.rpc.start(h.planName)
  assert.ok(sesA)
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(sesA, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await h.runTool(sesA, "plan_checkpoint", { action: "block", reason: "Need VPN", kind: "input" })
  const crashedIndex = h.store.load(h.planName)!
  assert.equal(crashedIndex.status, "running")

  const root2 = mkdtempSync(join(realpathSync(tmpdir()), "plan-manager-list-input-crash-"))
  t.after(() => rmSync(root2, { recursive: true, force: true }))
  const project2 = join(root2, "project")
  const plans2 = join(root2, "plan")
  const indexes2 = join(root2, "todo")
  mkdirSync(project2, { recursive: true })
  mkdirSync(plans2, { recursive: true })
  mkdirSync(indexes2, { recursive: true })
  writeFileSync(join(plans2, h.planName), readFileSync(join(h.plansDir, h.planName)))
  const store2 = new Store(plans2, indexes2)
  store2.save(h.planName, {
    ...crashedIndex,
    project: project2,
    worktree: project2,
    planPath: join(plans2, h.planName),
  })
  const ctx2: any = {
    ...h.ctx,
    options: { plansDirectory: plans2, indexesDirectory: indexes2, autoCleanup: false },
    location: { directory: project2 },
  }
  let rpc2: any
  ctx2.rpc = {
    register: async (_def: any, handlers: any) => {
      rpc2 = handlers
      return { events: { emit: async () => {} } }
    },
  }
  const dispose2 = await setupPlanManager(ctx2)
  t.after(async () => { await dispose2() })

  const { plans } = await rpc2.list({}, { error: (_c: string, m: string) => new Error(m) }) as { plans: PlanRow[] }
  const row = plans.find((p) => p.name === h.planName)!
  assert.equal(row.index?.status, "awaiting_input")
  assert.equal(row.index?.stopReason, "input_requested")
  assert.match(summary(row), /awaiting input/)
})

test("regression (round 4 P2 #2): early /plan-pause before first TODO shows as paused in rpc.list and plan-status", async (t) => {
  const h = createHarness(t, { autoCleanup: false, git: true })
  await h.startServer()

  const { sessionID } = await h.rpc.start(h.planName)
  assert.ok(sessionID)
  await h.rpc.pause(sessionID)

  const { plans } = await h.rpc.list()
  const row = plans.find((p) => p.name === h.planName)!
  assert.equal(row.index, undefined)
  assert.ok(row.earlyPause)
  assert.equal(row.earlyPause.sessionID, sessionID)
  assert.equal(row.earlyPause.branch, "main")
  assert.match(summary(row), /paused \(paused via \/plan-pause\)/)
  assert.ok(earlyPauseDetails(row.earlyPause).some((line) => line.includes("Paused before TODO initialization")))
})
