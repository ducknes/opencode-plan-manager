import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { details, earlyPauseDetails, summary } from "../src/plan-view.ts"
import {
  type CleanupResult, type DeleteConfirmResult, type DeletePrepareResult, type OutcomeEvent, type PlanRow,
  type SettingsSetResult, type SettingsState, type StartResult,
} from "../src/rpc.ts"
import { setupPlanManager } from "../src/server.ts"
import { Store } from "../src/store.ts"

type MockSession = {
  id: string
  title?: string
  metadata: Record<string, unknown>
  permissions?: Array<{ action: string; resource: string; effect: string }>
}

function createHarness(
  t: TestContext,
  opts: {
    autoCleanup?: unknown
    git?: boolean
    storageMap?: Map<string, unknown>
    projectDir?: string
  } = {},
) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "plan-manager-server-test-"))
  t.after(() => {
    try { chmodSync(join(root, "plan"), 0o700) } catch {}
    try { chmodSync(join(root, "todo"), 0o700) } catch {}
    rmSync(root, { recursive: true, force: true })
  })
  const project = opts.projectDir ?? join(root, "project")
  const plansDir = join(root, "plan")
  const indexesDir = join(root, "todo")
  mkdirSync(project, { recursive: true })
  mkdirSync(plansDir, { recursive: true })
  mkdirSync(indexesDir, { recursive: true })
  if (opts.git && !opts.projectDir) {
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
  let failSessionGet = false
  let onMetadataUpdate: ((sessionID: string, metadata?: Record<string, unknown>) => void) | undefined
  const storageMap = opts.storageMap ?? new Map<string, unknown>()
  let failStorageGet = false
  let failStorageSet = false
  let failStorageRemove = false
  const eventQueue: Array<any> = []
  let eventWake: (() => void) | undefined

  const pushEvent = (event: any) => {
    eventQueue.push(event)
    eventWake?.()
    eventWake = undefined
  }

  const options: Record<string, unknown> = { plansDirectory: plansDir, indexesDirectory: indexesDir }
  if ("autoCleanup" in opts && opts.autoCleanup !== undefined) {
    options.autoCleanup = opts.autoCleanup
  }
  const ctx: any = {
    options,
    location: { directory: project },
    storage: {
      get: async (key: string) => {
        if (failStorageGet) throw new Error("Simulated storage read failure")
        return storageMap.get(key)
      },
      set: async (key: string, value: unknown) => {
        if (failStorageSet) throw new Error("Simulated storage write failure")
        storageMap.set(key, value)
      },
      remove: async (key: string) => {
        if (failStorageRemove) throw new Error("Simulated storage remove failure")
        storageMap.delete(key)
      },
      scan: async () => ({ entries: [] }),
    },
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
        if (failSessionGet) throw new Error("Simulated transient session.get error")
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
    settingsGet: () => rpcHandlers.settingsGet({}, rpcErr) as Promise<SettingsState>,
    settingsSet: (mode: "enable" | "disable" | "reset", confirmEnable?: boolean, expectedProject?: string) =>
      rpcHandlers.settingsSet({
        mode,
        ...(confirmEnable !== undefined ? { confirmEnable } : {}),
        ...(expectedProject !== undefined ? { expectedProject } : {}),
      }, rpcErr) as Promise<SettingsSetResult>,
    deletePrepare: (name: string, expected?: { expectedSessionID?: string; expectedPlanHash?: string }) =>
      rpcHandlers.deletePrepare({ name, ...(expected ?? {}) }, rpcErr) as Promise<DeletePrepareResult>,
    deleteConfirm: (token: string) =>
      rpcHandlers.deleteConfirm({ token }, rpcErr) as Promise<DeleteConfirmResult>,
    deleteCancel: (token: string) =>
      rpcHandlers.deleteCancel({ token }, rpcErr) as Promise<{ cancelled: boolean }>,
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
    pushEvent, flushEvents, storageMap,
    setFailMetadataUpdate: (v: boolean) => { failMetadataUpdate = v },
    setFailSessionGet: (v: boolean) => { failSessionGet = v },
    setFailStorageGet: (v: boolean) => { failStorageGet = v },
    setFailStorageSet: (v: boolean) => { failStorageSet = v },
    setFailStorageRemove: (v: boolean) => { failStorageRemove = v },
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

test("1.1 autoCleanup defaults to false when omitted, honors explicit false/true, and rejects invalid type", async (t) => {
  // Omitted key -> defaults to false (retains both files)
  const hOmitted = createHarness(t)
  assert.equal("autoCleanup" in hOmitted.ctx.options, false)
  await hOmitted.startServer()
  const s1 = (await hOmitted.rpc.start(hOmitted.planName)).sessionID!
  await completePlanTurn(hOmitted, s1)
  hOmitted.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s1 } })
  await hOmitted.flushEvents()
  assert.equal(existsSync(join(hOmitted.plansDir, hOmitted.planName)), true)
  assert.equal(hOmitted.store.load(hOmitted.planName)?.status, "completed")
  assert.match(hOmitted.outcomes.at(-1)?.message ?? "", /kept/i)

  // Explicit false -> retains both files
  const hFalse = createHarness(t, { autoCleanup: false })
  await hFalse.startServer()
  const s2 = (await hFalse.rpc.start(hFalse.planName)).sessionID!
  await completePlanTurn(hFalse, s2)
  hFalse.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s2 } })
  await hFalse.flushEvents()
  assert.equal(existsSync(join(hFalse.plansDir, hFalse.planName)), true)
  assert.equal(hFalse.store.load(hFalse.planName)?.status, "completed")

  // Explicit true -> removes both files
  const hTrue = createHarness(t, { autoCleanup: true })
  await hTrue.startServer()
  const s3 = (await hTrue.rpc.start(hTrue.planName)).sessionID!
  await completePlanTurn(hTrue, s3)
  hTrue.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s3 } })
  await hTrue.flushEvents()
  assert.equal(existsSync(join(hTrue.plansDir, hTrue.planName)), false)
  assert.equal(hTrue.store.load(hTrue.planName), undefined)

  // Invalid type -> rejects setup
  const hInvalid = createHarness(t, { autoCleanup: "yes" })
  await assert.rejects(() => hInvalid.startServer(), /autoCleanup must be a boolean/)
})

test("1.5 project autoCleanup storage priority, reset source, project isolation, and shared linked worktrees", async (t) => {
  const sharedStorage = new Map<string, unknown>()

  // Project A with config autoCleanup: true
  const hA = createHarness(t, { autoCleanup: true, git: true, storageMap: sharedStorage })
  await hA.startServer()

  const initA = await hA.rpc.settingsGet()
  assert.equal(initA.autoCleanup, true)
  assert.equal(initA.source, "config")
  assert.equal(initA.configAutoCleanup, true)
  assert.equal(initA.fallbackAutoCleanup, true)
  assert.equal(initA.fallbackSource, "config")

  // Override to false in TUI -> takes priority over config true
  const disabledA = await hA.rpc.settingsSet("disable")
  assert.equal(disabledA.updated, true)
  assert.equal(disabledA.settings.autoCleanup, false)
  assert.equal(disabledA.settings.source, "tui")

  // Resetting to config true without confirmEnable requires confirmation
  const resetPromptA = await hA.rpc.settingsSet("reset")
  assert.equal(resetPromptA.updated, false)
  assert.equal(resetPromptA.needsConfirmation, true)
  assert.equal(resetPromptA.settings.autoCleanup, false)
  assert.equal(resetPromptA.settings.source, "tui")

  // Linked worktree of Project A sees the same TUI setting
  const wtDir = join(hA.root, "wt-a")
  execFileSync("git", ["-C", hA.project, "worktree", "add", "-b", "wt-branch", wtDir], { stdio: "pipe" })
  const hWt = createHarness(t, { autoCleanup: true, git: true, projectDir: wtDir, storageMap: sharedStorage })
  await hWt.startServer()
  const wtState = await hWt.rpc.settingsGet()
  assert.equal(wtState.project, initA.project)
  assert.equal(wtState.autoCleanup, false)
  assert.equal(wtState.source, "tui")

  // Confirm reset from linked worktree -> restores config source for both
  const resetDone = await hWt.rpc.settingsSet("reset", true)
  assert.equal(resetDone.updated, true)
  assert.equal(resetDone.settings.autoCleanup, true)
  assert.equal(resetDone.settings.source, "config")
  assert.equal((await hA.rpc.settingsGet()).source, "config")

  // Project B with config autoCleanup: false (isolated from Project A)
  const hB = createHarness(t, { autoCleanup: false, storageMap: sharedStorage })
  await hB.startServer()
  assert.equal((await hB.rpc.settingsGet()).autoCleanup, false)
  assert.equal((await hB.rpc.settingsGet()).source, "config")

  // Enabling from false without confirmEnable asks for confirmation
  const enablePrompt = await hB.rpc.settingsSet("enable")
  assert.equal(enablePrompt.updated, false)
  assert.equal(enablePrompt.needsConfirmation, true)

  // Confirm enable -> takes priority over config false, does not affect Project A
  const enabledB = await hB.rpc.settingsSet("enable", true)
  assert.equal(enabledB.updated, true)
  assert.equal(enabledB.settings.autoCleanup, true)
  assert.equal(enabledB.settings.source, "tui")
  assert.equal((await hA.rpc.settingsGet()).source, "config")

  // Project C with omitted config -> reset returns source "default" and autoCleanup false
  const hC = createHarness(t, { storageMap: sharedStorage })
  await hC.startServer()
  assert.equal((await hC.rpc.settingsGet()).source, "default")
  await hC.rpc.settingsSet("enable", true)
  assert.equal((await hC.rpc.settingsGet()).source, "tui")
  const resetC = await hC.rpc.settingsSet("reset")
  assert.equal(resetC.updated, true)
  assert.equal(resetC.settings.autoCleanup, false)
  assert.equal(resetC.settings.source, "default")
})

test("1.6 settle resolves autoCleanup once before commit, keeps old results untouched, and falls back safely on storage error", async (t) => {
  // 1. Toggle before commit applies immediately; old completed/cleanup plans stay untouched
  const h1 = createHarness(t, { autoCleanup: false })
  writeFileSync(join(h1.plansDir, "second.md"), "# Second plan\n\nStep.\n")
  await h1.startServer()

  // Complete first plan while autoCleanup is false -> retained as completed
  const s1 = (await h1.rpc.start(h1.planName)).sessionID!
  await completePlanTurn(h1, s1)
  h1.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s1 } })
  await h1.flushEvents()
  assert.equal(h1.store.load(h1.planName)?.status, "completed")
  const firstIndexPath = h1.store.inspectRetained(h1.planName).indexPath
  const firstIndexBefore = readFileSync(firstIndexPath, "utf8")

  // Start second plan, then enable autoCleanup BEFORE settle -> second plan is auto-cleaned, first plan is untouched
  const s2 = (await h1.rpc.start("second.md")).sessionID!
  await completePlanTurn(h1, s2)
  await h1.rpc.settingsSet("enable", true)
  assert.equal(existsSync(join(h1.plansDir, h1.planName)), true)
  assert.equal(readFileSync(firstIndexPath, "utf8"), firstIndexBefore)

  h1.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s2 } })
  await h1.flushEvents()
  assert.equal(existsSync(join(h1.plansDir, "second.md")), false)
  assert.equal(h1.store.load("second.md"), undefined)
  // First completed plan still untouched
  assert.equal(existsSync(join(h1.plansDir, h1.planName)), true)
  assert.equal(readFileSync(firstIndexPath, "utf8"), firstIndexBefore)

  // 2. Toggling DURING metadata sync does not desync status and deletion
  const h2 = createHarness(t, { autoCleanup: false })
  await h2.startServer()
  const s3 = (await h2.rpc.start(h2.planName)).sessionID!
  await completePlanTurn(h2, s3)
  h2.setOnMetadataUpdate((sid) => {
    if (sid === s3) {
      // Flip storage to true mid-sync; settle already committed completed for false
      for (const key of h2.storageMap.keys()) h2.storageMap.set(key, true)
      if (!h2.storageMap.size) void h2.rpc.settingsSet("enable", true)
    }
  })
  h2.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s3 } })
  await h2.flushEvents()
  assert.equal(h2.store.load(h2.planName)?.status, "completed")
  assert.equal(existsSync(join(h2.plansDir, h2.planName)), true)

  // 3. Storage read error on top of config autoCleanup: true -> saves as completed + warns separately, does not alter storage
  const h3 = createHarness(t, { autoCleanup: true })
  await h3.startServer()
  await h3.rpc.settingsSet("disable")
  const storedSnapshot = new Map(h3.storageMap)
  const s4 = (await h3.rpc.start(h3.planName)).sessionID!
  await completePlanTurn(h3, s4)
  h3.setFailStorageGet(true)
  h3.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s4 } })
  await h3.flushEvents()

  assert.equal(existsSync(join(h3.plansDir, h3.planName)), true)
  assert.equal(h3.store.load(h3.planName)?.status, "completed")
  const lastOutcome = h3.outcomes.at(-1)!
  assert.equal(lastOutcome.success, true)
  assert.ok(lastOutcome.settingsWarning)
  assert.equal(lastOutcome.cleanupWarning, undefined)
  assert.deepEqual(h3.storageMap, storedSnapshot)
  // Build is released
  await h3.fire("tool.execute.before", { id: "after_err", sessionID: s4, tool: "write", input: { filePath: "a.txt" } })

  // 4. Corrupted non-boolean value in storage on top of autoCleanup: true -> retains as completed + warns
  const h4 = createHarness(t, { autoCleanup: true })
  await h4.startServer()
  await h4.rpc.settingsSet("disable")
  for (const key of h4.storageMap.keys()) h4.storageMap.set(key, "corrupted")
  const s5 = (await h4.rpc.start(h4.planName)).sessionID!
  await completePlanTurn(h4, s5)
  h4.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s5 } })
  await h4.flushEvents()

  assert.equal(existsSync(join(h4.plansDir, h4.planName)), true)
  assert.equal(h4.store.load(h4.planName)?.status, "completed")
  assert.ok(h4.outcomes.at(-1)?.settingsWarning)
  assert.equal(Array.from(h4.storageMap.values())[0], "corrupted")
})

test("3.1 deletePrepare/deleteConfirm reject unfinished states and unknown, cancelled, expired, or reused tokens", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  // New plan (no index) -> blocked
  const prepNew = await h.rpc.deletePrepare(h.planName)
  assert.equal(prepNew.status, "blocked")
  assert.equal(prepNew.token, undefined)

  // Early pause before TODO -> blocked
  const sEarly = (await h.rpc.start(h.planName)).sessionID!
  await h.rpc.pause(sEarly)
  assert.equal((await h.rpc.deletePrepare(h.planName)).status, "blocked")

  // Running -> blocked
  const sRun = (await h.rpc.start(h.planName)).sessionID!
  await h.runTool(sRun, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  assert.equal((await h.rpc.deletePrepare(h.planName)).status, "blocked")

  // Paused after TODO -> blocked
  await h.rpc.pause(sRun)
  assert.equal(h.store.load(h.planName)?.status, "paused")
  assert.equal((await h.rpc.deletePrepare(h.planName)).status, "blocked")

  // Awaiting input -> blocked
  const s2 = (await h.rpc.start(h.planName)).sessionID!
  await h.runTool(s2, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.runTool(s2, "plan_checkpoint", { action: "block", reason: "Need VPN", kind: "input" })
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s2 } })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName)?.status, "awaiting_input")
  assert.equal((await h.rpc.deletePrepare(h.planName)).status, "blocked")

  // Interrupted -> blocked
  const idx = h.store.load(h.planName)!
  h.store.save(h.planName, { ...idx, status: "interrupted", stopReason: "server_shutdown" })
  assert.equal((await h.rpc.deletePrepare(h.planName)).status, "blocked")

  // Awaiting decision -> blocked
  h.store.save(h.planName, { ...idx, status: "awaiting_decision", stopReason: "decision_required" })
  assert.equal((await h.rpc.deletePrepare(h.planName)).status, "blocked")

  // Complete the plan properly
  const { blockerKinds: _bk, ...cleanIdx } = idx
  h.store.save(h.planName, { ...cleanIdx, status: "paused", blockers: [], stopReason: "explicit_pause" })
  const sDone = (await h.rpc.start(h.planName)).sessionID!
  await completePlanTurn(h, sDone)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sDone } })
  await h.flushEvents()
  assert.equal(h.store.load(h.planName)?.status, "completed")

  // Unknown token -> blocked
  const bad = await h.rpc.deleteConfirm("non-existent-token")
  assert.equal(bad.status, "blocked")
  assert.equal(bad.reselectRequired, true)

  // Cancelled token -> blocked
  const prepCancel = await h.rpc.deletePrepare(h.planName)
  assert.equal(prepCancel.status, "ready")
  assert.ok(prepCancel.token)
  assert.deepEqual(await h.rpc.deleteCancel(prepCancel.token), { cancelled: true })
  const afterCancel = await h.rpc.deleteConfirm(prepCancel.token)
  assert.equal(afterCancel.status, "blocked")
  assert.equal(existsSync(join(h.plansDir, h.planName)), true)

  // Expired token -> blocked
  const prepExpire = await h.rpc.deletePrepare(h.planName)
  assert.equal(prepExpire.status, "ready")
  const realNow = Date.now
  Date.now = () => realNow() + 6 * 60 * 1000
  try {
    const expired = await h.rpc.deleteConfirm(prepExpire.token!)
    assert.equal(expired.status, "blocked")
    assert.equal(expired.reselectRequired, true)
  } finally {
    Date.now = realNow
  }
  assert.equal(existsSync(join(h.plansDir, h.planName)), true)

  // Valid confirm deletes both files; reusing token is rejected
  const prepOk = await h.rpc.deletePrepare(h.planName)
  assert.equal(prepOk.status, "ready")
  const deleted = await h.rpc.deleteConfirm(prepOk.token!)
  assert.equal(deleted.status, "deleted")
  assert.equal(existsSync(join(h.plansDir, h.planName)), false)
  assert.equal(h.store.load(h.planName), undefined)

  const reused = await h.rpc.deleteConfirm(prepOk.token!)
  assert.equal(reused.status, "blocked")
  assert.equal(reused.reselectRequired, true)
})

test("3.2 scope checks allow branch/detached change for delete/retry, reject other project/worktree/busy lock, keep strict checkout on resume", async (t) => {
  // 1. Git repo: complete on main, switch to feature branch -> delete succeeds; detached HEAD -> delete succeeds
  const h = createHarness(t, { autoCleanup: false, git: true })
  writeFileSync(join(h.plansDir, "second.md"), "# Second plan\n\nStep.\n")
  writeFileSync(join(h.plansDir, "paused.md"), "# Paused plan\n\nStep.\n")
  await h.startServer()

  const s1 = (await h.rpc.start(h.planName)).sessionID!
  await completePlanTurn(h, s1)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s1 } })
  await h.flushEvents()

  const s2 = (await h.rpc.start("second.md")).sessionID!
  await completePlanTurn(h, s2)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s2 } })
  await h.flushEvents()

  const sPaused = (await h.rpc.start("paused.md")).sessionID!
  await h.runTool(sPaused, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.rpc.pause(sPaused)

  // Switch branch
  execFileSync("git", ["-C", h.project, "checkout", "-b", "after-merge"], { stdio: "pipe" })

  // Resume of paused plan MUST still enforce strict checkout (branch mismatch rejected)
  await assert.rejects(() => h.rpc.start("paused.md"), /Different project, worktree, or branch/)

  // Delete of completed plan on another branch succeeds
  const prep1 = await h.rpc.deletePrepare(h.planName)
  assert.equal(prep1.status, "ready")
  assert.equal((await h.rpc.deleteConfirm(prep1.token!)).status, "deleted")

  // Detached HEAD -> delete of second completed plan succeeds
  execFileSync("git", ["-C", h.project, "checkout", "--detach"], { stdio: "pipe" })
  const prep2 = await h.rpc.deletePrepare("second.md")
  assert.equal(prep2.status, "ready")

  // Busy lock rejects deleteConfirm without disturbing owner
  const release = await h.store.lock("second.md")
  try {
    await assert.rejects(() => h.rpc.deleteConfirm(prep2.token!), /already running in another session/)
    assert.equal(existsSync(join(h.plansDir, "second.md")), true)
  } finally {
    await release()
  }

  // After lock released, fresh prepare & confirm on detached HEAD succeeds
  const prep2b = await h.rpc.deletePrepare("second.md")
  assert.equal(prep2b.status, "ready")
  assert.equal((await h.rpc.deleteConfirm(prep2b.token!)).status, "deleted")

  // 2. Linked worktree and other project are rejected for both deletePrepare and direct rpc.cleanup
  writeFileSync(join(h.plansDir, "cleanup-scope.md"), "# Scope test\n\nStep.\n")
  const s3 = (await h.rpc.start("cleanup-scope.md")).sessionID!
  await completePlanTurn(h, s3)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s3 } })
  await h.flushEvents()
  const idx3 = h.store.load("cleanup-scope.md")!
  h.store.save("cleanup-scope.md", { ...idx3, status: "cleanup", cleanupRetries: 0 })

  const wtDir = join(h.root, "linked-wt")
  execFileSync("git", ["-C", h.project, "worktree", "add", "-b", "wt-scope", wtDir], { stdio: "pipe" })
  const hWt = createHarness(t, { autoCleanup: false, git: true, projectDir: wtDir })
  // Point linked worktree server at the SAME plans/indexes dirs
  hWt.ctx.options.plansDirectory = h.plansDir
  hWt.ctx.options.indexesDirectory = h.indexesDir
  await hWt.startServer()

  assert.equal((await hWt.rpc.deletePrepare("cleanup-scope.md")).status, "blocked")
  await assert.rejects(() => hWt.rpc.cleanup("cleanup-scope.md"), /Different project or worktree/)

  const hOther = createHarness(t, { autoCleanup: false })
  hOther.ctx.options.plansDirectory = h.plansDir
  hOther.ctx.options.indexesDirectory = h.indexesDir
  await hOther.startServer()
  assert.equal((await hOther.rpc.deletePrepare("cleanup-scope.md")).status, "blocked")
  await assert.rejects(() => hOther.rpc.cleanup("cleanup-scope.md"), /Different project or worktree/)

  // Non-Git directory: canonical directory matches and allows deletion
  const hNoGit = createHarness(t, { autoCleanup: false, git: false })
  await hNoGit.startServer()
  const sNoGit = (await hNoGit.rpc.start(hNoGit.planName)).sessionID!
  await completePlanTurn(hNoGit, sNoGit)
  hNoGit.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sNoGit } })
  await hNoGit.flushEvents()
  const prepNoGit = await hNoGit.rpc.deletePrepare(hNoGit.planName)
  assert.equal(prepNoGit.status, "ready")
  assert.equal((await hNoGit.rpc.deleteConfirm(prepNoGit.token!)).status, "deleted")
})

test("3.3 deleteConfirm re-verifies files before write and after OpenCode wait; handles edits, disappearance, reappearance, and run substitution", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const s1 = (await h.rpc.start(h.planName)).sessionID!
  await completePlanTurn(h, s1)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s1 } })
  await h.flushEvents()
  const planPath = join(h.plansDir, h.planName)
  const originalContent = readFileSync(planPath, "utf8")

  // 1. Modify Markdown between prepare and confirm -> status "changed", 0 retries spent, fresh preview returned
  const p1 = await h.rpc.deletePrepare(h.planName)
  assert.equal(p1.status, "ready")
  assert.equal(p1.planModified, false)
  writeFileSync(planPath, "# Edited after review\n")
  const c1 = await h.rpc.deleteConfirm(p1.token!)
  assert.equal(c1.status, "changed")
  assert.equal(c1.updatedPreview?.status, "ready")
  assert.equal(c1.updatedPreview?.planModified, true)
  assert.equal(h.store.load(h.planName)?.status, "completed")
  assert.equal(h.store.load(h.planName)?.cleanupRetries, 0)

  // 2. Delete Markdown between prepare and confirm -> status "changed" (index-only preview)
  unlinkSync(planPath)
  const c2 = await h.rpc.deleteConfirm(c1.updatedPreview!.token!)
  assert.equal(c2.status, "changed")
  assert.equal(c2.updatedPreview?.planPresent, false)
  assert.equal(h.store.load(h.planName)?.status, "completed")

  // 3. Reappear Markdown when index-only was confirmed -> status "changed" (both files preview)
  writeFileSync(planPath, originalContent)
  const c3 = await h.rpc.deleteConfirm(c2.updatedPreview!.token!)
  assert.equal(c3.status, "changed")
  assert.equal(c3.updatedPreview?.planPresent, true)

  // 4. Modify index between prepare and confirm -> status "changed"
  const savedIdx = h.store.load(h.planName)!
  h.store.save(h.planName, { ...savedIdx, updatedAt: new Date(Date.now() + 1000).toISOString() })
  const c4 = await h.rpc.deleteConfirm(c3.updatedPreview!.token!)
  assert.equal(c4.status, "changed")

  // 5. Modify Markdown DURING ensureCompletedMetadataSynced (OpenCode wait) -> caught on post-wait recheck!
  // Force metadata to "managed" so ensureCompletedMetadataSynced invokes session.update
  const ses = h.sessions.get(s1)!
  ses.metadata["local.plan-manager"] = {
    version: 1,
    plan: h.planName,
    planHash: savedIdx.planHash,
    state: "managed",
    initialized: true,
  }
  const p5 = await h.rpc.deletePrepare(h.planName)
  assert.equal(p5.status, "ready")
  h.setOnMetadataUpdate((sid) => {
    if (sid === s1) writeFileSync(planPath, "# Mutated during metadata sync\n")
  })
  const c5 = await h.rpc.deleteConfirm(p5.token!)
  h.setOnMetadataUpdate(undefined)
  assert.equal(c5.status, "changed")
  assert.equal(c5.updatedPreview?.planModified, true)
  assert.equal(h.store.load(h.planName)?.status, "completed")
  assert.equal(existsSync(planPath), true)

  // 6. Substitute a different run under the same filename -> blocked with reselectRequired, foreign files untouched
  const p6 = await h.rpc.deletePrepare(h.planName)
  assert.equal(p6.status, "ready")
  const foreignIdx = { ...h.store.load(h.planName)!, lastSessionID: "ses_other_run", planHash: "f".repeat(64) }
  h.store.save(h.planName, foreignIdx)
  const c6 = await h.rpc.deleteConfirm(p6.token!)
  assert.equal(c6.status, "blocked")
  assert.equal(c6.reselectRequired, true)
  assert.equal(h.store.load(h.planName)?.lastSessionID, "ses_other_run")
  assert.equal(existsSync(planPath), true)
})

test("3.4 deleteConfirm verifies session metadata (legacy, missing, transient error, foreign binding, sync failure on completed) and preserves Build/protection", async (t) => {
  // 1. Superseded session A vs completing session B: after /plan-delete, B keeps Build, A stays protected
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  const sA = (await h.rpc.start(h.planName)).sessionID!
  await h.runTool(sA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await h.rpc.pause(sA)

  const sB = (await h.rpc.start(h.planName)).sessionID!
  await completePlanTurn(h, sB)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sB } })
  await h.flushEvents()
  const completedIdx = h.store.load(h.planName)!

  // Transient session.get error -> failed, not suspicious, files kept, no retry-limit false alarm
  h.setFailSessionGet(true)
  const pErr = await h.rpc.deletePrepare(h.planName)
  const cErr = await h.rpc.deleteConfirm(pErr.token!)
  h.setFailSessionGet(false)
  assert.equal(cErr.status, "failed")
  assert.equal(cErr.suspicious, undefined)
  assert.equal(cErr.retriesRemaining, undefined)
  assert.match(cErr.message, /kept as completed/)
  assert.equal(h.store.load(h.planName)?.status, "completed")

  // Metadata sync failure on completed plan (binding is "managed") -> reports sync error without retry-exhausted claim
  h.sessions.get(sB)!.metadata["local.plan-manager"] = {
    version: 1, plan: h.planName, planHash: completedIdx.planHash, state: "managed",
  }
  h.setFailMetadataUpdate(true)
  const pSyncFail = await h.rpc.deletePrepare(h.planName)
  const cSyncFail = await h.rpc.deleteConfirm(pSyncFail.token!)
  h.setFailMetadataUpdate(false)
  assert.equal(cSyncFail.status, "failed")
  assert.equal(cSyncFail.retriesRemaining, undefined)
  assert.match(cSyncFail.message, /kept as completed/)

  // Foreign session binding -> blocked with suspicious
  h.sessions.get(sB)!.metadata["local.plan-manager"] = {
    version: 1, plan: "other.md", planHash: "b".repeat(64), state: "managed",
  }
  const pForeign = await h.rpc.deletePrepare(h.planName)
  const cForeign = await h.rpc.deleteConfirm(pForeign.token!)
  assert.equal(cForeign.status, "blocked")
  assert.ok(cForeign.suspicious)
  assert.equal(existsSync(join(h.plansDir, h.planName)), true)

  // Legacy boolean marker -> syncs metadata (preserving foreign metadata key) and deletes cleanly
  h.sessions.get(sB)!.metadata = { "local.plan-manager": true, foreignKey: "keep-me" }
  const pLegacy = await h.rpc.deletePrepare(h.planName)
  const cLegacy = await h.rpc.deleteConfirm(pLegacy.token!)
  assert.equal(cLegacy.status, "deleted")
  assert.equal(h.sessions.get(sB)!.metadata.foreignKey, "keep-me")
  assert.equal((h.sessions.get(sB)!.metadata["local.plan-manager"] as any).state, "completed")

  // After deletion: B has Build access, A remains protected
  await h.fire("tool.execute.before", { id: "b_write", sessionID: sB, tool: "write", input: { filePath: "ok.txt" } })
  await assert.rejects(
    () => h.fire("tool.execute.before", { id: "a_write", sessionID: sA, tool: "write", input: { filePath: "no.txt" } }),
    /handed off|protected/i,
  )

  // 2. Missing session (404) -> deletion succeeds without recreating session
  const h2 = createHarness(t, { autoCleanup: false })
  await h2.startServer()
  const sGone = (await h2.rpc.start(h2.planName)).sessionID!
  await completePlanTurn(h2, sGone)
  h2.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sGone } })
  await h2.flushEvents()
  h2.sessions.delete(sGone)

  const pGone = await h2.rpc.deletePrepare(h2.planName)
  const cGone = await h2.rpc.deleteConfirm(pGone.token!)
  assert.equal(cGone.status, "deleted")
  assert.equal(h2.sessions.has(sGone), false)
})

test("regression (retain-completed-plans P1 #1 & P2 #2): case rename preserves running Demo.md and missing plans dir blocks deletePrepare", async (t) => {
  const h = createHarness(t, { autoCleanup: false })
  await h.startServer()

  // Complete demo.md
  const s1 = (await h.rpc.start("demo.md")).sessionID!
  await completePlanTurn(h, s1)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s1 } })
  await h.flushEvents()

  // Rename demo.md -> Demo.md and start a new active run on Demo.md
  renameSync(join(h.plansDir, "demo.md"), join(h.plansDir, "Demo.md"))
  const s2 = (await h.rpc.start("Demo.md")).sessionID!
  await h.runTool(s2, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  assert.equal(h.store.load("Demo.md")?.status, "running")

  // Deleting old completed demo.md must see planPresent: false and preserve Demo.md + its running index
  const prep = await h.rpc.deletePrepare("demo.md")
  assert.equal(prep.status, "ready")
  assert.equal(prep.planPresent, false)
  const conf = await h.rpc.deleteConfirm(prep.token!)
  assert.equal(conf.status, "deleted")
  assert.equal(h.store.load("demo.md"), undefined)
  assert.equal(readdirSync(h.plansDir).includes("Demo.md"), true)
  assert.equal(h.store.load("Demo.md")?.status, "running")

  // Pause Demo.md, complete a new plan, then remove plansDir -> deletePrepare must block (NOT transition to cleanup)
  await h.rpc.pause(s2)
  writeFileSync(join(h.plansDir, "nodir.md"), "# NoDir\n\nStep.\n")
  const s3 = (await h.rpc.start("nodir.md")).sessionID!
  await completePlanTurn(h, s3)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s3 } })
  await h.flushEvents()
  rmSync(h.plansDir, { recursive: true, force: true })

  const prepNoDir = await h.rpc.deletePrepare("nodir.md")
  assert.equal(prepNoDir.status, "blocked")
  assert.equal(h.store.load("nodir.md")?.status, "completed")
})

test("regression (retain-completed-plans P1 #3 & P2 #4): settingsSet binds confirmation to project and serializes concurrent reset/disable", async (t) => {
  // P1 #3: Git root changes while confirmation dialog is open
  const hA = createHarness(t, { autoCleanup: false, git: true })
  const hB = createHarness(t, { autoCleanup: false, git: true, storageMap: hA.storageMap })
  await hA.startServer()

  const before = await hA.rpc.settingsGet()
  assert.equal(before.project, realpathSync(hA.project))

  // Switch active directory to project B before settingsSet arrives
  hA.ctx.location.directory = hB.project
  await assert.rejects(
    () => hA.rpc.settingsSet("enable", true, before.project),
    /Project changed/,
  )
  // Project B must NOT have autoCleanup enabled
  const stateB = await hA.rpc.settingsGet()
  assert.equal(stateB.project, realpathSync(hB.project))
  assert.equal(stateB.autoCleanup, false)

  // P2 #4: Concurrent reset (without confirmEnable) and disable with config autoCleanup: true
  const hRace = createHarness(t, { autoCleanup: true, git: true })
  const origGet = hRace.ctx.storage.get
  hRace.ctx.storage.get = async (key: string) => {
    const val = await origGet(key)
    await new Promise((r) => setTimeout(r, 20))
    return val
  }
  await hRace.startServer()
  // Start with explicit TUI true
  await hRace.rpc.settingsSet("enable", true)

  const [resetRes, disableRes] = await Promise.all([
    hRace.rpc.settingsSet("reset"),
    hRace.rpc.settingsSet("disable"),
  ])
  assert.equal(disableRes.updated, true)
  const finalState = await hRace.rpc.settingsGet()
  // Either reset ran first then disable set false, or disable ran first then reset demanded confirmation.
  // In both cases final autoCleanup MUST be false!
  assert.equal(finalState.autoCleanup, false)
  if (!resetRes.updated) {
    assert.equal(resetRes.needsConfirmation, true)
  }
})

test("regression (retain-completed-plans P1 #4 & P1 #5): ensureCompletedMetadataSynced checks checkout and single-reads; retryCleanup re-checks scope after await", async (t) => {
  const h = createHarness(t, { autoCleanup: false, git: true })
  const hOther = createHarness(t, { autoCleanup: false, git: true })
  await h.startServer()

  const s1 = (await h.rpc.start(h.planName)).sessionID!
  await completePlanTurn(h, s1)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s1 } })
  await h.flushEvents()
  const idx = h.store.load(h.planName)!

  // P1 #4a: Contradictory checkout in session metadata blocks deletion
  h.sessions.get(s1)!.metadata["local.plan-manager"] = {
    version: 1,
    plan: h.planName,
    planHash: idx.planHash,
    state: "managed",
    checkout: { project: "/other/project", worktree: "/other/project", branch: "main" },
  }
  const prepMismatch = await h.rpc.deletePrepare(h.planName)
  const confMismatch = await h.rpc.deleteConfirm(prepMismatch.token!)
  assert.equal(confMismatch.status, "blocked")
  assert.ok(confMismatch.suspicious)
  assert.equal(existsSync(join(h.plansDir, h.planName)), true)
  assert.equal((h.sessions.get(s1)!.metadata["local.plan-manager"] as any).state, "managed")

  // P1 #4b: ensureCompletedMetadataSynced must NOT do an unvalidated second session.get that overwrites a changed binding
  h.sessions.get(s1)!.metadata["local.plan-manager"] = {
    version: 1,
    plan: h.planName,
    planHash: idx.planHash,
    state: "managed",
    checkout: { project: idx.project, worktree: idx.worktree, branch: idx.branch },
  }
  let getCount = 0
  const origSessionGet = h.ctx.session.get
  h.ctx.session.get = async (arg: { sessionID: string }) => {
    getCount++
    return origSessionGet(arg)
  }
  const prepSync = await h.rpc.deletePrepare(h.planName)
  await h.rpc.deleteConfirm(prepSync.token!)
  h.ctx.session.get = origSessionGet
  assert.equal(getCount, 1)

  // P1 #5: Regular retryCleanup re-checks project & worktree after awaiting OpenCode
  writeFileSync(join(h.plansDir, "retry-scope.md"), "# Retry scope\n\nStep.\n")
  const s2 = (await h.rpc.start("retry-scope.md")).sessionID!
  await completePlanTurn(h, s2)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s2 } })
  await h.flushEvents()
  const idx2 = h.store.load("retry-scope.md")!
  h.store.save("retry-scope.md", { ...idx2, status: "cleanup", cleanupRetries: 0 })
  h.sessions.get(s2)!.metadata["local.plan-manager"] = {
    version: 1,
    plan: "retry-scope.md",
    planHash: idx2.planHash,
    state: "managed",
    checkout: { project: idx2.project, worktree: idx2.worktree, branch: idx2.branch },
  }
  h.setOnMetadataUpdate((sid) => {
    if (sid === s2) h.ctx.location.directory = hOther.project
  })
  await assert.rejects(() => h.rpc.cleanup("retry-scope.md"), /Different project or worktree/)
  h.setOnMetadataUpdate(undefined)
  assert.equal(existsSync(join(h.plansDir, "retry-scope.md")), true)
  assert.equal(h.store.load("retry-scope.md")?.status, "cleanup")
  assert.equal(h.store.load("retry-scope.md")?.cleanupRetries, 0)
})

test("regression (retain-completed-plans round 2 P1 #1): /plan-pause cannot bypass checkout mismatch and normal completion preserves checkout", async (t) => {
  const h = createHarness(t, { autoCleanup: false, git: true })
  await h.startServer()

  const s1 = (await h.rpc.start(h.planName)).sessionID!
  await completePlanTurn(h, s1)
  h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s1 } })
  await h.flushEvents()
  const idx = h.store.load(h.planName)!

  // Normal completion must preserve checkout in session metadata
  const completedBinding = h.sessions.get(s1)!.metadata["local.plan-manager"] as any
  assert.equal(completedBinding.state, "completed")
  assert.deepEqual(completedBinding.checkout, { project: idx.project, worktree: idx.worktree, branch: idx.branch })

  // Set contradictory checkout on managed binding
  h.sessions.get(s1)!.metadata["local.plan-manager"] = {
    version: 1,
    plan: h.planName,
    planHash: idx.planHash,
    state: "managed",
    checkout: { project: "/other/project", worktree: "/other/project", branch: "main" },
  }
  const prep1 = await h.rpc.deletePrepare(h.planName)
  const conf1 = await h.rpc.deleteConfirm(prep1.token!)
  assert.equal(conf1.status, "blocked")

  // Calling /plan-pause (resolveSessionMode) must NOT overwrite marker to completed without checkout
  await assert.rejects(() => h.rpc.pause(s1), /No active plan/)
  assert.equal((h.sessions.get(s1)!.metadata["local.plan-manager"] as any).state, "managed")

  // Subsequent deleteConfirm must STILL block and keep both files
  const prep2 = await h.rpc.deletePrepare(h.planName)
  const conf2 = await h.rpc.deleteConfirm(prep2.token!)
  assert.equal(conf2.status, "blocked")
  assert.equal(existsSync(join(h.plansDir, h.planName)), true)
  assert.equal(h.store.load(h.planName)?.status, "completed")
})

test("regression (retain-completed-plans round 2 P1 #2, P1 #3, P2 #1, P2 #2, P2 #3): journal swap protection, single-snapshot retry, cross-worktree settings lock, symlink settle warning", async (t) => {
  // 1. Round 2 P1 #2 & P2 #3: swap journal right before diagnostic error write in settle and confirmDelete
  const hAuto = createHarness(t, { autoCleanup: true, git: true })
  await hAuto.startServer()
  const sAuto = (await hAuto.rpc.start(hAuto.planName)).sessionID!
  await completePlanTurn(hAuto, sAuto)
  // Cause auto-cleanup to fail (plan changed during metadata sync), then swap journal right before error save
  const origSave = Store.prototype.save
  let swappedAuto = false
  hAuto.setOnMetadataUpdate((sid) => {
    if (sid === sAuto) writeFileSync(join(hAuto.plansDir, hAuto.planName), "# Edited during sync\n")
  })
  Store.prototype.save = function (n, index, expectedHash) {
    if (!swappedAuto && expectedHash && index.cleanupError) {
      swappedAuto = true
      // Simulate another valid journal swapped in right before diagnostic write
      origSave.call(this, n, { ...index, lastSessionID: "ses_foreign_auto", cleanupError: null })
    }
    return origSave.call(this, n, index, expectedHash)
  }
  try {
    hAuto.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sAuto } })
    await hAuto.flushEvents()
  } finally {
    Store.prototype.save = origSave
    hAuto.setOnMetadataUpdate(undefined)
  }
  assert.equal(swappedAuto, true)
  assert.equal(hAuto.store.load(hAuto.planName)?.lastSessionID, "ses_foreign_auto")
  assert.match(hAuto.outcomes.at(-1)?.suspicious ?? "", /Cleanup journal changed unexpectedly/)

  // P2 #3: same swap during confirmDelete diagnostic write must preserve foreign journal AND surface suspicious warning
  const hMan = createHarness(t, { autoCleanup: false, git: true })
  await hMan.startServer()
  const sMan = (await hMan.rpc.start(hMan.planName)).sessionID!
  await completePlanTurn(hMan, sMan)
  hMan.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sMan } })
  await hMan.flushEvents()
  const prepMan = await hMan.rpc.deletePrepare(hMan.planName)
  let swappedMan = false
  let mutatedPlan = false
  Store.prototype.save = function (n, index, expectedHash) {
    if (!mutatedPlan && index.status === "cleanup" && !index.cleanupError) {
      const hash = origSave.call(this, n, index, expectedHash)
      mutatedPlan = true
      writeFileSync(join(hMan.plansDir, hMan.planName), "# Mutated right after journal commit\n")
      return hash
    }
    if (!swappedMan && expectedHash && index.cleanupError) {
      swappedMan = true
      origSave.call(this, n, { ...index, lastSessionID: "ses_foreign_man", cleanupError: null })
    }
    return origSave.call(this, n, index, expectedHash)
  }
  let confMan: DeleteConfirmResult
  try {
    confMan = await hMan.rpc.deleteConfirm(prepMan.token!)
  } finally {
    Store.prototype.save = origSave
  }
  assert.equal(swappedMan, true)
  assert.equal(confMan.status, "failed")
  assert.match(confMan.suspicious ?? "", /Cleanup journal changed unexpectedly/)
  assert.equal(hMan.store.load(hMan.planName)?.lastSessionID, "ses_foreign_man")

  // 2. Round 2 P1 #3: retryCleanup uses single snapshot from inspectCleanup (swapping pair after inspectCleanup is caught)
  const hRetry = createHarness(t, { autoCleanup: false, git: true })
  await hRetry.startServer()
  const sRetry = (await hRetry.rpc.start(hRetry.planName)).sessionID!
  await completePlanTurn(hRetry, sRetry)
  hRetry.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sRetry } })
  await hRetry.flushEvents()
  const idxRetry = hRetry.store.load(hRetry.planName)!
  hRetry.store.save(hRetry.planName, { ...idxRetry, status: "cleanup", cleanupRetries: 0 })

  const origInspect = Store.prototype.inspectCleanup
  let swappedAfterInspect = false
  Store.prototype.inspectCleanup = function (n) {
    const res = origInspect.call(this, n)
    if (!swappedAfterInspect && n === hRetry.planName) {
      swappedAfterInspect = true
      writeFileSync(join(hRetry.plansDir, hRetry.planName), "# Foreign run B\n")
      const newPlan = this.readPlan(n)
      this.save(n, { ...idxRetry, planHash: newPlan.hash, lastSessionID: "ses_run_b", status: "cleanup", cleanupRetries: 0 })
    }
    return res
  }
  let retryRes: CleanupResult
  try {
    retryRes = await hRetry.rpc.cleanup(hRetry.planName)
  } finally {
    Store.prototype.inspectCleanup = origInspect
  }
  assert.equal(swappedAfterInspect, true)
  assert.equal(retryRes.cleaned, false)
  assert.ok(retryRes.suspicious)
  assert.equal(existsSync(join(hRetry.plansDir, hRetry.planName)), true)
  assert.equal(hRetry.store.load(hRetry.planName)?.lastSessionID, "ses_run_b")

  // 3. Round 2 P2 #1: two plugin instances on linked worktrees share settings lock
  const hWt1 = createHarness(t, { autoCleanup: true, git: true })
  const wt2Dir = join(hWt1.root, "wt2")
  execFileSync("git", ["-C", hWt1.project, "worktree", "add", "-b", "wt2-branch", wt2Dir], { stdio: "pipe" })
  const hWt2 = createHarness(t, { autoCleanup: true, git: true, projectDir: wt2Dir, storageMap: hWt1.storageMap })
  const origGet1 = hWt1.ctx.storage.get
  hWt1.ctx.storage.get = async (key: string) => {
    const val = await origGet1(key)
    await new Promise((r) => setTimeout(r, 20))
    return val
  }
  await hWt1.startServer()
  await hWt2.startServer()
  await hWt1.rpc.settingsSet("enable", true)

  const [res1, res2] = await Promise.all([
    hWt1.rpc.settingsSet("reset"),
    hWt2.rpc.settingsSet("disable"),
  ])
  assert.equal(res2.updated, true)
  const finalWt = await hWt1.rpc.settingsGet()
  assert.equal(finalWt.autoCleanup, false)
  if (!res1.updated) assert.equal(res1.needsConfirmation, true)

  // 4. Round 2 P2 #2: replacing plansDir with symlink during autoCleanup reports suspicious warning (not "Implementation stopped.")
  const hSym = createHarness(t, { autoCleanup: true, git: true })
  await hSym.startServer()
  const sSym = (await hSym.rpc.start(hSym.planName)).sessionID!
  await completePlanTurn(hSym, sSym)
  const decoyDir = join(hSym.root, "decoy-plans")
  mkdirSync(decoyDir, { recursive: true })
  hSym.setOnMetadataUpdate((sid) => {
    if (sid === sSym) {
      rmSync(hSym.plansDir, { recursive: true, force: true })
      symlinkSync(decoyDir, hSym.plansDir)
    }
  })
  hSym.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sSym } })
  await hSym.flushEvents()
  hSym.setOnMetadataUpdate(undefined)
  const symOutcome = hSym.outcomes.at(-1)!
  assert.equal(symOutcome.success, true)
  assert.match(symOutcome.message, /automatic cleanup failed/i)
  assert.match(symOutcome.suspicious ?? "", /Unsafe data directory/)
})

test("regression (retain-completed-plans round 3 P1 #1 & P1 #2): settle checks run.indexHash before commit and validates session binding before syncing completed", async (t) => {
  // P1 #1: swap index with a foreign cleanup journal while settle awaits storage.get (both autoCleanup: true and false)
  for (const autoCleanup of [true, false]) {
    const h = createHarness(t, { autoCleanup, git: true })
    await h.startServer()
    const s1 = (await h.rpc.start(h.planName)).sessionID!
    await completePlanTurn(h, s1)
    const beforeIdx = h.store.load(h.planName)!
    const origGet = h.ctx.storage.get
    let swapped = false
    h.ctx.storage.get = async (key: string) => {
      if (!swapped) {
        swapped = true
        h.store.save(h.planName, {
          ...beforeIdx,
          status: "cleanup",
          activeSessionID: null,
          lastSessionID: "ses_foreign_precommit",
          cleanupRetries: 0,
        })
      }
      return origGet(key)
    }
    h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s1 } })
    await h.flushEvents()
    h.ctx.storage.get = origGet

    assert.equal(swapped, true)
    assert.equal(h.outcomes.at(-1)?.success, false)
    assert.equal(h.store.load(h.planName)?.lastSessionID, "ses_foreign_precommit")
    assert.equal(h.store.load(h.planName)?.status, "cleanup")
    assert.equal(existsSync(join(h.plansDir, h.planName)), true)
  }

  // P1 #2: altered session binding after finish (wrong worktree, wrong plan/hash, superseded) must NOT be overwritten or allow autoCleanup
  const cases: Array<{ label: string; mutate: (binding: any) => any }> = [
    {
      label: "wrong worktree",
      mutate: (b) => ({ ...b, checkout: { project: "/other/repo", worktree: "/other/repo", branch: "main" } }),
    },
    {
      label: "wrong plan and hash",
      mutate: (b) => ({ ...b, plan: "other.md", planHash: "c".repeat(64) }),
    },
    {
      label: "superseded state",
      mutate: (b) => ({ ...b, state: "superseded" }),
    },
  ]
  for (const c of cases) {
    const h = createHarness(t, { autoCleanup: true, git: true })
    await h.startServer()
    const s1 = (await h.rpc.start(h.planName)).sessionID!
    await completePlanTurn(h, s1)
    const mutated = c.mutate(h.sessions.get(s1)!.metadata["local.plan-manager"])
    h.sessions.get(s1)!.metadata["local.plan-manager"] = mutated

    h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s1 } })
    await h.flushEvents()

    // Marker must NOT be overwritten to completed, files must NOT be deleted, suspicious warning must be emitted
    assert.deepEqual(h.sessions.get(s1)!.metadata["local.plan-manager"], mutated, c.label)
    assert.equal(existsSync(join(h.plansDir, h.planName)), true, c.label)
    assert.equal(h.store.load(h.planName)?.status, "cleanup", c.label)
    assert.ok(h.outcomes.at(-1)?.suspicious, c.label)
  }
})

test("regression (retain-completed-plans round 3 P2 #1 & P2 #2): file-replaced indexesDir reports suspicious in settle; retry diagnostic swap surfaces suspicious in cleanup and deleteConfirm", async (t) => {
  // P2 #1: indexesDir replaced by a regular file during autoCleanup in settle
  const hIdx = createHarness(t, { autoCleanup: true, git: true })
  await hIdx.startServer()
  const sIdx = (await hIdx.rpc.start(hIdx.planName)).sessionID!
  await completePlanTurn(hIdx, sIdx)
  hIdx.setOnMetadataUpdate((sid) => {
    if (sid === sIdx) {
      rmSync(hIdx.indexesDir, { recursive: true, force: true })
      writeFileSync(hIdx.indexesDir, "not a dir\n")
    }
  })
  hIdx.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sIdx } })
  await hIdx.flushEvents()
  hIdx.setOnMetadataUpdate(undefined)
  const idxOutcome = hIdx.outcomes.at(-1)!
  assert.equal(idxOutcome.success, true)
  assert.match(idxOutcome.message, /automatic cleanup failed/i)
  assert.ok(idxOutcome.suspicious)

  // P2 #2: journal swapped during diagnostic write in retryCleanup surfaces suspicious in BOTH rpc.cleanup and rpc.deleteConfirm
  const origSave = Store.prototype.save
  for (const mode of ["cleanup", "deleteConfirm"] as const) {
    const h = createHarness(t, { autoCleanup: false, git: true })
    await h.startServer()
    const s1 = (await h.rpc.start(h.planName)).sessionID!
    await completePlanTurn(h, s1)
    h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: s1 } })
    await h.flushEvents()
    const idx = h.store.load(h.planName)!
    h.store.save(h.planName, { ...idx, status: "cleanup", cleanupRetries: 0 })

    const prep = mode === "deleteConfirm" ? await h.rpc.deletePrepare(h.planName) : undefined
    chmodSync(h.plansDir, 0o500)
    t.after(() => { try { chmodSync(h.plansDir, 0o700) } catch {} })

    let swapped = false
    Store.prototype.save = function (n, index, expectedHash) {
      if (!swapped && expectedHash && index.cleanupError) {
        swapped = true
        origSave.call(this, n, { ...index, lastSessionID: `ses_foreign_${mode}`, cleanupError: null })
      }
      return origSave.call(this, n, index, expectedHash)
    }
    try {
      if (mode === "cleanup") {
        const res = await h.rpc.cleanup(h.planName)
        assert.equal(res.cleaned, false)
        assert.match(res.suspicious ?? "", /Cleanup journal changed unexpectedly/)
      } else {
        const res = await h.rpc.deleteConfirm(prep!.token!)
        assert.equal(res.status, "failed")
        assert.match(res.suspicious ?? "", /Cleanup journal changed unexpectedly/)
      }
    } finally {
      Store.prototype.save = origSave
      chmodSync(h.plansDir, 0o700)
    }
    assert.equal(swapped, true)
    assert.equal(h.store.load(h.planName)?.lastSessionID, `ses_foreign_${mode}`)
  }
})

test("regression (retain-completed-plans round 4 P1 & P2): all Run writes enforce expectedHash and binding conflict does not claim Build is ready", async (t) => {
  // P1a: Swapping index right before final shell check completes must NOT overwrite foreign journal or delete files
  const hShell = createHarness(t, { autoCleanup: true, git: true })
  await hShell.startServer()
  const sShell = (await hShell.rpc.start(hShell.planName)).sessionID!
  await hShell.runTool(sShell, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await hShell.runTool(sShell, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await hShell.runTool(sShell, "shell", { command: "# plan-check\necho ok", workdir: hShell.project })
  await hShell.runTool(sShell, "todowrite", { todos: [{ content: taskLine, status: "completed" }] })

  // Start final check, swap index before shell finishes
  const idxBeforeFinal = hShell.store.load(hShell.planName)!
  const finalCallId = "call_final_swap"
  await hShell.fire("tool.execute.before", {
    id: finalCallId,
    sessionID: sShell,
    tool: "shell",
    input: { command: "# plan-check\necho final", workdir: hShell.project },
  })
  const foreignClean = {
    ...idxBeforeFinal,
    status: "cleanup" as const,
    activeSessionID: null,
    lastSessionID: "ses_foreign_shell",
    cleanupRetries: 0,
    verification: [
      ...idxBeforeFinal.verification.filter((v) => v.scope !== "final"),
      { scope: "final", command: "echo final", directory: idxBeforeFinal.worktree, exitCode: 0, at: new Date().toISOString() },
    ],
  }
  hShell.store.save(hShell.planName, foreignClean)
  await hShell.fire("tool.execute.after", {
    id: finalCallId,
    sessionID: sShell,
    tool: "shell",
    status: "completed",
    result: { output: { exitCode: 0 }, metadata: { exit: 0 } },
  })
  hShell.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sShell } })
  await hShell.flushEvents()
  assert.equal(hShell.store.load(hShell.planName)?.lastSessionID, "ses_foreign_shell")
  assert.equal(hShell.store.load(hShell.planName)?.status, "cleanup")
  assert.equal(existsSync(join(hShell.plansDir, hShell.planName)), true)

  // P1b: Appearing completed index before first todowrite initialization must NOT be overwritten as running
  const hInit = createHarness(t, { autoCleanup: false, git: true })
  await hInit.startServer()
  const sInit = (await hInit.rpc.start(hInit.planName)).sessionID!
  const planObj = hInit.store.readPlan(hInit.planName)
  const completedForeign = {
    ...foreignClean,
    planPath: planObj.path,
    planHash: planObj.hash,
    project: realpathSync(hInit.project),
    worktree: realpathSync(hInit.project),
    status: "completed" as const,
    lastSessionID: "ses_foreign_completed",
    verification: [
      { scope: "T1", command: "echo ok", directory: realpathSync(hInit.project), exitCode: 0, at: new Date().toISOString() },
      { scope: "final", command: "echo final", directory: realpathSync(hInit.project), exitCode: 0, at: new Date().toISOString() },
    ],
  }
  hInit.store.save(hInit.planName, completedForeign)
  await assert.rejects(
    () => hInit.runTool(sInit, "todowrite", { todos: [{ content: taskLine, status: "pending" }] }),
    /already exists unexpectedly/,
  )
  assert.equal(hInit.store.load(hInit.planName)?.status, "completed")
  assert.equal(hInit.store.load(hInit.planName)?.lastSessionID, "ses_foreign_completed")

  // P1c: Swapping index during session.create on /implement resume must NOT be overwritten by the new session
  const hRes = createHarness(t, { autoCleanup: false, git: true })
  await hRes.startServer()
  const sRes1 = (await hRes.rpc.start(hRes.planName)).sessionID!
  await hRes.runTool(sRes1, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await hRes.rpc.pause(sRes1)
  const pausedIdx = hRes.store.load(hRes.planName)!
  const origCreate = hRes.ctx.session.create
  let swappedOnCreate = false
  hRes.ctx.session.create = async (input: any) => {
    const ses = await origCreate(input)
    if (!swappedOnCreate) {
      swappedOnCreate = true
      hRes.store.save(hRes.planName, { ...pausedIdx, lastSessionID: "ses_foreign_resume" })
    }
    return ses
  }
  try {
    await assert.rejects(() => hRes.rpc.start(hRes.planName), /changed unexpectedly/)
  } finally {
    hRes.ctx.session.create = origCreate
  }
  assert.equal(swappedOnCreate, true)
  assert.equal(hRes.store.load(hRes.planName)?.lastSessionID, "ses_foreign_resume")

  // P2: Binding conflict must NOT claim "Build is ready" (for both autoCleanup: true and false) and must keep session protected
  for (const autoCleanup of [true, false]) {
    const hConf = createHarness(t, { autoCleanup, git: true })
    await hConf.startServer()
    const sConf = (await hConf.rpc.start(hConf.planName)).sessionID!
    await completePlanTurn(hConf, sConf)
    const curBinding = hConf.sessions.get(sConf)!.metadata["local.plan-manager"] as any
    hConf.sessions.get(sConf)!.metadata["local.plan-manager"] = { ...curBinding, state: "superseded" }

    hConf.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sConf } })
    await hConf.flushEvents()
    const out = hConf.outcomes.at(-1)!
    assert.doesNotMatch(out.message, /Build is ready/i)
    assert.match(out.message, /Build access could not be confirmed/i)
    assert.ok(out.suspicious)
    await assert.rejects(
      () => hConf.fire("tool.execute.before", { id: "blocked_write", sessionID: sConf, tool: "write", input: { filePath: "x.txt" } }),
      /handed off|protected/i,
    )
  }
})

test("regression (retain-completed-plans round 5 P2.1 & P2.2): failed resume preserves prior session ownership and settle emits outcome when disk index is awaiting_input", async (t) => {
  // P2.1a: awaiting_input (Stop) -> /implement fails hash check during session B creation -> A stays owner & managed and can continue
  const hStop = createHarness(t, { autoCleanup: false, git: true })
  await hStop.startServer()
  const sA = (await hStop.rpc.start(hStop.planName)).sessionID!
  await hStop.runTool(sA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  hStop.pushEvent({ type: "session.execution.interrupted", data: { sessionID: sA, reason: "user" } })
  await hStop.flushEvents()
  assert.equal(hStop.store.load(hStop.planName)?.status, "awaiting_input")

  const indexFile = join(hStop.indexesDir, readdirSync(hStop.indexesDir).find((f) => f.endsWith(".json"))!)
  const origCreateStop = hStop.ctx.session.create
  hStop.ctx.session.create = async (input: any) => {
    const ses = await origCreateStop(input)
    writeFileSync(indexFile, `${readFileSync(indexFile, "utf8")}\n`)
    return ses
  }
  try {
    await assert.rejects(() => hStop.rpc.start(hStop.planName), /changed unexpectedly/)
  } finally {
    hStop.ctx.session.create = origCreateStop
  }
  assert.equal(hStop.store.readOwner(hStop.planName), sA)
  assert.equal((hStop.sessions.get(sA)!.metadata["local.plan-manager"] as any).state, "managed")
  // Session A can still continue via prompt
  await hStop.fire("session.prompt", { sessionID: sA, metadata: {} })
  assert.equal(hStop.store.load(hStop.planName)?.status, "running")
  assert.equal(hStop.store.load(hStop.planName)?.activeSessionID, sA)

  // P2.1b: awaiting_decision (blocked handoff) -> /implement fails hash check -> A stays owner & managed
  const hDec = createHarness(t, { autoCleanup: false, git: true })
  await hDec.startServer()
  const sDecA = (await hDec.rpc.start(hDec.planName)).sessionID!
  await hDec.runTool(sDecA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await hDec.runTool(sDecA, "plan_checkpoint", { action: "block", reason: "Choose approach", kind: "decision" })
  hDec.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sDecA } })
  await hDec.flushEvents()
  assert.equal(hDec.store.load(hDec.planName)?.status, "awaiting_decision")

  const decIndexFile = join(hDec.indexesDir, readdirSync(hDec.indexesDir).find((f) => f.endsWith(".json"))!)
  const origCreateDec = hDec.ctx.session.create
  hDec.ctx.session.create = async (input: any) => {
    const ses = await origCreateDec(input)
    writeFileSync(decIndexFile, `${readFileSync(decIndexFile, "utf8")}\n`)
    return ses
  }
  try {
    await assert.rejects(() => hDec.rpc.start(hDec.planName), /changed unexpectedly/)
  } finally {
    hDec.ctx.session.create = origCreateDec
  }
  assert.equal(hDec.store.readOwner(hDec.planName), sDecA)
  assert.equal((hDec.sessions.get(sDecA)!.metadata["local.plan-manager"] as any).state, "managed")

  // P2.2: Restoring previous awaiting_input index of the SAME session during settle commit still emits outcome with error
  const hSettle = createHarness(t, { autoCleanup: false, git: true })
  await hSettle.startServer()
  const sS = (await hSettle.rpc.start(hSettle.planName)).sessionID!
  await hSettle.runTool(sS, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  hSettle.pushEvent({ type: "session.execution.interrupted", data: { sessionID: sS, reason: "user" } })
  await hSettle.flushEvents()
  const settleIdxFile = join(hSettle.indexesDir, readdirSync(hSettle.indexesDir).find((f) => f.endsWith(".json"))!)
  const awaitingInputRaw = readFileSync(settleIdxFile, "utf8")

  // Continue in same session and finish the plan
  await hSettle.fire("session.prompt", { sessionID: sS, metadata: {} })
  await hSettle.runTool(sS, "todowrite", { todos: [{ content: taskLine, status: "in_progress" }] })
  await hSettle.runTool(sS, "shell", { command: "# plan-check\necho ok", workdir: hSettle.project })
  await hSettle.runTool(sS, "todowrite", { todos: [{ content: taskLine, status: "completed" }] })
  await hSettle.runTool(sS, "shell", { command: "# plan-check\necho final", workdir: hSettle.project })
  await hSettle.runTool(sS, "plan_checkpoint", { action: "finish" })

  const outcomesBefore = hSettle.outcomes.length
  const origGetSettle = hSettle.ctx.storage.get
  hSettle.ctx.storage.get = async (key: string) => {
    writeFileSync(settleIdxFile, awaitingInputRaw)
    return origGetSettle(key)
  }
  hSettle.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sS } })
  await hSettle.flushEvents()
  hSettle.ctx.storage.get = origGetSettle

  assert.equal(hSettle.outcomes.length, outcomesBefore + 1)
  const failOut = hSettle.outcomes.at(-1)!
  assert.equal(failOut.success, false)
  assert.match(failOut.message, /changed unexpectedly/)
  assert.equal(hSettle.store.load(hSettle.planName)?.status, "awaiting_input")
})

test("regression (retain-completed-plans round 6 P2): writeOwner EACCES rolls back index with expectedHash for both awaiting_input and awaiting_decision", async (t) => {
  // 1. awaiting_input (Stop) -> .lock becomes read-only during session B creation -> rollback restores A and A can continue
  const hIn = createHarness(t, { autoCleanup: false, git: true })
  await hIn.startServer()
  const sA = (await hIn.rpc.start(hIn.planName)).sessionID!
  await hIn.runTool(sA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  hIn.pushEvent({ type: "session.execution.interrupted", data: { sessionID: sA, reason: "user" } })
  await hIn.flushEvents()
  assert.equal(hIn.store.load(hIn.planName)?.status, "awaiting_input")

  const lockFileIn = join(hIn.indexesDir, readdirSync(hIn.indexesDir).find((f) => f.endsWith(".lock"))!)
  const origCreateIn = hIn.ctx.session.create
  hIn.ctx.session.create = async (input: any) => {
    const ses = await origCreateIn(input)
    chmodSync(lockFileIn, 0o400)
    return ses
  }
  t.after(() => { try { chmodSync(lockFileIn, 0o600) } catch {} })
  try {
    await assert.rejects(() => hIn.rpc.start(hIn.planName), /EACCES|permission denied/i)
  } finally {
    hIn.ctx.session.create = origCreateIn
    chmodSync(lockFileIn, 0o600)
  }
  assert.equal(hIn.store.readOwner(hIn.planName), sA)
  assert.equal(hIn.store.load(hIn.planName)?.lastSessionID, sA)
  assert.equal(hIn.store.load(hIn.planName)?.status, "awaiting_input")
  assert.equal((hIn.sessions.get(sA)!.metadata["local.plan-manager"] as any).state, "managed")
  await hIn.fire("session.prompt", { sessionID: sA, metadata: {} })
  assert.equal(hIn.store.load(hIn.planName)?.status, "running")
  assert.equal(hIn.store.load(hIn.planName)?.activeSessionID, sA)

  // 2. awaiting_decision (blocked handoff) -> .lock becomes read-only during session B creation -> rollback restores A and A can continue
  const hDec = createHarness(t, { autoCleanup: false, git: true })
  await hDec.startServer()
  const sDecA = (await hDec.rpc.start(hDec.planName)).sessionID!
  await hDec.runTool(sDecA, "todowrite", { todos: [{ content: taskLine, status: "pending" }] })
  await hDec.runTool(sDecA, "plan_checkpoint", { action: "block", reason: "Pick option", kind: "decision" })
  hDec.pushEvent({ type: "session.execution.succeeded", data: { sessionID: sDecA } })
  await hDec.flushEvents()
  assert.equal(hDec.store.load(hDec.planName)?.status, "awaiting_decision")

  const lockFileDec = join(hDec.indexesDir, readdirSync(hDec.indexesDir).find((f) => f.endsWith(".lock"))!)
  const origCreateDec = hDec.ctx.session.create
  hDec.ctx.session.create = async (input: any) => {
    const ses = await origCreateDec(input)
    chmodSync(lockFileDec, 0o400)
    return ses
  }
  t.after(() => { try { chmodSync(lockFileDec, 0o600) } catch {} })
  try {
    await assert.rejects(() => hDec.rpc.start(hDec.planName), /EACCES|permission denied/i)
  } finally {
    hDec.ctx.session.create = origCreateDec
    chmodSync(lockFileDec, 0o600)
  }
  assert.equal(hDec.store.readOwner(hDec.planName), sDecA)
  assert.equal(hDec.store.load(hDec.planName)?.lastSessionID, sDecA)
  assert.equal(hDec.store.load(hDec.planName)?.status, "awaiting_decision")
  assert.equal((hDec.sessions.get(sDecA)!.metadata["local.plan-manager"] as any).state, "managed")
  await hDec.fire("session.prompt", { sessionID: sDecA, metadata: {} })
  assert.equal(hDec.store.load(hDec.planName)?.status, "running")
  assert.equal(hDec.store.load(hDec.planName)?.activeSessionID, sDecA)
})
