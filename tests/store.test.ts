import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { Store, assertCheckout, checkout, hash as createHashForPath, progress } from "../src/store.ts"
import { checked, finalVerified, initialize, nativeTodos, resume, updateTodos } from "../src/workflow.ts"

const name = "deploy.md"
const initial = [
  { content: "T1 [high] Implement one — test one", status: "pending" },
  { content: "T2 [low] Implement two — test two", status: "pending" },
] as const

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "plan-manager-test-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new Store(join(root, "plan"), join(root, "todo"))
  mkdirSync(store.plans)
  writeFileSync(join(store.plans, name), "# Complete plan\n\nDo one.\nDo two.\n")
  const plan = store.readPlan(name)
  const location = checkout(root)
  const index = initialize([...initial], plan, location, "session-a")
  return { root, store, location, plan, index }
}

function complete(index: ReturnType<typeof initialize>) {
  for (let next = 0; next < index.tasks.length; next++) {
    const task = index.tasks[next]
    const todos = nativeTodos(index)
    todos[next].status = "in_progress"
    index = updateTodos(index, todos, false)
    index = checked(index, task.id, `test ${task.id}`, 0)
    todos[next].status = "completed"
    index = updateTodos(index, todos, false)
  }
  return checked(index, "final", "npm test", 0)
}

test("discovery shows saved Markdown, orders implementations first, and ignores other files and symlinks", (t) => {
  const { root, store, index } = fixture(t)
  writeFileSync(join(store.plans, "aaa.md"), "new")
  writeFileSync(join(store.plans, "notes.txt"), "ignore")
  mkdirSync(join(store.plans, "dir.md"))
  symlinkSync(join(root, "outside.md"), join(store.plans, "link.md"))
  store.save(name, index)
  writeFileSync(join(store.indexes, "unrelated.json"), "{}")
  assert.deepEqual(store.list().map((row) => [row.name, row.index?.status]), [[name, "running"], ["aaa.md", undefined]])
})

test("initialization records the full plan digest and ordered atomic TODO identity before verification", (t) => {
  const { store, index, plan } = fixture(t)
  assert.throws(() => initialize([{ ...initial[0], status: "completed" }], plan, index, "new"), /Initialize/)
  store.save(name, index)
  const restored = new Store(store.plans, store.indexes).load(name)!
  assert.equal(restored.planHash, plan.hash)
  assert.deepEqual(nativeTodos(restored), initial)
  assert.deepEqual(progress(restored), { done: 0, total: 2, percent: 0 })
  const todos = nativeTodos(restored)
  todos[1].status = "in_progress"
  assert.throws(() => updateTodos(restored, todos, false), /first unfinished/)
})

test("index replacement is atomic, preserves old file descriptors and rejects invalid updates", (t) => {
  const { store, index } = fixture(t)
  store.save(name, index)
  const file = join(store.indexes, readdirSync(store.indexes)[0])
  // A second reader already opened the original inode via this hard link.
  const copy = `${file}.original`
  linkSync(file, copy)
  store.save(name, { ...index, status: "paused", activeSessionID: null })
  assert.equal(JSON.parse(readFileSync(copy, "utf8")).status, "running")
  assert.equal(store.load(name)?.status, "paused")
  assert.throws(() => store.save(name, { ...index, version: 3 as 2 }), /schema/)
  assert.equal(store.load(name)?.status, "paused")
  assert.ok(readdirSync(store.indexes).every((entry) => !entry.endsWith(".tmp")))
})

test("reads v1 indexes without rewriting, upgrades atomically on next save, and rejects corrupt data", (t) => {
  const { store, index } = fixture(t)
  const v1Base = {
    project: index.project,
    worktree: index.worktree,
    branch: index.branch,
    version: 1,
    planPath: index.planPath,
    planHash: index.planHash,
    createdAt: index.createdAt,
    updatedAt: index.updatedAt,
    lastSessionID: "legacy-session",
    tasks: index.tasks,
    verification: index.verification,
    blockers: [],
    revalidateTaskID: null,
  }
  mkdirSync(store.indexes, { recursive: true })
  const indexFile = join(store.indexes, `plan-manager-${createHashForPath(index.planPath)}.json`)

  for (const status of ["running", "paused", "cleanup", "completed"] as const) {
    const doneIndex = status === "cleanup" || status === "completed" ? complete(index) : index
    const raw = JSON.stringify({
      ...v1Base,
      status,
      activeSessionID: status === "running" ? "legacy-session" : null,
      tasks: doneIndex.tasks,
      verification: doneIndex.verification,
    }, null, 2)
    writeFileSync(indexFile, raw)
    const loaded = store.load(name)!
    assert.equal(loaded.version, 1)
    assert.equal(loaded.status, status)
    assert.equal(loaded.stopReason, null)
    assert.equal(loaded.cleanupRetries, 0)
    // Reading v1 must not rewrite the file on disk
    assert.equal(readFileSync(indexFile, "utf8"), raw)
  }

  // Next save atomically upgrades v1 to v2 while preserving progress
  const pausedV1 = JSON.stringify({ ...v1Base, status: "paused", activeSessionID: null }, null, 2)
  writeFileSync(indexFile, pausedV1)
  const loadedPaused = store.load(name)!
  store.save(name, { ...loadedPaused, stopReason: "explicit_pause", stopDetail: "Paused" })
  const upgraded = JSON.parse(readFileSync(indexFile, "utf8"))
  assert.equal(upgraded.version, 2)
  assert.equal(upgraded.status, "paused")
  assert.equal(upgraded.stopReason, "explicit_pause")
  assert.equal(upgraded.lastSessionID, "legacy-session")

  // Corrupt v2 combinations are rejected without clobbering saved progress
  assert.throws(() => store.save(name, { ...loadedPaused, version: 2, status: "awaiting_input", stopReason: null }), /schema/)
  assert.throws(() => store.save(name, { ...loadedPaused, version: 2, status: "running", activeSessionID: null }), /schema/)
  assert.throws(() => store.save(name, { ...loadedPaused, version: 2, status: "paused", cleanupRetries: 1 }), /schema/)
  assert.equal(store.load(name)?.status, "paused")
  assert.equal(store.load(name)?.stopReason, "explicit_pause")
})

test("resume preserves completed tasks and demands fresh verification on the interrupted task", (t) => {
  const { store, index, plan, location } = fixture(t)
  const tasks = nativeTodos(index)
  tasks[0].status = "in_progress"
  let current = updateTodos(index, tasks, false)
  current = checked(current, "T1", "test one", 0)
  tasks[0].status = "completed"
  current = updateTodos(current, tasks, false)
  tasks[1].status = "in_progress"
  current = updateTodos(current, tasks, false)
  store.save(name, checked(current, "T2", "test two", 0))
  const previous = new Store(store.plans, store.indexes).load(name)!
  assert.throws(() => resume(previous, location, "changed", "session-b"), /content changed/)
  const next = resume(previous, location, plan.hash, "session-b")
  assert.equal(next.activeSessionID, "session-b")
  assert.equal(next.revalidateTaskID, "T2")
  assert.deepEqual(progress(next), { done: 1, total: 2, percent: 50 })
  assert.deepEqual(next.verification.map((check) => check.exitCode), [0, null])
  tasks[1].status = "completed"
  assert.throws(() => updateTodos(next, tasks, false), /pass its checks/)
})

test("kernel lock excludes independent processes and is released after an owner dies", async (t) => {
  const { store } = fixture(t)
  const owner = spawn(process.execPath, ["--input-type=module", "-e", `
    import { Store } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
    await new Store(process.argv[1], process.argv[2]).lock(${JSON.stringify(name)});
    console.log("locked");
  `, store.plans, store.indexes], { stdio: ["ignore", "pipe", "inherit"] })
  t.after(() => { owner.kill("SIGKILL") })
  await new Promise<void>((resolve, reject) => {
    owner.once("error", reject)
    owner.once("exit", (code) => reject(new Error(`Owner exited: ${code}`)))
    owner.stdout.once("data", () => resolve())
  })
  await assert.rejects(store.lock(name), /already running/)
  owner.kill("SIGKILL")
  await new Promise<void>((resolve) => owner.once("exit", () => resolve()))
  // The lockf subprocess closes its stdin on owner death, then drops the kernel lock.
  let release: (() => Promise<void>) | undefined
  for (let attempt = 0; attempt < 20 && !release; attempt++) {
    try {
      release = await store.lock(name)
    } catch (error) {
      if (!String(error).includes("already running")) throw error
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  assert.ok(release)
  await release()
})

test("Git validation distinguishes branches, linked worktrees, and unrelated projects", (t) => {
  const { root } = fixture(t)
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" })
  git("init", "-b", "main")
  assert.equal(checkout(root).branch, "main") // Unborn branch still has a symbolic name.
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "commit", "--allow-empty", "-m", "fixture")
  const original = checkout(root)
  const worktree = join(root, "linked")
  git("worktree", "add", "-b", "feature", worktree)
  assert.equal(checkout(worktree).project, original.project)
  assert.throws(() => assertCheckout(original, checkout(worktree)), /Different project, worktree, or branch/)
  git("switch", "-c", "other")
  assert.throws(() => assertCheckout(original, checkout(root)), /main.*other/)
  const other = join(root, "unrelated")
  mkdirSync(other)
  execFileSync("git", ["-C", other, "init", "-b", "main"], { stdio: "pipe" })
  assert.throws(() => assertCheckout(original, checkout(other)), /Different project/)
})

test("only a verified journal can cause cleanup, and no other plan or index is removed", (t) => {
  const { store, index } = fixture(t)
  store.save(name, index)
  assert.throws(() => store.cleanup(name), /No verified cleanup/)
  const failed = checked(complete(index), "final", "npm test", 1)
  assert.equal(finalVerified(failed), false)
  assert.throws(() => store.save(name, { ...failed, status: "cleanup", activeSessionID: null }), /verification state/)
  assert.ok(existsSync(join(store.plans, name)))
  assert.ok(store.load(name))
  const verified = complete(index)
  assert.equal(finalVerified(verified), true)
  writeFileSync(join(store.plans, "keep.md"), "# Keep")
  store.save(name, { ...verified, status: "cleanup", activeSessionID: null })
  store.cleanup(name)
  assert.equal(existsSync(join(store.plans, name)), false)
  assert.equal(store.load(name), undefined)
  assert.ok(existsSync(join(store.plans, "keep.md")))
})

test("cleanup recovers after plan deletion and stops if the original was replaced", (t) => {
  const { store, index } = fixture(t)
  store.save(name, { ...complete(index), status: "cleanup", activeSessionID: null })
  const path = join(store.plans, name)
  const replacement = join(store.plans, "replacement.md")
  writeFileSync(replacement, "# A different plan")
  renameSync(replacement, path)
  assert.throws(() => store.cleanup(name), /Plan changed/)
  assert.ok(store.load(name))
  unlinkSync(path) // Simulate a crash after unlink, before removing the journal.
  assert.equal(store.list()[0].index?.status, "cleanup")
  store.cleanup(name)
  assert.equal(store.load(name), undefined)
})

test("traversal and symlinks cannot read or delete an outside plan or index", (t) => {
  const { root, store, index } = fixture(t)
  const outside = join(root, "outside.md")
  writeFileSync(outside, "outside")
  assert.throws(() => store.cleanup("../outside.md"), /Markdown filename/)
  assert.throws(() => store.cleanup("..\\outside.md"), /Markdown filename/)
  assert.throws(() => store.load(outside), /Markdown filename/)
  store.save(name, { ...complete(index), status: "cleanup", activeSessionID: null })
  const original = join(store.plans, name)
  unlinkSync(original)
  symlinkSync(outside, original)
  assert.throws(() => store.readPlan(name), /ELOOP/)
  assert.throws(() => store.cleanup(name), /ELOOP/)
  assert.equal(readFileSync(outside, "utf8"), "outside")
  assert.ok(store.load(name))
})

test("cleanup rejects a replaced storage directory and a symlinked index", (t) => {
  const { root, store, index } = fixture(t)
  store.save(name, { ...complete(index), status: "cleanup", activeSessionID: null })
  const original = join(root, "original")
  renameSync(store.plans, original)
  symlinkSync(original, store.plans, "dir")
  assert.throws(() => store.cleanup(name), /Unsafe data directory/)
  assert.ok(existsSync(join(original, name)))
  assert.ok(store.load(name))
  unlinkSync(store.plans)
  renameSync(original, store.plans)

  const indexPath = join(store.indexes, readdirSync(store.indexes)[0])
  const outside = join(root, "outside.json")
  renameSync(indexPath, outside)
  symlinkSync(outside, indexPath)
  assert.throws(() => store.cleanup(name), /ELOOP/)
  assert.ok(existsSync(join(store.plans, name)))
  assert.ok(existsSync(outside))
})

test("retryCleanup persists retry count up to 3, handles partial deletion, and refuses tampered or unsafe targets", (t) => {
  const { root, store, index } = fixture(t)
  const verified = complete(index)
  store.save(name, { ...verified, status: "cleanup", activeSessionID: null })

  // Partial deletion: Markdown already removed, retryCleanup succeeds and consumes 1 retry cleanly
  unlinkSync(join(store.plans, name))
  const beforePartial = store.inspectCleanup(name)
  assert.equal(beforePartial.planExists, false)
  assert.equal(beforePartial.indexExists, true)
  assert.equal(beforePartial.retriesRemaining, 3)
  store.retryCleanup(name)
  assert.equal(store.load(name), undefined)

  // Exhausting 3 retries: simulate failure via read-only plans directory (or replaced plan)
  writeFileSync(join(store.plans, name), "# Complete plan\n\nDo one.\nDo two.\n")
  const refreshedPlan = store.readPlan(name)
  const done2 = complete(initialize([...initial], refreshedPlan, checkout(root), "session-r"))
  store.save(name, { ...done2, status: "cleanup", activeSessionID: null })

  // Tampered plan does NOT increment retry counter
  const origContent = readFileSync(join(store.plans, name), "utf8")
  writeFileSync(join(store.plans, name), "# Tampered\n")
  assert.throws(() => store.retryCleanup(name), /Plan changed/)
  assert.equal(store.load(name)?.cleanupRetries, 0)
  assert.ok(store.inspectCleanup(name).suspicious)

  // Restore original and verify counter persists and stops at 3
  writeFileSync(join(store.plans, name), origContent)
  store.save(name, { ...done2, status: "cleanup", activeSessionID: null, cleanupRetries: 3 })
  assert.throws(() => store.retryCleanup(name), /retry limit/)
  assert.equal(store.inspectCleanup(name).retriesRemaining, 0)
})

test("cleanup refuses to delete files when the journal was substituted with another run's cleanup journal", (t) => {
  const { root, store, index } = fixture(t)
  const verified1 = complete(index)
  const hash1 = store.save(name, { ...verified1, status: "cleanup", activeSessionID: null })

  // Substitute both the Markdown and the index with another run's valid cleanup journal
  writeFileSync(join(store.plans, name), "# Another run's plan\n\nDifferent content.\n")
  const plan2 = store.readPlan(name)
  const verified2 = complete(initialize([...initial], plan2, checkout(root), "session-other"))
  store.save(name, { ...verified2, status: "cleanup", activeSessionID: null })

  assert.throws(
    () => store.cleanup(name, { indexHash: hash1, planHash: verified1.planHash, sessionID: verified1.lastSessionID }),
    /Cleanup journal changed unexpectedly/,
  )
  // Both files belonging to the other run must remain untouched
  assert.ok(existsSync(join(store.plans, name)))
  assert.equal(store.load(name)?.lastSessionID, "session-other")
})

test("regression (round 2 P1 #5): writeOwner, readOwner, and lock refuse hard-linked lock files without truncating target", async (t) => {
  const { root, store } = fixture(t)
  const victim = join(root, "victim.txt")
  writeFileSync(victim, "precious-content\n")

  // Acquire and release once to discover the exact .lock path, then replace it with a hard link to victim
  const release = await store.lock(name)
  await release()
  const lockFile = readdirSync(store.indexes).find((entry) => entry.endsWith(".lock"))!
  const lockPath = join(store.indexes, lockFile)
  unlinkSync(lockPath)
  linkSync(victim, lockPath)

  assert.throws(() => store.writeOwner(name, "ses_attacker"), /Unsafe lock/)
  assert.throws(() => store.readOwner(name), /Unsafe lock/)
  await assert.rejects(() => store.lock(name), /Unsafe lock/)
  // Victim file MUST NOT have been truncated or modified
  assert.equal(readFileSync(victim, "utf8"), "precious-content\n")
})
