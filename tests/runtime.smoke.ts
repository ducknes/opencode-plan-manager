import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { OpenCode } from "@opencode/client"
import { applyEdits, modify } from "jsonc-parser"
import { Plans } from "../src/rpc.ts"
import { Store } from "../src/store.ts"

const name = "Smoke plan.md"
const task = "T1 [high] Create artifact — test the ready file"
const todo = (status: string) => ["todowrite", { todos: [{ content: task, status }] }] as const
const shell = (command: string) => ["shell", { command, timeout: 5000 }] as const
const checkpoint = ["plan_checkpoint", { action: "finish" }] as const
const check = shell("# plan-check\ntest -f ready")

test("v2.4.5 loads the installed plugin and runs gated, durable native TODOs through failed and successful verification", {
  timeout: 90_000,
}, async (t) => {
  assert.equal(execFileSync("opencode", ["--version"], { encoding: "utf8" }).trim(), "opencode v2.4.5")
  const root = mkdtempSync(join(realpathSync(tmpdir()), "plan-manager-runtime-"))
  const config = join(root, "xdg-config", "opencode")
  const project = join(root, "project")
  const store = new Store(join(root, "Saved plans – fixture"), join(root, "Saved TODOs – fixture"))
  mkdirSync(config, { recursive: true })
  mkdirSync(project)
  mkdirSync(store.plans, { recursive: true })
  const planPath = join(store.plans, name)
  writeFileSync(planPath, "Write the ready artifact.\n\nVerify that ready exists. End of full plan.\n")
  t.after(() => rmSync(root, { recursive: true, force: true }))

  let sequence: (readonly [string, object] | string)[] = []
  let observedPlan = false
  let waiting = false
  let modelError: unknown
  const provider = createServer(async (request, response) => {
    try {
      let raw = ""
      for await (const part of request) raw += part
      const body = JSON.parse(raw)
      const definitions: string[] = (body.tools ?? []).map((tool: { function: { name: string } }) => tool.function.name)
      const managed = definitions.includes("todowrite") || definitions.includes("plan_checkpoint")
      if (managed && raw.includes("End of full plan.")) observedPlan = true
      const next = managed ? sequence.shift() : "Smoke test"
      if (next === undefined) throw new Error(`Unexpected extra model request: ${definitions.join(", ")}`)
      if (next === "hold") {
        waiting = true
        return
      }
      const index = Math.random().toString(36).slice(2)
      const tool = typeof next !== "string"
      if (tool) assert.ok(definitions.includes(next[0]), `Missing ${next[0]} in: ${definitions.join(", ")}`)
      const answer = tool
        ? { tool_calls: [{ index: 0, id: `call_${index}`, type: "function", function: {
          name: next[0], arguments: JSON.stringify(next[1]),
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
  function configureCleanup(autoCleanup: boolean) {
    const options = { plansDirectory: `${store.plans}/`, indexesDirectory: store.indexes, autoCleanup }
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
    assert.equal((await client.server.info()).version, "2.4.5")
    const rpc = client.rpc(Plans)
    const listing = await until(async () => {
      try {
        return await rpc.list({}, options)
      } catch (error) {
        if ((error as { type?: string })?.type !== "rpc.unavailable") throw error
      }
    }, "Plan Manager RPC registration")
    assert.equal(JSON.stringify(listing).includes(name), true)
    return { client, rpc }
  }
  const firstConnection = await connect()

  sequence = [shell("echo forbidden > too-early"), todo("pending"), todo("completed"),
    todo("in_progress"), check, todo("completed"), "A verification failed."]
  const first = await firstConnection.rpc.start({ name, model }, options) as { sessionID: string }
  const firstID = first.sessionID
  assert.ok(firstID, JSON.stringify(first))
  const paused = await until(() => {
    const index = store.load(name)
    return index?.status === "paused" ? index : undefined
  }, "failed check and pause")
  assert.equal(observedPlan, true)
  assert.equal(existsSync(join(project, "too-early")), false)
  assert.equal(paused.tasks[0].status, "in_progress")
  assert.equal(paused.verification[0].exitCode, 1)
  assert.ok(existsSync(planPath))
  assert.deepEqual(sequence, [])

  await shutdown()
  child = launch()
  const { client, rpc } = await connect()
  sequence = [todo("in_progress"), check, shell("touch ready"), check, todo("completed"), check, checkpoint, "hold"]
  const second = await rpc.start({ name, model: { ...model, id: "fixture-alt" } }, options) as { sessionID: string }
  const secondID = second.sessionID
  assert.ok(secondID)
  assert.notEqual(secondID, firstID)
  await until(() => waiting, "checkpoint before cancellation")
  await assert.rejects(rpc.start({ name, model }, options), (error: unknown) =>
    (error as { message?: string })?.message?.includes("already running") ?? false)
  await rpc.pause({ sessionID: secondID }, options)
  assert.equal(store.load(name)?.tasks[0].status, "completed")
  assert.equal(store.load(name)?.status, "paused")
  assert.ok(existsSync(planPath))

  sequence = [todo("completed"), check, checkpoint, "Verified."]
  const third = await rpc.start({ name, model }, options) as { sessionID: string }
  assert.notEqual(third.sessionID, secondID)
  await until(() => !existsSync(planPath) && !store.load(name), "verified cleanup")
  assert.ok(existsSync(join(project, "ready")))
  assert.deepEqual(sequence, [])
  const history = await client.session.context({ sessionID: third.sessionID })
  assert.match(JSON.stringify(history), /"name":"todowrite"/)
  assert.match(JSON.stringify(history), /"status":"completed"/)

  await shutdown()
  configureCleanup(false)
  writeFileSync(planPath, "The ready artifact already exists. Verify it.\n")
  child = launch()
  const retained = await connect()
  sequence = [todo("pending"), todo("in_progress"), check, todo("completed"), check, checkpoint, "Verified and kept."]
  await retained.rpc.start({ name, model }, options)
  await until(() => store.load(name)?.status === "completed", "verified completion without deletion")
  assert.ok(existsSync(planPath))
  assert.deepEqual(await retained.rpc.start({ name, model }, options),
    { message: "This implementation is already verified and retained." })
  assert.deepEqual(sequence, [])

  await shutdown()
  assert.match(execFileSync("./uninstall.sh", [], { env, encoding: "utf8" }), /Backup:/)
  assert.match(execFileSync("./uninstall.sh", [], { env, encoding: "utf8" }), /not installed/)
  const uninstalled = readFileSync(configPath, "utf8")
  assert.match(uninstalled, /keep this comment/)
  assert.match(uninstalled, /opencode.provider.ollama/)
  assert.doesNotMatch(uninstalled, /local-plugins\/plan-manager/)
  assert.equal(readFileSync(cliPath, "utf8"), "{}\n")
  assert.ok(existsSync(planPath))
  assert.equal(store.load(name)?.status, "completed")
})
