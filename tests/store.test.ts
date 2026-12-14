import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { Store, assertCheckout, assertScope, checkout, hash as createHashForPath, progress } from "../src/store.ts"
import { beginCleanup, checked, finalVerified, initialize, nativeTodos, resume, updateTodos } from "../src/workflow.ts"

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

test("2.2 inspectRetained reads v1/v2 without rewriting, distinguishes missing vs error, and rejects unsafe targets", (t) => {
  const { root, store, index } = fixture(t)
  const completed = { ...complete(index), status: "completed" as const, activeSessionID: null }
  store.save(name, completed)
  const indexFile = join(store.indexes, readdirSync(store.indexes).find((f) => f.endsWith(".json"))!)

  // Convert to v1 on disk and ensure inspectRetained reads without rewriting
  const v1 = { ...completed, version: 1 } as Record<string, unknown>
  delete v1.stopReason
  delete v1.stopDetail
  delete v1.cleanupRetries
  delete v1.cleanupError
  const v1Raw = `${JSON.stringify(v1, null, 2)}\n`
  writeFileSync(indexFile, v1Raw)
  const v1Probe = store.inspectRetained(name)
  assert.equal(v1Probe.index.state, "valid")
  assert.equal(v1Probe.index.index.version, 1)
  assert.equal(v1Probe.plan.state, "present")
  assert.equal(readFileSync(indexFile, "utf8"), v1Raw)

  // Missing Markdown is distinguished from access error
  const planPath = join(store.plans, name)
  const originalContent = readFileSync(planPath, "utf8")
  unlinkSync(planPath)
  assert.equal(store.inspectRetained(name).plan.state, "missing")

  writeFileSync(planPath, originalContent)
  chmodSync(planPath, 0o000)
  t.after(() => { try { chmodSync(planPath, 0o600) } catch {} })
  const unreadable = store.inspectRetained(name)
  assert.equal(unreadable.plan.state, "error")
  chmodSync(planPath, 0o600)

  // Symlinked plan is rejected as error
  const outside = join(root, "outside.md")
  writeFileSync(outside, "outside")
  unlinkSync(planPath)
  symlinkSync(outside, planPath)
  const symlinked = store.inspectRetained(name)
  assert.equal(symlinked.plan.state, "error")
  assert.match(symlinked.plan.message, /symlink/i)
  unlinkSync(planPath)
  writeFileSync(planPath, originalContent)

  // Corrupted index is reported as error
  writeFileSync(indexFile, "{broken json")
  const corrupt = store.inspectRetained(name)
  assert.equal(corrupt.index.state, "error")

  // Foreign index (planPath belongs to another file) is reported as error
  store.save(name, completed)
  const parsed = JSON.parse(readFileSync(indexFile, "utf8"))
  parsed.planPath = join(store.plans, "other.md")
  writeFileSync(indexFile, JSON.stringify(parsed))
  const foreign = store.inspectRetained(name)
  assert.equal(foreign.index.state, "error")

  // Unsafe directory (symlinked plans dir) is reported as error
  store.save(name, completed)
  const movedPlans = join(root, "moved-plans")
  renameSync(store.plans, movedPlans)
  symlinkSync(movedPlans, store.plans, "dir")
  const unsafeDir = store.inspectRetained(name)
  assert.equal(unsafeDir.plan.state, "error")
  assert.match(unsafeDir.plan.message, /Unsafe data directory/i)
  unlinkSync(store.plans)
  renameSync(movedPlans, store.plans)
})

test("2.3 atomic journal save, deletion order, sibling/.lock preservation, and failure recovery", async (t) => {
  const { root, store, index } = fixture(t)
  // Add sibling plan and index
  writeFileSync(join(store.plans, "sibling.md"), "# Sibling\n\nKeep me.\n")
  const siblingPlan = store.readPlan("sibling.md")
  store.save("sibling.md", initialize([...initial], siblingPlan, checkout(root), "session-sibling"))

  // Save completed plan and acquire lock (creating .lock)
  const completed = { ...complete(index), status: "completed" as const, activeSessionID: null }
  store.save(name, completed)
  const release = await store.lock(name)
  try {
    // 1. Journal write failure (read-only indexes dir) leaves both files intact
    chmodSync(store.indexes, 0o500)
    t.after(() => { try { chmodSync(store.indexes, 0o700) } catch {} })
    assert.throws(() => store.save(name, beginCleanup(completed)))
    chmodSync(store.indexes, 0o700)
    assert.equal(existsSync(join(store.plans, name)), true)
    assert.equal(store.load(name)?.status, "completed")

    // 2. Write journal atomically, then fail before Markdown deletion (read-only plans dir)
    const journalHash = store.save(name, beginCleanup(completed))
    chmodSync(store.plans, 0o500)
    t.after(() => { try { chmodSync(store.plans, 0o700) } catch {} })
    assert.throws(() => store.cleanup(name, {
      indexHash: journalHash,
      planHash: completed.planHash,
      sessionID: completed.lastSessionID,
    }))
    chmodSync(store.plans, 0o700)
    // Both files remain, journal is cleanup with 0 retries used
    assert.equal(existsSync(join(store.plans, name)), true)
    assert.equal(store.load(name)?.status, "cleanup")
    assert.equal(store.load(name)?.cleanupRetries, 0)

    // 3. Partial deletion (Markdown gone, index kept) -> retryCleanup deletes remaining index only
    unlinkSync(join(store.plans, name))
    const loaded = store.loadWithHash(name)!
    store.retryCleanup(name, {
      indexHash: loaded.hash,
      planHash: loaded.index.planHash,
      sessionID: loaded.index.lastSessionID,
    }, { expectPlan: false })
    assert.equal(store.load(name), undefined)
    assert.equal(existsSync(join(store.plans, name)), false)
  } finally {
    await release()
  }

  // Sibling plan, sibling index, and .lock file remain intact
  assert.equal(existsSync(join(store.plans, "sibling.md")), true)
  assert.ok(store.load("sibling.md"))
  assert.ok(readdirSync(store.indexes).some((entry) => entry.endsWith(".lock")))
})

test("2.4 modified Markdown requires per-attempt confirmedPlanHash, keeps original planHash, and blocks strict cleanup", (t) => {
  const { store, index } = fixture(t)
  const completed = { ...complete(index), status: "completed" as const, activeSessionID: null }
  const originalPlanHash = completed.planHash
  const journal = beginCleanup(completed)
  const journalHash = store.save(name, journal)

  // Version B: edited after completion
  const planPath = join(store.plans, name)
  writeFileSync(planPath, "# Edited version B\n")
  const hashB = createHashForPath(readFileSync(planPath))
  assert.notEqual(hashB, originalPlanHash)

  // Strict autoCleanup and regular retryCleanup without confirmedPlanHash stop without spending retries
  assert.throws(() => store.cleanup(name, { indexHash: journalHash }), /Plan changed/)
  assert.throws(() => store.retryCleanup(name, { indexHash: journalHash }), /Plan changed/)
  assert.equal(store.load(name)?.cleanupRetries, 0)
  assert.equal(store.load(name)?.planHash, originalPlanHash)

  // Version C: confirmation for B must NOT delete version C
  writeFileSync(planPath, "# Edited version C\n")
  assert.throws(
    () => store.retryCleanup(name, { indexHash: journalHash }, { confirmedPlanHash: hashB, expectPlan: true }),
    /Plan changed after confirmation/,
  )
  assert.equal(store.load(name)?.cleanupRetries, 0)
  assert.equal(existsSync(planPath), true)

  // Confirming current version C succeeds for that attempt
  const hashC = createHashForPath(readFileSync(planPath))
  store.retryCleanup(name, { indexHash: journalHash }, { confirmedPlanHash: hashC, expectPlan: true })
  assert.equal(existsSync(planPath), false)
  assert.equal(store.load(name), undefined)
})

test("2.5 unified 3-retry limit across v1 and v2 journals, crash-safe counter, and foreign journal protection", (t) => {
  const { root, store, index } = fixture(t)
  const verified = complete(index)
  store.save(name, { ...verified, status: "cleanup", activeSessionID: null })
  const indexFile = join(store.indexes, readdirSync(store.indexes).find((f) => f.endsWith(".json"))!)

  // Legacy v1 cleanup journal (no cleanupRetries field) starts with 3 retries available
  const v1 = { ...verified, version: 1, status: "cleanup", activeSessionID: null } as Record<string, unknown>
  delete v1.cleanupRetries
  delete v1.cleanupError
  writeFileSync(indexFile, JSON.stringify(v1))
  assert.equal(store.inspectCleanup(name).retriesRemaining, 3)

  // Simulate 3 failed retries (e.g. plans dir read-only): counter increments before unlink and survives failure
  chmodSync(store.plans, 0o500)
  t.after(() => { try { chmodSync(store.plans, 0o700) } catch {} })
  for (let attempt = 1; attempt <= 3; attempt++) {
    const cur = store.loadWithHash(name)!
    assert.throws(() => store.retryCleanup(name, { indexHash: cur.hash }))
    assert.equal(store.load(name)?.cleanupRetries, attempt)
    assert.equal(store.load(name)?.version, 2)
  }
  chmodSync(store.plans, 0o700)

  // 4th retry is rejected
  assert.throws(() => store.retryCleanup(name), /retry limit/)
  assert.equal(store.load(name)?.cleanupRetries, 3)

  // Foreign journal swapped in is NOT overwritten even on error
  const foreignPlan = "# Foreign plan\n"
  writeFileSync(join(store.plans, name), foreignPlan)
  const p2 = store.readPlan(name)
  const foreignIdx = { ...complete(initialize([...initial], p2, checkout(root), "session-foreign")), status: "cleanup" as const, activeSessionID: null }
  store.save(name, foreignIdx)
  const foreignRaw = readFileSync(indexFile, "utf8")

  assert.throws(
    () => store.retryCleanup(name, { indexHash: "0".repeat(64), planHash: verified.planHash, sessionID: verified.lastSessionID }),
    /Cleanup journal changed unexpectedly/,
  )
  assert.equal(readFileSync(indexFile, "utf8"), foreignRaw)

  // assertScope checks canonical project & worktree but allows branch changes
  assertScope(
    { project: "/tmp/repo", worktree: "/tmp/repo", branch: "old-branch" },
    { project: "/tmp/repo", worktree: "/tmp/repo", branch: "main" },
  )
  assertScope(
    { project: "/tmp/repo", worktree: "/tmp/repo", branch: "old-branch" },
    { project: "/tmp/repo", worktree: "/tmp/repo", branch: null },
  )
  assert.throws(
    () => assertScope(
      { project: "/tmp/repo", worktree: "/tmp/repo", branch: "main" },
      { project: "/tmp/repo", worktree: "/tmp/repo-wt", branch: "main" },
    ),
    /Different project or worktree/,
  )
})

test("regression (retain-completed-plans P1 #1): case-insensitive rename demo.md -> Demo.md does not delete Demo.md", (t) => {
  const { store, index } = fixture(t)
  const completed = { ...complete(index), status: "completed" as const, activeSessionID: null }
  store.save(name, completed)

  // Rename deploy.md -> Deploy.md (same content, same hash)
  const upper = "Deploy.md"
  renameSync(join(store.plans, name), join(store.plans, upper))

  // inspectRetained and inspectCleanup must treat deploy.md as missing, NOT present via Deploy.md
  const probe = store.inspectRetained(name)
  assert.equal(probe.plan.state, "missing")

  const journalHash = store.save(name, beginCleanup(completed))
  const insp = store.inspectCleanup(name)
  assert.equal(insp.planExists, false)
  assert.equal(insp.indexExists, true)

  // Cleanup with expectPlan: true must reject and preserve Deploy.md
  assert.throws(
    () => store.cleanup(name, { indexHash: journalHash }, { expectPlan: true }),
    /Plan file disappeared/,
  )
  assert.equal(readdirSync(store.plans).includes(upper), true)

  // Cleanup with expectPlan: false deletes ONLY deploy.md's journal and leaves Deploy.md intact
  store.cleanup(name, { indexHash: journalHash }, { expectPlan: false })
  assert.equal(store.load(name), undefined)
  assert.equal(readdirSync(store.plans).includes(upper), true)
})

test("regression (retain-completed-plans P1 #2): confirming modified version B rejects reverting to original version A", (t) => {
  const { store, index } = fixture(t)
  const completed = { ...complete(index), status: "completed" as const, activeSessionID: null }
  const planPath = join(store.plans, name)
  const versionA = readFileSync(planPath)
  const journalHash = store.save(name, beginCleanup(completed))

  // Edit to version B and compute confirmed hash
  writeFileSync(planPath, "# Version B\n")
  const hashB = createHashForPath(readFileSync(planPath))

  // Revert back to original version A before deletion
  writeFileSync(planPath, versionA)

  assert.throws(
    () => store.cleanup(name, { indexHash: journalHash }, { confirmedPlanHash: hashB, expectPlan: true }),
    /Plan changed after confirmation/,
  )
  assert.throws(
    () => store.retryCleanup(name, { indexHash: journalHash }, { confirmedPlanHash: hashB, expectPlan: true }),
    /Plan changed after confirmation/,
  )
  assert.equal(existsSync(planPath), true)
  assert.equal(store.load(name)?.cleanupRetries, 0)
})

test("regression (retain-completed-plans P2 #1): regular retryCleanup stops if absent Markdown reappears during counter write and refuses overwriting swapped journal", (t) => {
  const { store, index } = fixture(t)
  const completed = { ...complete(index), status: "completed" as const, activeSessionID: null }
  const planPath = join(store.plans, name)
  unlinkSync(planPath)
  const journalHash = store.save(name, beginCleanup(completed))

  // Case A: Markdown reappears during counter write in regular retryCleanup (no options)
  const origSave = store.save.bind(store)
  let injected = false
  store.save = ((n: string, idx: typeof completed, expectedHash?: string) => {
    const h = origSave(n, idx, expectedHash)
    if (!injected) {
      injected = true
      writeFileSync(planPath, "# Reappeared during counter write\n")
    }
    return h
  }) as typeof store.save
  try {
    assert.throws(
      () => store.retryCleanup(name, { indexHash: journalHash }),
      /Plan file reappeared/,
    )
  } finally {
    store.save = origSave
  }
  assert.equal(existsSync(planPath), true)
  assert.equal(store.load(name)?.status, "cleanup")
  assert.equal(store.load(name)?.cleanupRetries, 1)

  // Case B: conditional save refuses to overwrite a swapped journal before counter write
  const current = store.loadWithHash(name)!
  const indexFile = join(store.indexes, readdirSync(store.indexes).find((f) => f.endsWith(".json"))!)
  const foreignRaw = JSON.stringify({ ...current.index, lastSessionID: "ses_swapped" }, null, 2) + "\n"
  writeFileSync(indexFile, foreignRaw)
  assert.throws(
    () => store.save(name, { ...current.index, cleanupRetries: 2 }, current.hash),
    /Cleanup journal changed unexpectedly/,
  )
  assert.equal(readFileSync(indexFile, "utf8"), foreignRaw)
})

test("regression (retain-completed-plans P2 #2): missing plans directory is reported as error in inspectRetained, not missing Markdown", (t) => {
  const { store, index } = fixture(t)
  const completed = { ...complete(index), status: "completed" as const, activeSessionID: null }
  store.save(name, completed)

  rmSync(store.plans, { recursive: true, force: true })
  const probe = store.inspectRetained(name)
  assert.equal(probe.index.state, "valid")
  assert.equal(probe.plan.state, "error")
})

test("regression (retain-completed-plans round 2 P2 #2): inspectCleanup returns suspicious instead of throwing when plans dir is replaced by symlink", (t) => {
  const { root, store, index } = fixture(t)
  const completed = { ...complete(index), status: "completed" as const, activeSessionID: null }
  store.save(name, beginCleanup(completed))

  const decoy = join(root, "decoy-plans")
  mkdirSync(decoy, { recursive: true })
  rmSync(store.plans, { recursive: true, force: true })
  symlinkSync(decoy, store.plans)

  const inspection = store.inspectCleanup(name)
  assert.equal(inspection.planExists, false)
  assert.match(inspection.suspicious ?? "", /Unsafe data directory/)
})

test("regression (retain-completed-plans round 3 P2 #1 & P2 #2): inspectCleanup handles file-replaced indexes dir and retryCleanup surfaces CleanupJournalError on diagnostic swap", (t) => {
  // P2 #1: indexes dir replaced by a regular file must not throw from inspectCleanup
  const { store, index } = fixture(t)
  const completed = { ...complete(index), status: "completed" as const, activeSessionID: null }
  store.save(name, beginCleanup(completed))

  rmSync(store.indexes, { recursive: true, force: true })
  writeFileSync(store.indexes, "not a directory\n")
  const inspection = store.inspectCleanup(name)
  assert.equal(inspection.indexExists, false)
  assert.ok(inspection.suspicious)

  // P2 #2: journal swapped during diagnostic error write in retryCleanup throws CleanupJournalError
  const f2 = fixture(t)
  const c2 = { ...complete(f2.index), status: "completed" as const, activeSessionID: null }
  const jHash = f2.store.save(name, beginCleanup(c2))
  chmodSync(f2.store.plans, 0o500)
  t.after(() => { try { chmodSync(f2.store.plans, 0o700) } catch {} })

  const origSave = f2.store.save.bind(f2.store)
  let swapped = false
  f2.store.save = ((n: string, idx: typeof c2, expectedHash?: string) => {
    if (!swapped && expectedHash && idx.cleanupError) {
      swapped = true
      origSave(n, { ...idx, lastSessionID: "ses_swapped_retry", cleanupError: null })
    }
    return origSave(n, idx, expectedHash)
  }) as typeof f2.store.save
  try {
    assert.throws(
      () => f2.store.retryCleanup(name, { indexHash: jHash }),
      (err: unknown) => err instanceof Error && err.name === "CleanupJournalError",
    )
  } finally {
    f2.store.save = origSave
    chmodSync(f2.store.plans, 0o700)
  }
  assert.equal(swapped, true)
  assert.equal(f2.store.load(name)?.lastSessionID, "ses_swapped_retry")
})
