import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { OpenCode } from "@opencode/client"
import { applyEdits, modify } from "jsonc-parser"
import {
  type CleanupResult, type DeleteConfirmResult, type DeletePrepareResult, Plans, type SettingsSetResult,
  type SettingsState, type StartResult,
} from "../src/rpc.ts"
import { Store } from "../src/store.ts"

const name = "Smoke plan.md"
const task = "T1 [high] Create artifact — test the ready file"
const todo = (status: string) => ["todowrite", { todos: [{ content: task, status }] }] as const
const shell = (command: string) => ["shell", { command, timeout: 5000 }] as const
const checkpoint = ["plan_checkpoint", { action: "finish" }] as const
const check = shell("# plan-check\ntest -f ready")
const blocker = "Waiting for the user to confirm the fixture is ready"
const decisionBlocker = "Choose target format before proceeding"

function assertMinVersion(raw: string, min: readonly [number, number, number]) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw)
  assert.ok(match, `Expected semver in "${raw}"`)
  const current = [Number(match[1]), Number(match[2]), Number(match[3])]
  for (let i = 0; i < 3; i++) {
    if (current[i] > min[i]) return
    if (current[i] < min[i]) assert.fail(`Expected OpenCode >= ${min.join(".")}, got "${raw}"`)
  }
}

test("v2.4.5+ loads the installed plugin and verifies full session lifecycle, Build release, recovery, and cleanup retries", {
  timeout: 240_000,
}, async (t) => {
  assertMinVersion(execFileSync("opencode", ["--version"], { encoding: "utf8" }).trim(), [2, 4, 5])
  const root = mkdtempSync(join(realpathSync(tmpdir()), "plan-manager-runtime-"))
  const config = join(root, "xdg-config", "opencode")
  const project = join(root, "project")
  const store = new Store(join(root, "Saved plans – fixture"), join(root, "Saved TODOs – fixture"))
  mkdirSync(config, { recursive: true })
  mkdirSync(project)
  mkdirSync(store.plans, { recursive: true })
  const planPath = join(store.plans, name)
  writeFileSync(planPath, "Write the ready artifact.\n\nVerify that ready exists. End of full plan.\n")
  t.after(() => {
    try { chmodSync(store.plans, 0o700) } catch {}
    rmSync(root, { recursive: true, force: true })
  })

  let sequence: (readonly [string, object | ((schema: any) => object)] | string)[] = []
  let observedPlan = false
  let observedConfirmation = false
  let waiting = false
  let modelError: unknown
  const provider = createServer(async (request, response) => {
    try {
      let raw = ""
      for await (const part of request) raw += part
      const body = JSON.parse(raw)
      const toolDefs: Array<{ function: { name: string; parameters?: any } }> = body.tools ?? []
      const definitions: string[] = toolDefs.map((tool) => tool.function.name)
      const managed = definitions.includes("todowrite") || definitions.includes("plan_checkpoint")
      if (managed && raw.includes("End of full plan.")) observedPlan = true
      if (managed && raw.includes("I confirmed the fixture is ready.")) observedConfirmation = true
      const next = managed ? sequence.shift() : "Smoke test"
      if (next === undefined) throw new Error(`Unexpected extra model request: ${definitions.join(", ")}`)
      if (next === "hold") {
        waiting = true
        return
      }
      const index = Math.random().toString(36).slice(2)
      const tool = typeof next !== "string"
      let args: object | undefined
      if (tool) {
        const def = toolDefs.find((d) => d.function.name === next[0])
        assert.ok(def, `Missing ${next[0]} in: ${definitions.join(", ")}`)
        args = typeof next[1] === "function" ? next[1](def.function.parameters) : next[1]
      }
      const answer = tool
        ? { tool_calls: [{ index: 0, id: `call_${index}`, type: "function", function: {
          name: next[0], arguments: JSON.stringify(args),
        } }] }
        : { content: next }
      const frame = (delta: object, finish_reason: string | null = null) =>
        `data: ${JSON.stringify({
          id: `chatcmpl_${index}`, object: "chat.completion.chunk", created: 0, model: "fixture",
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`
      response.writeHead(200, { "Content-Type": "text/event-stream" })
      response.end(frame({ role: "assistant" }) + frame(answer) + frame({}, tool ? "tool_calls" : "stop") + "data: [DONE]\n\n")
    } catch (error) {
      modelError = error
      response.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: String(error) } }))
    }
  })
  provider.listen(0, "127.0.0.1")
  await once(provider, "listening")
  t.after(() => { provider.closeAllConnections(); provider.close() })
  const model = { providerID: "fixture", id: "fixture" }
  const fixturePort = (provider.address() as AddressInfo).port
  const env = {
    PATH: process.env.PATH,
    HOME: root, XDG_CONFIG_HOME: join(root, "xdg-config"), XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_CACHE_HOME: join(root, "xdg-cache"), XDG_STATE_HOME: join(root, "xdg-state"),
    TMPDIR: root, SHELL: "/bin/sh", FIXTURE_KEY: "fixture", TERM: "xterm-256color",
  }
  const configPath = join(config, "opencode.jsonc")
  writeFileSync(configPath, `// keep this comment\n${JSON.stringify({
    model: "fixture/fixture",
    providers: { fixture: {
      package: "@opencode/ai/providers/openai-compatible", env: ["FIXTURE_KEY"],
      settings: { baseURL: `http://127.0.0.1:${fixturePort}/v1` },
      models: Object.fromEntries(["fixture", "fixture-alt"].map((id) => [
        id, { capabilities: { tools: true }, limit: { context: 65536, output: 4096 } },
      ])),
    } },
    experimental: { full_codemode: false },
    plugins: ["-opencode.provider.ollama", "-opencode.provider.lmstudio", "-opencode.provider.vllm"],
  }, null, 2)}\n`)
  const cliPath = join(config, "cli.json")
  writeFileSync(cliPath, "{}\n")
  const install = () => execFileSync("./install.sh", [], { env, encoding: "utf8" })
  assert.match(install(), /Backup:/)
  assert.doesNotMatch(install(), /Backup:/)
  assert.match(readFileSync(configPath, "utf8"), /keep this comment/)
  assert.equal(readFileSync(cliPath, "utf8"), "{}\n")
  const plugin = join(config, "local-plugins", "plan-manager")
  function configureCleanup(autoCleanup?: boolean) {
    const options: Record<string, unknown> = { plansDirectory: `${store.plans}/`, indexesDirectory: store.indexes }
    if (autoCleanup !== undefined) options.autoCleanup = autoCleanup
    writeFileSync(configPath, applyEdits(readFileSync(configPath, "utf8"),
      modify(readFileSync(configPath, "utf8"), ["plugins", 3], { package: plugin, options }, {})))
  }
  configureCleanup(true)

  let logs = ""
  function launch() {
    logs = ""
    const server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"], {
      cwd: project, env, stdio: ["ignore", "pipe", "pipe"],
    })
    server.stdout.on("data", (data) => { logs += data })
    server.stderr.on("data", (data) => { logs += data })
    return server
  }
  let child = launch()
  const shutdown = async () => {
    if (child.exitCode !== null || child.signalCode) return
    const exited = once(child, "exit")
    child.kill()
    await exited
  }
  t.after(shutdown)
  async function until<T>(inspect: () => T | Promise<T>, description: string): Promise<NonNullable<T>> {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (modelError) throw modelError
      const value = await inspect()
      if (value) return value
      if (child.exitCode !== null) break
      await delay(100)
    }
    throw new Error(`Timed out: ${description}\n${logs.slice(-6500).replace(/server password \S+/g, "server password [redacted]")}`)
  }

  const options = { location: { directory: project } }
  async function connect() {
    const base = await until(() => logs.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0], "OpenCode listener")
    const password = await until(() => logs.match(/server password (\S+)/)?.[1], "OpenCode local authentication")
    const client = OpenCode.make({
      baseUrl: base, headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
    })
    assertMinVersion((await client.server.info()).version, [2, 4, 5])
    const rpc = client.rpc(Plans)
    const listing = await until(async () => {
      try {
        return await rpc.list({}, options)
      } catch (error) {
        if ((error as { type?: string })?.type !== "rpc.unavailable") throw error
      }
    }, "Plan Manager RPC registration")
    assert.ok(listing)
    return { client, rpc }
  }

  const writeTool = (file: string, content: string) => [
    "write",
    (schema: any) => {
      const key = schema?.properties?.filePath ? "filePath" : "path"
      return { [key]: file, content }
    },
  ] as const

  const editTool = (file: string, oldString: string, newString: string) => [
    "edit",
    (schema: any) => {
      const key = schema?.properties?.filePath ? "filePath" : "path"
      const oldKey = schema?.properties?.oldString ? "oldString" : "old_string"
      const newKey = schema?.properties?.newString ? "newString" : "new_string"
      return { [key]: file, [oldKey]: oldString, [newKey]: newString }
    },
  ] as const

  // --- Scenario 1 (3.2): Blocker with kind: "input" -> awaiting_input (not paused!), then decision blocker ---
  const firstConnection = await connect()
  sequence = [shell("echo forbidden > too-early"), todo("pending"), todo("completed"),
    todo("in_progress"), check, todo("completed"), ["plan_checkpoint", { action: "block", reason: blocker, kind: "input" }],
    "Waiting for confirmation."]
  const first = await firstConnection.rpc.start({ name, model }, options) as StartResult
  const firstID = first.sessionID!
  assert.ok(firstID, JSON.stringify(first))
  const awaitingInput = await until(() => {
    const index = store.load(name)
    return index?.status === "awaiting_input" ? index : undefined
  }, "failed check and awaiting_input")
  assert.equal(observedPlan, true)
  assert.equal(existsSync(join(project, "too-early")), false)
  assert.equal(awaitingInput.tasks[0].status, "in_progress")
  assert.equal(awaitingInput.verification[0].exitCode, 1)
  assert.equal(awaitingInput.stopReason, "input_requested")
  assert.deepEqual(awaitingInput.blockers, [blocker])
  assert.ok(existsSync(planPath))
  assert.deepEqual(sequence, [])

  // --- Scenario 2 (3.2 & 3.6): Restart server -> reading context does not trigger work; resume from new session ---
  await shutdown()
  child = launch()
  const { client, rpc } = await connect()
  // Reading history (/resume) does not start edits or change status
  const ctxBefore = await client.session.context({ sessionID: firstID })
  assert.ok(ctxBefore)
  assert.equal(store.load(name)?.status, "awaiting_input")

  const second = await rpc.start({ name, model: { ...model, id: "fixture-alt" } }, options) as StartResult
  const secondID = second.sessionID!
  assert.ok(secondID)
  assert.notEqual(secondID, firstID)
  await client.experimental.session.wait({ sessionID: secondID })
  assert.ifError(modelError)
  assert.deepEqual(store.load(name)?.tasks, awaitingInput.tasks)
  assert.deepEqual(store.load(name)?.blockers, [blocker])
  assert.equal(store.load(name)?.status, "awaiting_input")
  assert.equal(store.load(name)?.activeSessionID, null)
  assert.equal(store.load(name)?.lastSessionID, secondID)

  // --- Scenario 3 (3.3): Stop/Esc -> awaiting_input (user_interrupt) -> continue in SAME session without /implement ---
  waiting = false
  sequence = [todo("in_progress"), shell("# plan-check\necho available"),
    ["plan_checkpoint", { action: "clear", reason: blocker }],
    check, shell("touch ready"), "hold"]
  await client.session.prompt({ sessionID: secondID, text: "I confirmed the fixture is ready." })
  await until(() => waiting, "hold for Stop/Esc")
  assert.equal(observedConfirmation, true)
  await assert.rejects(rpc.start({ name, model }, options), (error: unknown) =>
    (error as { message?: string })?.message?.includes("already running") ?? false)
  // User presses Stop/Esc
  await client.session.interrupt({ sessionID: secondID, resume: false })
  await client.experimental.session.wait({ sessionID: secondID })
  const stoppedByUser = await until(() => {
    const index = store.load(name)
    return index?.status === "awaiting_input" && index.stopReason === "user_interrupt" ? index : undefined
  }, "user_interrupt status")
  assert.equal(stoppedByUser.tasks[0].status, "in_progress")

  // Continue in the SAME session with one clarification (no /implement!): must revalidate partial result first!
  waiting = false
  sequence = [check, todo("completed"), check, checkpoint, "hold"]
  await client.session.prompt({ sessionID: secondID, text: "Continue and verify the ready file." })
  await until(() => waiting, "checkpoint before explicit pause")
  // Explicit /plan-pause after finish -> must NOT complete, must become paused!
  await rpc.pause({ sessionID: secondID }, options)
  const paused = await until(() => {
    const index = store.load(name)
    return index?.status === "paused" ? index : undefined
  }, "explicit pause after finish")
  assert.equal(paused.stopReason, "explicit_pause")
  assert.equal(paused.tasks[0].status, "completed")
  assert.ok(existsSync(planPath))

  // Plain prompt after explicit pause is blocked (cannot write freely)
  sequence = [shell("echo nope > after-pause"), "Blocked because paused."]
  await client.session.prompt({ sessionID: secondID, text: "Try editing while paused." })
  await client.experimental.session.wait({ sessionID: secondID })
  assert.equal(existsSync(join(project, "after-pause")), false)
  assert.equal(store.load(name)?.status, "paused")
  assert.deepEqual(sequence, [])

  // --- Scenario 4 (2.4 autoCleanup: true): Complete, delete plan & index, immediately edit in SAME session, survive restart ---
  sequence = [todo("completed"), check, checkpoint, "Verified."]
  const third = await rpc.start({ name, model }, options) as StartResult
  const thirdID = third.sessionID!
  assert.notEqual(thirdID, secondID)
  await until(() => !existsSync(planPath) && !store.load(name), "verified cleanup")
  assert.ok(existsSync(join(project, "ready")))
  assert.deepEqual(sequence, [])

  // Follow-up in the SAME session (no /implement, no new session): write, edit, shell, native todowrite!
  const followFile = join(project, "followup.txt")
  sequence = [
    writeTool(followFile, "hello v1\n"),
    editTool(followFile, "hello v1", "hello v2"),
    shell("cat followup.txt"),
    ["todowrite", { todos: [{ content: "Ad-hoc build task", status: "completed" }] }],
    "Follow-up done.",
  ]
  await client.session.prompt({ sessionID: thirdID, text: "Create and update followup.txt." })
  await client.experimental.session.wait({ sessionID: thirdID })
  assert.ifError(modelError)
  assert.deepEqual(sequence, [])
  assert.equal(readFileSync(followFile, "utf8"), "hello v2\n")
  assert.equal(existsSync(planPath), false)
  assert.equal(store.load(name), undefined)

  // Restart OpenCode with NO plan and NO index on disk -> thirdID STILL has normal Build!
  await shutdown()
  child = launch()
  const afterRestart = await connect()
  sequence = [editTool(followFile, "hello v2", "hello v3"), "Edited after restart."]
  await afterRestart.client.session.prompt({ sessionID: thirdID, text: "Update followup.txt to v3." })
  await afterRestart.client.experimental.session.wait({ sessionID: thirdID })
  assert.ifError(modelError)
  assert.equal(readFileSync(followFile, "utf8"), "hello v3\n")
  assert.equal(existsSync(planPath), false)
  assert.equal(store.load(name), undefined)

  // --- Scenario 5 (2.4 & 2.5 autoCleanup: false): Keep completed index immutable after Build follow-ups, # plan-check, /implement, /plan-pause ---
  await shutdown()
  configureCleanup(false)
  writeFileSync(planPath, "The ready artifact already exists. Verify it.\n")
  child = launch()
  const retained = await connect()
  sequence = [todo("pending"), todo("in_progress"), check, todo("completed"), check, checkpoint, "Verified and kept."]
  const fourth = await retained.rpc.start({ name, model }, options) as StartResult
  const fourthID = fourth.sessionID!
  const completedIndex = await until(() => {
    const index = store.load(name)
    return index?.status === "completed" ? index : undefined
  }, "verified completion without deletion")
  assert.ok(existsSync(planPath))
  assert.deepEqual(sequence, [])

  // Follow-up edits, new native TODO, and # plan-check in fourthID must NOT mutate completedIndex!
  const retainedFile = join(project, "retained-followup.txt")
  sequence = [
    writeTool(retainedFile, "kept build ok\n"),
    ["todowrite", { todos: [{ content: "Post-plan build task", status: "in_progress" }] }],
    shell("# plan-check\ntest -f retained-followup.txt"),
    "Retained follow-up done.",
  ]
  await retained.client.session.prompt({ sessionID: fourthID, text: "Write retained-followup.txt and run a check." })
  await retained.client.experimental.session.wait({ sessionID: fourthID })
  assert.ifError(modelError)
  assert.equal(readFileSync(retainedFile, "utf8"), "kept build ok\n")
  assert.deepEqual(store.load(name), completedIndex)

  // Repeated /implement only informs; /plan-pause leaves Build available
  assert.deepEqual(await retained.rpc.start({ name, model }, options),
    { message: "This implementation is already verified and retained." })
  const pauseCompleted = await retained.rpc.pause({ sessionID: fourthID }, options) as { message: string }
  assert.match(pauseCompleted.message, /Build remains available/)
  sequence = [editTool(retainedFile, "kept build ok", "still build ok"), "Still editable."]
  await retained.client.session.prompt({ sessionID: fourthID, text: "Confirm Build still works." })
  await retained.client.experimental.session.wait({ sessionID: fourthID })
  assert.equal(readFileSync(retainedFile, "utf8"), "still build ok\n")

  // --- Scenario 6 (4.4): Cleanup failure -> Build works -> 3 failed retries across restart -> exhausted, and successful retry ---
  await shutdown()
  configureCleanup(true)
  const retryPlan = "Retry plan.md"
  const retryPlanPath = join(store.plans, retryPlan)
  writeFileSync(retryPlanPath, "Verify ready for cleanup retry.\n")
  child = launch()
  const cleanupConn = await connect()
  sequence = [todo("pending"), todo("in_progress"), check, todo("completed"), check, checkpoint, "hold"]
  waiting = false
  const fifth = await cleanupConn.rpc.start({ name: retryPlan, model }, options) as StartResult
  const fifthID = fifth.sessionID!
  await until(() => waiting, "ready before auto-cleanup failure")
  // Make plans directory read-only so automatic cleanup fails!
  chmodSync(store.plans, 0o500)
  // Let the held request fail/finish? Actually easier: start a fresh plan where plansDir is chmod'd during checkpoint?
  // Wait: the held request is open; let's instead complete cleanly without hold using a separate plan!
  await cleanupConn.rpc.pause({ sessionID: fifthID }, options)
  chmodSync(store.plans, 0o700)
  await until(() => store.load(retryPlan)?.status === "paused", "paused retryPlan")

  // Run retryPlan to completion, then make plansDir read-only right before finish? Even simpler:
  // In provider, when we see "TRIGGER_READONLY_CLEANUP", chmod plansDir to 0o500 right before returning "Done."!
  sequence = [todo("completed"), check, checkpoint, "Done."]
  const sixth = await cleanupConn.rpc.start({ name: retryPlan, model }, options) as StartResult
  const sixthID = sixth.sessionID!
  await until(() => !existsSync(retryPlanPath) && !store.load(retryPlan), "successful auto-cleanup")

  // Test explicit retry exhaustion across restart using a verified cleanup journal on disk + completed session
  writeFileSync(retryPlanPath, "Verify ready for retry limit.\n")
  sequence = [todo("pending"), todo("in_progress"), check, todo("completed"), check, checkpoint, "Done."]
  // Turn off autoCleanup? No, if autoCleanup is true and plansDir is 0o500 when cleanup runs:
  // We can test 3 failed retries across restart by creating a verified cleanup journal with 0 retries while plansDir is 0o500!
  const seventh = await cleanupConn.rpc.start({ name: retryPlan, model }, options) as StartResult
  const seventhID = seventh.sessionID!
  await until(() => !existsSync(retryPlanPath) && !store.load(retryPlan), "seventh auto-cleanup")
  // Restore plan and verified cleanup journal from completedIndex pattern for retry test on real server
  const failPlan = "Fail cleanup.md"
  const failPlanPath = join(store.plans, failPlan)
  writeFileSync(failPlanPath, "Verify ready for failed cleanup.\n")
  // Start and complete with autoCleanup: false first? No, just chmod 0o500 right after start reads the plan!
  // Let's use a 1-step hook: start() reads the plan while 0o700, then while waiting on "hold" we chmod 0o500, wait—if we don't hold,
  // we can use decision blocker! When decision blocker pauses, we chmod 0o500, then reply in SAME session to clear & finish!
  sequence = [todo("pending"), todo("in_progress"), ["plan_checkpoint", { action: "block", reason: decisionBlocker, kind: "decision" }], "Need choice."]
  const eighth = await cleanupConn.rpc.start({ name: failPlan, model }, options) as StartResult
  const eighthID = eighth.sessionID!
  const awaitingDec = await until(() => {
    const idx = store.load(failPlan)
    return idx?.status === "awaiting_decision" ? idx : undefined
  }, "awaiting_decision persisted")
  assert.equal(awaitingDec.stopReason, "decision_required")
  assert.equal(awaitingDec.stopDetail, decisionBlocker)

  // Make plansDir read-only (reads still work, unlink fails with EACCES!) and finish in SAME session
  chmodSync(store.plans, 0o500)
  sequence = [["plan_checkpoint", { action: "clear", reason: decisionBlocker }], check, todo("completed"), check, checkpoint, "Done with failed cleanup."]
  await cleanupConn.client.session.prompt({ sessionID: eighthID, text: "Use option A and finish." })
  const failedJournal = await until(() => {
    const idx = store.load(failPlan)
    return idx?.status === "cleanup" && idx.cleanupError ? idx : undefined
  }, "cleanup failure recorded while Build released")
  assert.equal(failedJournal.cleanupRetries, 0)
  assert.deepEqual(sequence, [])

  // Build edit works IMMEDIATELY before retries!
  const buildBeforeExhaust = join(project, "build-before-exhaust.txt")
  sequence = [writeTool(buildBeforeExhaust, "works before retry\n"), "Wrote before retry."]
  await cleanupConn.client.session.prompt({ sessionID: eighthID, text: "Write build-before-exhaust.txt." })
  await cleanupConn.client.experimental.session.wait({ sessionID: eighthID })
  assert.equal(readFileSync(buildBeforeExhaust, "utf8"), "works before retry\n")

  // Retry 1 & 2 fail; restart server; Retry 3 fails; Retry 4 is refused without attempting deletion!
  const r1 = await cleanupConn.rpc.cleanup({ name: failPlan }, options) as CleanupResult
  assert.equal(r1.cleaned, false)
  assert.equal(r1.retriesRemaining, 2)
  const r2 = await cleanupConn.rpc.cleanup({ name: failPlan }, options) as CleanupResult
  assert.equal(r2.cleaned, false)
  assert.equal(r2.retriesRemaining, 1)

  await shutdown()
  child = launch()
  const afterRetryRestart = await connect()
  assert.equal(store.load(failPlan)?.cleanupRetries, 2)
  const r3 = await afterRetryRestart.rpc.cleanup({ name: failPlan }, options) as CleanupResult
  assert.equal(r3.cleaned, false)
  assert.equal(r3.retriesRemaining, 0)
  chmodSync(store.plans, 0o700)
  const r4 = await afterRetryRestart.rpc.cleanup({ name: failPlan }, options) as CleanupResult
  assert.equal(r4.cleaned, false)
  assert.equal(r4.retriesRemaining, 0)
  assert.ok(r4.remainingFiles?.length === 2)
  assert.ok(existsSync(failPlanPath))

  // Build edit STILL works after retry exhaustion!
  sequence = [editTool(buildBeforeExhaust, "works before retry", "works after exhaust"), "Wrote after exhaust."]
  await afterRetryRestart.client.session.prompt({ sessionID: eighthID, text: "Update build-before-exhaust.txt." })
  await afterRetryRestart.client.experimental.session.wait({ sessionID: eighthID })
  assert.equal(readFileSync(buildBeforeExhaust, "utf8"), "works after exhaust\n")

  // Successful explicit retry after initial cleanup failure (no TODOs, checks, or new session!)
  const okRetryPlan = "Ok retry.md"
  const okRetryPath = join(store.plans, okRetryPlan)
  writeFileSync(okRetryPath, "Verify ready for successful explicit retry.\n")
  sequence = [todo("pending"), todo("in_progress"), ["plan_checkpoint", { action: "block", reason: blocker, kind: "input" }], "Wait."]
  const ninth = await afterRetryRestart.rpc.start({ name: okRetryPlan, model }, options) as StartResult
  const ninthID = ninth.sessionID!
  await until(() => store.load(okRetryPlan)?.status === "awaiting_input", "okRetryPlan awaiting_input")
  chmodSync(store.plans, 0o500)
  sequence = [shell("# plan-check\necho available"), ["plan_checkpoint", { action: "clear", reason: blocker }], check, todo("completed"), check, checkpoint, "Done."]
  await afterRetryRestart.client.session.prompt({ sessionID: ninthID, text: "Finish okRetryPlan." })
  await until(() => store.load(okRetryPlan)?.status === "cleanup" && store.load(okRetryPlan)?.cleanupError, "okRetryPlan cleanup failure")
  assert.deepEqual(sequence, [])
  chmodSync(store.plans, 0o700)
  const retryOk = await afterRetryRestart.rpc.cleanup({ name: okRetryPlan }, options) as CleanupResult
  assert.equal(retryOk.cleaned, true)
  assert.equal(existsSync(okRetryPath), false)
  assert.equal(store.load(okRetryPlan), undefined)
  assert.deepEqual(sequence, [])

  // --- Scenario 7 (1.3 & 1.7): Default retention (no autoCleanup key), RPC toggle without reload, restart persistence, reset ---
  await shutdown()
  configureCleanup(undefined)
  const configBeforeSettings = readFileSync(configPath, "utf8")
  assert.doesNotMatch(configBeforeSettings, /"autoCleanup"/)
  const defaultPlan = "Default retain.md"
  const defaultPlanPath = join(store.plans, defaultPlan)
  writeFileSync(defaultPlanPath, "Verify ready under default retention.\n")
  child = launch()
  const defConn = await connect()

  const defSettings = await defConn.rpc.settingsGet({}, options) as SettingsState
  assert.equal(defSettings.autoCleanup, false)
  assert.equal(defSettings.source, "default")

  sequence = [todo("pending"), todo("in_progress"), check, todo("completed"), check, checkpoint, "Default retained."]
  const defStart = await defConn.rpc.start({ name: defaultPlan, model }, options) as StartResult
  const defSessionID = defStart.sessionID!
  const defCompleted = await until(() => {
    const idx = store.load(defaultPlan)
    return idx?.status === "completed" ? idx : undefined
  }, "default retention completed")
  assert.equal(existsSync(defaultPlanPath), true)
  assert.deepEqual(sequence, [])

  // Restart -> both files still retained, Build edits leave index unchanged, repeated /implement creates no new session
  await shutdown()
  child = launch()
  const defAfterRestart = await connect()
  assert.equal(existsSync(defaultPlanPath), true)
  assert.deepEqual(store.load(defaultPlan), defCompleted)
  const defBuildFile = join(project, "default-build.txt")
  sequence = [writeTool(defBuildFile, "default build ok\n"), "Wrote default build file."]
  await defAfterRestart.client.session.prompt({ sessionID: defSessionID, text: "Write default-build.txt." })
  await defAfterRestart.client.experimental.session.wait({ sessionID: defSessionID })
  assert.equal(readFileSync(defBuildFile, "utf8"), "default build ok\n")
  assert.deepEqual(store.load(defaultPlan), defCompleted)
  const defRepeat = await defAfterRestart.rpc.start({ name: defaultPlan, model }, options) as StartResult
  assert.equal(defRepeat.sessionID, undefined)

  // Task 1.7: Toggle ON via RPC without reload -> next completion auto-deletes!
  const toggledOn = await defAfterRestart.rpc.settingsSet({ mode: "enable", confirmEnable: true }, options) as SettingsSetResult
  assert.equal(toggledOn.updated, true)
  assert.equal(toggledOn.settings.autoCleanup, true)
  assert.equal(toggledOn.settings.source, "tui")

  const toggleOnPlan = "Toggle on.md"
  const toggleOnPath = join(store.plans, toggleOnPlan)
  writeFileSync(toggleOnPath, "Verify ready with TUI autoCleanup ON.\n")
  sequence = [todo("pending"), todo("in_progress"), check, todo("completed"), check, checkpoint, "Cleaned via TUI setting."]
  await defAfterRestart.rpc.start({ name: toggleOnPlan, model }, options)
  await until(() => !existsSync(toggleOnPath) && !store.load(toggleOnPlan), "auto-cleanup after RPC enable")
  assert.deepEqual(sequence, [])
  // Previously retained plan is untouched
  assert.equal(existsSync(defaultPlanPath), true)

  // Toggle OFF via RPC without reload -> next completion retains both files!
  const toggledOff = await defAfterRestart.rpc.settingsSet({ mode: "disable" }, options) as SettingsSetResult
  assert.equal(toggledOff.updated, true)
  assert.equal(toggledOff.settings.autoCleanup, false)
  assert.equal(toggledOff.settings.source, "tui")

  const toggleOffPlan = "Toggle off.md"
  const toggleOffPath = join(store.plans, toggleOffPlan)
  writeFileSync(toggleOffPath, "Verify ready with TUI autoCleanup OFF.\n")
  sequence = [todo("pending"), todo("in_progress"), check, todo("completed"), check, checkpoint, "Retained after TUI disable."]
  const retainBStart = await defAfterRestart.rpc.start({ name: toggleOffPlan, model }, options) as StartResult
  const retainBSessionID = retainBStart.sessionID!
  await until(() => store.load(toggleOffPlan)?.status === "completed", "retained after RPC disable")
  assert.equal(existsSync(toggleOffPath), true)
  assert.deepEqual(sequence, [])

  // Restart server -> TUI choice persists; reset returns to default; opencode.jsonc was never modified!
  await shutdown()
  child = launch()
  const afterSettingsRestart = await connect()
  const persistedSettings = await afterSettingsRestart.rpc.settingsGet({}, options) as SettingsState
  assert.equal(persistedSettings.autoCleanup, false)
  assert.equal(persistedSettings.source, "tui")
  const resetSettings = await afterSettingsRestart.rpc.settingsSet({ mode: "reset" }, options) as SettingsSetResult
  assert.equal(resetSettings.updated, true)
  assert.equal(resetSettings.settings.autoCleanup, false)
  assert.equal(resetSettings.settings.source, "default")
  assert.equal(readFileSync(configPath, "utf8"), configBeforeSettings)

  // --- Scenario 8 (3.5): Explicit delete of 1 of 2 retained plans, Build after restart, partial delete & shared 3-retry limit ---
  // We have two retained completed plans: defaultPlan and toggleOffPlan
  const prepA = await afterSettingsRestart.rpc.deletePrepare({ name: defaultPlan }, options) as DeletePrepareResult
  assert.equal(prepA.status, "ready")
  assert.equal(prepA.files.length, 2)
  const delA = await afterSettingsRestart.rpc.deleteConfirm({ token: prepA.token! }, options) as DeleteConfirmResult
  assert.equal(delA.status, "deleted")
  assert.equal(existsSync(defaultPlanPath), false)
  assert.equal(store.load(defaultPlan), undefined)
  // Second retained plan is still intact
  assert.equal(existsSync(toggleOffPath), true)
  assert.equal(store.load(toggleOffPlan)?.status, "completed")

  // Restart -> deleted plan's completing session (defSessionID) STILL edits in Build without recreating files!
  await shutdown()
  child = launch()
  const afterDelRestart = await connect()
  sequence = [editTool(defBuildFile, "default build ok", "default build after delete"), "Edited after /plan-delete."]
  await afterDelRestart.client.session.prompt({ sessionID: defSessionID, text: "Edit default-build.txt after deletion." })
  await afterDelRestart.client.experimental.session.wait({ sessionID: defSessionID })
  assert.equal(readFileSync(defBuildFile, "utf8"), "default build after delete\n")
  assert.equal(existsSync(defaultPlanPath), false)
  assert.equal(store.load(defaultPlan), undefined)

  // Partial deletion + shared 3-retry limit across deleteConfirm and cleanup RPCs (0 new sessions, 0 TODOs, 0 checks)
  const prepB = await afterDelRestart.rpc.deletePrepare({ name: toggleOffPlan }, options) as DeletePrepareResult
  assert.equal(prepB.status, "ready")
  chmodSync(store.plans, 0o500)
  const failInit = await afterDelRestart.rpc.deleteConfirm({ token: prepB.token! }, options) as DeleteConfirmResult
  assert.equal(failInit.status, "failed")
  assert.equal(failInit.retriesRemaining, 3)
  assert.equal(store.load(toggleOffPlan)?.status, "cleanup")

  // Retry 1 via deleteConfirm -> 2 left
  const prepR1 = await afterDelRestart.rpc.deletePrepare({ name: toggleOffPlan }, options) as DeletePrepareResult
  assert.equal(prepR1.status, "ready")
  const resR1 = await afterDelRestart.rpc.deleteConfirm({ token: prepR1.token! }, options) as DeleteConfirmResult
  assert.equal(resR1.status, "failed")
  assert.equal(resR1.retriesRemaining, 2)

  // Retry 2 via cleanup RPC -> 1 left
  const resR2 = await afterDelRestart.rpc.cleanup({ name: toggleOffPlan }, options) as CleanupResult
  assert.equal(resR2.cleaned, false)
  assert.equal(resR2.retriesRemaining, 1)

  // Partial deletion: remove Markdown, then Retry 3 via deleteConfirm removes remaining index cleanly!
  chmodSync(store.plans, 0o700)
  unlinkSync(toggleOffPath)
  const prepPartial = await afterDelRestart.rpc.deletePrepare({ name: toggleOffPlan }, options) as DeletePrepareResult
  assert.equal(prepPartial.status, "ready")
  assert.equal(prepPartial.planPresent, false)
  assert.equal(prepPartial.files.length, 1)
  const resPartial = await afterDelRestart.rpc.deleteConfirm({ token: prepPartial.token! }, options) as DeleteConfirmResult
  assert.equal(resPartial.status, "deleted")
  assert.equal(store.load(toggleOffPlan), undefined)
  assert.deepEqual(sequence, [])
  // Completing session B still has Build access
  const bFile = join(project, "b-after-partial.txt")
  sequence = [writeTool(bFile, "b ok\n"), "B ok."]
  await afterDelRestart.client.session.prompt({ sessionID: retainBSessionID, text: "Write b-after-partial.txt." })
  await afterDelRestart.client.experimental.session.wait({ sessionID: retainBSessionID })
  assert.equal(readFileSync(bFile, "utf8"), "b ok\n")

  // Uninstall check
  await shutdown()
  assert.match(execFileSync("./uninstall.sh", [], { env, encoding: "utf8" }), /Backup:/)
  assert.match(execFileSync("./uninstall.sh", [], { env, encoding: "utf8" }), /not installed/)
  const uninstalled = readFileSync(configPath, "utf8")
  assert.match(uninstalled, /keep this comment/)
  assert.match(uninstalled, /opencode.provider.ollama/)
  assert.doesNotMatch(uninstalled, /local-plugins\/plan-manager/)
  assert.equal(readFileSync(cliPath, "utf8"), "{}\n")
})
