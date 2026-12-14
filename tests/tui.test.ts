import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import { test } from "node:test"

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@opencode/plugin/tui") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const Plugin = { define: (def) => def }",
      }
    }
    return nextResolve(specifier, context)
  },
})

import { details, orderForImplement, statusLabel, summary } from "../src/plan-view.ts"
import type { DeleteConfirmResult, DeletePrepareResult, PlanRow, SettingsSetResult, SettingsState } from "../src/rpc.ts"
import type { Index } from "../src/store.ts"

const { setupPlanManagerTui } = await import("../src/tui.ts")

function sampleIndex(overrides: Partial<Index> = {}): Index {
  return {
    version: 2,
    planPath: "/tmp/plans/alpha.md",
    planHash: "a".repeat(64),
    project: "/tmp/project",
    worktree: "/tmp/project",
    branch: "main",
    status: "completed",
    activeSessionID: null,
    lastSessionID: "ses_1",
    revalidateTaskID: null,
    stopReason: null,
    stopDetail: null,
    cleanupRetries: 0,
    cleanupError: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:05:00.000Z",
    tasks: [
      { id: "T1", description: "Step one — ok", priority: "high", status: "completed" },
      { id: "T2", description: "Step two — ok", priority: "medium", status: "completed" },
    ],
    blockers: [],
    verification: [
      { scope: "T1", command: "npm test", directory: "/tmp/project", exitCode: 0, at: "2026-01-01T00:02:00.000Z" },
      { scope: "final", command: "npm run check", directory: "/tmp/project", exitCode: 0, at: "2026-01-01T00:04:00.000Z" },
    ],
    ...overrides,
  }
}

type SelectCall = {
  title: string
  placeholder?: string
  options: Array<{ title: string; value: any; description?: string }>
  search?: (query: string, items: Array<{ title: string; value: any; description?: string }>) => Array<{ title: string; value: any; description?: string }>
}

type ConfirmCall = {
  title: string
  message: string
  label?: { confirm?: string; cancel?: string }
}

function createTuiHarness(rpcImpl: Record<string, (...args: any[]) => any>) {
  const selectCalls: SelectCall[] = []
  const alertCalls: Array<{ title: string; message: string }> = []
  const confirmCalls: ConfirmCall[] = []
  const toasts: Array<{ title: string; message: string; variant: string }> = []
  const navigated: any[] = []
  const eventHandlers = new Map<string, Array<(event: any) => void>>()
  const commands = new Map<string, { id: string; title: string; palette: boolean; slash?: { name: string }; run: () => Promise<void> }>()
  let selectQueue: Array<any> = []
  let confirmQueue: Array<boolean | undefined> = []

  const ctx: any = {
    location: { directory: "/tmp/project" },
    data: { location: { default: () => ({ directory: "/tmp/project" }) } },
    client: {
      rpc: () => ({
        ...rpcImpl,
        events: {
          on: (name: string, fn: (event: any) => void) => {
            (eventHandlers.get(name) ?? (eventHandlers.set(name, []), eventHandlers.get(name)!)).push(fn)
            return () => {}
          },
        },
      }),
    },
    ui: {
      toast: { show: (t: any) => { toasts.push(t) } },
      model: { current: () => undefined },
      router: {
        current: () => ({ type: "home" }),
        navigate: (r: any) => { navigated.push(r) },
      },
      dialog: {
        select: async (opts: SelectCall) => {
          selectCalls.push(opts)
          return selectQueue.shift()
        },
        alert: async (opts: { title: string; message: string }) => {
          alertCalls.push(opts)
        },
        confirm: async (opts: { title: string; message: string }) => {
          confirmCalls.push(opts)
          return confirmQueue.shift()
        },
      },
    },
    keymap: {
      layer: (fn: () => { commands: any[] }) => {
        for (const cmd of fn().commands) {
          commands.set(cmd.slash?.name ?? cmd.id, cmd)
        }
      },
    },
  }

  setupPlanManagerTui(ctx)
  return {
    commands, selectCalls, alertCalls, confirmCalls, toasts, navigated,
    emitEvent: (name: string, event: any) => {
      for (const fn of eventHandlers.get(name) ?? []) fn(event)
    },
    pushSelect: (...vals: any[]) => { selectQueue.push(...vals) },
    pushConfirm: (...vals: Array<boolean | undefined>) => { confirmQueue.push(...vals) },
  }
}

test("1.2 plan-view and TUI distinguish retained completed vs cleanup states and place completed last only in /implement", async () => {
  const completedIdx = sampleIndex({ planPath: "/tmp/plans/feat-completed.md", status: "completed", lastSessionID: "ses_done" })
  const cleanupPendingIdx = sampleIndex({
    planPath: "/tmp/plans/feat-cleanup.md",
    status: "cleanup",
    cleanupRetries: 1,
    cleanupError: "EACCES",
  })
  const cleanupExhaustedIdx = sampleIndex({
    planPath: "/tmp/plans/feat-exhausted.md",
    status: "cleanup",
    cleanupRetries: 3,
    cleanupError: "still locked",
  })
  const pausedIdx = sampleIndex({
    planPath: "/tmp/plans/feat-paused.md",
    status: "paused",
    stopReason: "explicit_pause",
    tasks: [
      { id: "T1", description: "Step one — ok", priority: "high", status: "completed" },
      { id: "T2", description: "Step two — ok", priority: "medium", status: "pending" },
    ],
  })

  // Labels & summaries
  assert.equal(statusLabel(completedIdx), "completed (retained)")
  assert.equal(statusLabel(cleanupPendingIdx), "cleanup pending (2/3 retries left)")
  assert.equal(statusLabel(cleanupExhaustedIdx), "cleanup exhausted")

  assert.equal(summary({ name: "feat-completed.md", index: completedIdx }), "completed (retained) · 2/2 · 100%")
  assert.equal(summary({ name: "feat-cleanup.md", index: cleanupPendingIdx }), "cleanup pending (2/3 retries left) · 2/2 · 100%")
  assert.equal(summary({ name: "feat-exhausted.md", index: cleanupExhaustedIdx }), "cleanup exhausted · 2/2 · 100%")

  // Details include tasks, verification checks, session ID, and retry counts
  const completedDetails = details(completedIdx)
  assert.ok(completedDetails.some((l) => l.includes("Status: completed (retained)")))
  assert.ok(completedDetails.some((l) => l.includes("Session: ses_done")))
  assert.ok(completedDetails.some((l) => l.includes("T1 [high] completed")))
  assert.ok(completedDetails.some((l) => l.includes("final passed: npm run check")))

  const cleanupDetails = details(cleanupPendingIdx)
  assert.ok(cleanupDetails.some((l) => l.includes("Cleanup retries: 1/3 (2 left)")))
  assert.ok(cleanupDetails.some((l) => l.includes("Cleanup error: EACCES")))

  // Mixed list order: completed comes first in server list
  const rows: PlanRow[] = [
    { name: "feat-completed.md", index: completedIdx },
    { name: "feat-paused.md", index: pausedIdx },
    { name: "feat-cleanup.md", index: cleanupPendingIdx },
    { name: "feat-exhausted.md", index: cleanupExhaustedIdx },
    { name: "feat-new.md" },
  ]

  assert.deepEqual(
    orderForImplement(rows).map((r) => r.name),
    ["feat-paused.md", "feat-cleanup.md", "feat-exhausted.md", "feat-new.md", "feat-completed.md"],
  )

  const tui = createTuiHarness({
    list: async () => ({ plans: rows }),
  })

  // /implement puts completed last and preserves that order when filtering via search
  tui.pushSelect(undefined)
  await tui.commands.get("implement")!.run()
  const implSelect = tui.selectCalls.at(-1)!
  assert.deepEqual(
    implSelect.options.map((o) => o.value),
    ["feat-paused.md", "feat-cleanup.md", "feat-exhausted.md", "feat-new.md", "feat-completed.md"],
  )
  const searched = implSelect.search!("feat-", implSelect.options)
  assert.deepEqual(
    searched.map((o) => o.value),
    ["feat-paused.md", "feat-cleanup.md", "feat-exhausted.md", "feat-new.md", "feat-completed.md"],
  )
  const completedSearch = implSelect.search!("completed", implSelect.options)
  assert.deepEqual(completedSearch.map((o) => o.value), ["feat-completed.md"])

  // /plans and /plan-status keep server order (completed is NOT pushed to the end)
  tui.pushSelect(undefined)
  await tui.commands.get("plans")!.run()
  assert.deepEqual(
    tui.selectCalls.at(-1)!.options.map((o) => o.value),
    ["feat-completed.md", "feat-paused.md", "feat-cleanup.md", "feat-exhausted.md", "feat-new.md"],
  )

  tui.pushSelect(undefined)
  await tui.commands.get("plan-status")!.run()
  assert.deepEqual(
    tui.selectCalls.at(-1)!.options.map((o) => o.value),
    ["feat-completed.md", "feat-paused.md", "feat-cleanup.md", "feat-exhausted.md"],
  )
})

test("4.1 /plan-delete filters to completed/cleanup, handles empty list, cancel, search, and exhausted retries", async () => {
  const completedIdx = sampleIndex({ planPath: "/tmp/plans/done.md", status: "completed" })
  const cleanupIdx = sampleIndex({ planPath: "/tmp/plans/clean.md", status: "cleanup", cleanupRetries: 3 })
  const pausedIdx = sampleIndex({ planPath: "/tmp/plans/paused.md", status: "paused", stopReason: "explicit_pause" })

  // Empty eligible list
  const tuiEmpty = createTuiHarness({
    list: async () => ({ plans: [{ name: "new.md" }, { name: "paused.md", index: pausedIdx }] }),
  })
  const cmd = tuiEmpty.commands.get("plan-delete")!
  assert.equal(cmd.palette, true)
  assert.equal(cmd.slash?.name, "plan-delete")
  await cmd.run()
  assert.equal(tuiEmpty.selectCalls.length, 0)
  assert.match(tuiEmpty.alertCalls.at(-1)!.message, /No completed plans/)

  // Mixed list -> only completed and cleanup are selectable; cancel selection does not call deletePrepare
  let preparedCount = 0
  const tui = createTuiHarness({
    list: async () => ({
      plans: [
        { name: "done.md", index: completedIdx },
        { name: "clean.md", index: cleanupIdx },
        { name: "paused.md", index: pausedIdx },
        { name: "new.md" },
      ],
    }),
    deletePrepare: async (input: { name: string }): Promise<DeletePrepareResult> => {
      preparedCount++
      return {
        status: "blocked",
        name: input.name,
        mode: "cleanup",
        files: ["/tmp/plans/clean.md", "/tmp/todo/clean.json"],
        retriesUsed: 3,
        retriesRemaining: 0,
        message: "Cleanup retry limit (3) reached. Verify and remove the remaining files manually.",
      }
    },
  })

  // Cancel selection
  tui.pushSelect(undefined)
  await tui.commands.get("plan-delete")!.run()
  assert.deepEqual(tui.selectCalls.at(-1)!.options.map((o) => o.value), ["done.md", "clean.md"])
  assert.deepEqual(tui.selectCalls.at(-1)!.search!("clean", tui.selectCalls.at(-1)!.options).map((o) => o.value), ["clean.md"])
  assert.equal(preparedCount, 0)

  // Selecting exhausted cleanup shows blocked alert without confirm dialog
  tui.pushSelect("clean.md")
  await tui.commands.get("plan-delete")!.run()
  assert.equal(preparedCount, 1)
  assert.equal(tui.confirmCalls.length, 0)
  assert.match(tui.alertCalls.at(-1)!.message, /retry limit/i)
  assert.match(tui.alertCalls.at(-1)!.message, /\/tmp\/todo\/clean\.json/)
})

test("4.2 & 4.3 /plan-delete warnings (both, modified, index-only, already_removed, blocked), re-confirmation on change, cancel/Esc, and outcomes", async () => {
  const completedIdx = sampleIndex({ planPath: "/tmp/plans/done.md", status: "completed" })
  const cancelledTokens: string[] = []
  const confirmedTokens: string[] = []
  let prepareImpl: () => DeletePrepareResult
  let confirmImpl: (token: string) => DeleteConfirmResult

  const tui = createTuiHarness({
    list: async () => ({ plans: [{ name: "done.md", index: completedIdx }] }),
    deletePrepare: async () => prepareImpl(),
    deleteConfirm: async ({ token }: { token: string }) => {
      confirmedTokens.push(token)
      return confirmImpl(token)
    },
    deleteCancel: async ({ token }: { token: string }) => {
      cancelledTokens.push(token)
      return { cancelled: true }
    },
  })

  // 1. Standard two-file preview + cancel (false) -> cancels token, no deleteConfirm
  prepareImpl = () => ({
    status: "ready",
    name: "done.md",
    token: "tok_1",
    mode: "completed",
    files: ["/tmp/plans/done.md", "/tmp/todo/done.json"],
    planPresent: true,
    planModified: false,
    message: "ok",
  })
  confirmImpl = () => ({ status: "deleted", message: "Deleted" })
  tui.pushSelect("done.md")
  tui.pushConfirm(false)
  await tui.commands.get("plan-delete")!.run()
  const c1 = tui.confirmCalls.at(-1)!
  assert.match(c1.message, /done\.md/)
  assert.match(c1.message, /\/tmp\/plans\/done\.md/)
  assert.match(c1.message, /\/tmp\/todo\/done\.json/)
  assert.match(c1.message, /OpenCode session.*preserved/i)
  assert.deepEqual(c1.label, { confirm: "Confirm delete", cancel: "Close" })
  assert.deepEqual(cancelledTokens, ["tok_1"])
  assert.equal(confirmedTokens.length, 0)

  // 2. Esc (undefined) on modified Markdown -> cancels token, shows edit-loss warning
  prepareImpl = () => ({
    status: "ready",
    name: "done.md",
    token: "tok_2",
    mode: "completed",
    files: ["/tmp/plans/done.md", "/tmp/todo/done.json"],
    planPresent: true,
    planModified: true,
    message: "modified",
  })
  tui.pushSelect("done.md")
  tui.pushConfirm(undefined)
  await tui.commands.get("plan-delete")!.run()
  assert.match(tui.confirmCalls.at(-1)!.message, /modified after completion/i)
  assert.match(tui.confirmCalls.at(-1)!.message, /subsequent edits/i)
  assert.deepEqual(cancelledTokens, ["tok_1", "tok_2"])
  assert.equal(confirmedTokens.length, 0)

  // 3. Index-only preview -> lists only index, then server reports "changed" -> re-prompts with updated preview -> succeeds!
  prepareImpl = () => ({
    status: "ready",
    name: "done.md",
    token: "tok_3",
    mode: "completed",
    files: ["/tmp/todo/done.json"],
    planPresent: false,
    planModified: false,
    message: "index only",
  })
  confirmImpl = (token) => {
    if (token === "tok_3") {
      return {
        status: "changed",
        name: "done.md",
        message: "Files changed",
        updatedPreview: {
          status: "ready",
          name: "done.md",
          token: "tok_3_v2",
          mode: "completed",
          files: ["/tmp/plans/done.md", "/tmp/todo/done.json"],
          planPresent: true,
          planModified: true,
          message: "reappeared",
        },
      }
    }
    return { status: "deleted", name: "done.md", message: "Deleted the plan and TODO index." }
  }
  tui.pushSelect("done.md")
  tui.pushConfirm(true, true)
  await tui.commands.get("plan-delete")!.run()
  assert.match(tui.confirmCalls.at(-2)!.message, /already absent/i)
  assert.doesNotMatch(tui.confirmCalls.at(-2)!.message, /\/tmp\/plans\/done\.md/)
  assert.match(tui.confirmCalls.at(-1)!.message, /modified after completion/i)
  assert.deepEqual(confirmedTokens, ["tok_3", "tok_3_v2"])
  assert.equal(tui.toasts.at(-1)!.variant, "success")

  // 4. Already removed -> single alert, no confirm
  const confirmsBefore = tui.confirmCalls.length
  prepareImpl = () => ({
    status: "already_removed",
    name: "done.md",
    files: [],
    message: "Both the plan and TODO index have already been removed.",
  })
  tui.pushSelect("done.md")
  await tui.commands.get("plan-delete")!.run()
  assert.equal(tui.confirmCalls.length, confirmsBefore)
  assert.match(tui.alertCalls.at(-1)!.message, /already been removed/i)

  // 5. Foreign run on confirm -> blocked alert, no success toast
  const toastsBefore = tui.toasts.length
  prepareImpl = () => ({
    status: "ready",
    name: "done.md",
    token: "tok_5",
    mode: "completed",
    files: ["/tmp/plans/done.md", "/tmp/todo/done.json"],
    planPresent: true,
    planModified: false,
    message: "ok",
  })
  confirmImpl = () => ({
    status: "blocked",
    name: "done.md",
    reselectRequired: true,
    message: "This plan now belongs to a different implementation run. Select it again in /plan-delete.",
  })
  tui.pushSelect("done.md")
  tui.pushConfirm(true)
  await tui.commands.get("plan-delete")!.run()
  assert.equal(tui.toasts.length, toastsBefore)
  assert.match(tui.alertCalls.at(-1)!.message, /different implementation run/i)

  // 6. Failed deletion -> alert shows error + remaining files + retries
  confirmImpl = () => ({
    status: "failed",
    name: "done.md",
    message: "EACCES",
    retriesRemaining: 2,
    remainingFiles: ["/tmp/plans/done.md", "/tmp/todo/done.json"],
  })
  tui.pushSelect("done.md")
  tui.pushConfirm(true)
  await tui.commands.get("plan-delete")!.run()
  assert.match(tui.alertCalls.at(-1)!.message, /EACCES/)
  assert.match(tui.alertCalls.at(-1)!.message, /Retries remaining: 2/)
  assert.match(tui.alertCalls.at(-1)!.message, /\/tmp\/plans\/done\.md/)
})

test("4.6 & 4.7 /plan-settings shows project/value/source, confirms enable and reset-to-true, handles Esc, race, and errors", async () => {
  let state: SettingsState = {
    project: "/tmp/my-project",
    autoCleanup: false,
    source: "default",
    fallbackAutoCleanup: false,
    fallbackSource: "default",
  }
  const setCalls: Array<{ mode: string; confirmEnable?: boolean; expectedProject?: string }> = []
  let setHandler: (input: { mode: string; confirmEnable?: boolean; expectedProject?: string }) => Promise<SettingsSetResult>
  let failGet = false

  const tui = createTuiHarness({
    settingsGet: async () => {
      if (failGet) throw new Error("storage offline")
      return state
    },
    settingsSet: async (input: { mode: string; confirmEnable?: boolean; expectedProject?: string }) => {
      setCalls.push(input)
      return await setHandler(input)
    },
  })

  // Registered with both slash command and palette
  const cmd = tui.commands.get("plan-settings")!
  assert.equal(cmd.palette, true)
  assert.equal(cmd.slash?.name, "plan-settings")

  // 1. Open dialog without active plan, view project/value/source, close without writing
  setHandler = async () => ({ updated: true, settings: state })
  tui.pushSelect("close")
  await cmd.run()
  const sel = tui.selectCalls.at(-1)!
  assert.match(sel.title, /\/tmp\/my-project/)
  assert.match(sel.placeholder ?? "", /retain ON/i)
  assert.match(sel.placeholder ?? "", /default \(false\)/i)
  assert.ok(sel.options.some((o) => o.value === "reset" && o.title === "Use configuration"))
  assert.equal(setCalls.length, 0)

  // 2. Enable from false -> shows warning mentioning project & both files; Esc cancels without calling settingsSet
  tui.pushSelect("enable")
  tui.pushConfirm(undefined)
  await cmd.run()
  assert.match(tui.confirmCalls.at(-1)!.message, /\/tmp\/my-project/)
  assert.match(tui.confirmCalls.at(-1)!.message, /Markdown plan and the TODO index/i)
  assert.equal(setCalls.length, 0)

  // 3. Confirm enable -> calls settingsSet({ mode: "enable", confirmEnable: true, expectedProject }) and shows success toast
  setHandler = async () => {
    state = { ...state, autoCleanup: true, source: "tui" }
    return { updated: true, settings: state }
  }
  tui.pushSelect("enable")
  tui.pushConfirm(true)
  await cmd.run()
  assert.deepEqual(setCalls.at(-1), { mode: "enable", confirmEnable: true, expectedProject: "/tmp/my-project" })
  assert.equal(tui.toasts.at(-1)!.variant, "success")

  // 4. Reset from false to config true -> requires confirmation; cancel leaves TUI false intact
  state = {
    project: "/tmp/my-project",
    autoCleanup: false,
    source: "tui",
    configAutoCleanup: true,
    fallbackAutoCleanup: true,
    fallbackSource: "config",
  }
  const callsBeforeResetCancel = setCalls.length
  tui.pushSelect("reset")
  tui.pushConfirm(false)
  await cmd.run()
  assert.equal(setCalls.length, callsBeforeResetCancel)

  // 5. Race condition: dialog opened when autoCleanup was true, another client flipped it to false before reset ->
  // server returns needsConfirmation: true -> TUI prompts confirmation before sending confirmEnable: true!
  state = {
    project: "/tmp/my-project",
    autoCleanup: true,
    source: "tui",
    configAutoCleanup: true,
    fallbackAutoCleanup: true,
    fallbackSource: "config",
  }
  setHandler = async (input) => {
    if (!input.confirmEnable) {
      return {
        updated: false,
        needsConfirmation: true,
        settings: { ...state, autoCleanup: false, source: "tui" },
      }
    }
    state = { ...state, autoCleanup: true, source: "config" }
    return { updated: true, settings: state }
  }
  tui.pushSelect("reset")
  tui.pushConfirm(true)
  await cmd.run()
  assert.deepEqual(setCalls.slice(-2), [
    { mode: "reset", expectedProject: "/tmp/my-project" },
    { mode: "reset", confirmEnable: true, expectedProject: "/tmp/my-project" },
  ])
  assert.equal(tui.toasts.at(-1)!.variant, "success")

  // 6. Write error -> NO success toast, re-reads confirmed server state
  const toastsBeforeErr = tui.toasts.length
  setHandler = async () => { throw new Error("disk full") }
  tui.pushSelect("disable")
  await cmd.run()
  assert.equal(tui.toasts.length, toastsBeforeErr)
  assert.match(tui.alertCalls.at(-1)!.message, /disk full/)
  assert.match(tui.alertCalls.at(-1)!.message, /Confirmed server state/)

  // 7. Write error + re-read error -> honestly reports value unknown
  failGet = true
  state = { ...state, autoCleanup: true }
  // First open fails -> reports unknown
  await cmd.run()
  assert.match(tui.alertCalls.at(-1)!.message, /unknown/i)
})

test("regression (retain-completed-plans P2 #3): retained completed metadata sync warning does not show false Retry limit reached", async () => {
  const tui = createTuiHarness({})
  tui.emitEvent("outcome", {
    location: { directory: "/tmp/project" },
    data: {
      name: "demo.md",
      message: "Implementation verified. The plan and TODO index were kept. Build is ready.",
      success: true,
      cleanupWarning: "Session metadata update failed (timeout); index kept for recovery.",
    },
  })
  // Allow microtask queue for void handlePendingCleanup
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(tui.confirmCalls.length, 0)
  assert.equal(tui.alertCalls.length, 1)
  const alert = tui.alertCalls[0]!
  assert.match(alert.message, /Session metadata update failed/)
  assert.doesNotMatch(alert.message, /Retry limit reached/i)
  assert.doesNotMatch(alert.message, /remove them manually/i)
})

test("regression (retain-completed-plans round 4 P2): binding conflict alert in TUI does not claim Build is ready", async () => {
  const tui = createTuiHarness({})
  tui.emitEvent("outcome", {
    location: { directory: "/tmp/project" },
    data: {
      name: "demo.md",
      message: "Implementation verified and files were kept, but session binding conflicted; Build access could not be confirmed.",
      success: true,
      cleanupWarning: "Session metadata update failed (Session binding is in state \"superseded\" instead of \"managed\"; completion metadata sync stopped); index kept for recovery.",
      suspicious: "Session binding is in state \"superseded\" instead of \"managed\"; completion metadata sync stopped",
    },
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(tui.confirmCalls.length, 0)
  assert.equal(tui.alertCalls.length, 1)
  const alert = tui.alertCalls[0]!
  assert.doesNotMatch(alert.message, /Build is ready/i)
  assert.match(alert.message, /Build access could not be confirmed/i)
  assert.match(alert.message, /Safety warning:/)
})
