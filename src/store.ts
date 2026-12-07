import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, realpathSync, renameSync, writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path"

export type Checkout = { project: string; worktree: string; branch: string | null }
export type Check = { scope: string; directory: string; command: string; exitCode: number | null; at: string }
export type Task = {
  id: string
  description: string
  status: "pending" | "in_progress" | "completed"
  priority: "high" | "medium" | "low"
}
export type Index = Checkout & {
  version: 1
  planPath: string
  planHash: string
  createdAt: string
  updatedAt: string
  status: "running" | "paused" | "cleanup" | "completed"
  activeSessionID: string | null
  lastSessionID: string
  tasks: Task[]
  verification: Check[]
  blockers: string[]
  revalidateTaskID: string | null
}

export const now = () => new Date().toISOString()
export const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT"
export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
export const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0
const date = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value))
const absolute = (value: unknown): value is string =>
  typeof value === "string" && !value.includes("\0") && isAbsolute(value) && resolve(value) === value

function task(value: unknown): value is Task {
  return record(value) && text(value.id) && text(value.description) &&
    ["pending", "in_progress", "completed"].some((status) => status === value.status) &&
    ["high", "medium", "low"].some((priority) => priority === value.priority)
}

export function verified(index: Index, scope: string) {
  const checks = index.verification.filter((check) => check.scope === scope)
  return checks.length > 0 && checks.every((check) => check.exitCode === 0)
}

function validate(value: unknown): asserts value is Index {
  if (!record(value) || value.version !== 1 || !absolute(value.planPath) ||
    typeof value.planHash !== "string" || !/^[a-f0-9]{64}$/.test(value.planHash) ||
    !absolute(value.project) || !absolute(value.worktree) ||
    !(value.branch === null || text(value.branch)) || !date(value.createdAt) || !date(value.updatedAt) ||
    !["running", "paused", "cleanup", "completed"].some((status) => status === value.status) ||
    (value.status === "running" ? !text(value.activeSessionID) : value.activeSessionID !== null) ||
    !text(value.lastSessionID) || (value.status === "running" && value.activeSessionID !== value.lastSessionID) ||
    !Array.isArray(value.tasks) || value.tasks.length === 0 || !value.tasks.every(task) ||
    !Array.isArray(value.verification) || !Array.isArray(value.blockers) || !value.blockers.every(text)) {
    throw new Error("Invalid Plan Manager index schema")
  }
  const ids = new Set(value.tasks.map((item, index) => {
    if (item.id !== `T${index + 1}`) throw new Error("Invalid task ID or order")
    return item.id
  }))
  const scopes = new Set([...ids, "final"])
  const checks = new Set<string>()
  for (const check of value.verification) {
    if (!record(check) || !text(check.scope) || !scopes.has(check.scope) || !text(check.command) || !absolute(check.directory) ||
      !date(check.at) || !(check.exitCode === null || Number.isInteger(check.exitCode))) {
      throw new Error("Invalid verification record")
    }
    const key = JSON.stringify([check.scope, check.directory, check.command])
    if (checks.has(key)) throw new Error("Duplicate verification record")
    checks.add(key)
  }
  const index = value as Index
  const first = index.tasks.findIndex((item) => item.status !== "completed")
  if (index.tasks.some((item, offset) =>
    (item.status === "completed" && (first !== -1 && offset > first || !verified(index, item.id))) ||
    (item.status === "in_progress" && offset !== first)
  ) || (index.revalidateTaskID !== null && index.tasks[first]?.id !== index.revalidateTaskID) ||
    (["cleanup", "completed"].includes(index.status) &&
      (first !== -1 || index.blockers.length || !verified(index, "final")))) {
    throw new Error("Invalid task or verification state")
  }
}

export function checkout(directory: string): Checkout {
  const cwd = realpathSync(directory)
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000,
    env: { ...process.env, LC_ALL: "C" },
  }).replace(/\r?\n$/, "")
  let root: string
  try {
    root = git("rev-parse", "--show-toplevel")
  } catch (error) {
    if ((error as { stderr?: string }).stderr?.includes("not a git repository")) {
      return { project: cwd, worktree: cwd, branch: null }
    }
    throw error
  }
  const common = realpathSync(git("rev-parse", "--path-format=absolute", "--git-common-dir"))
  let branch: string
  try {
    branch = git("symbolic-ref", "--quiet", "--short", "HEAD")
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error
    branch = `detached:${git("rev-parse", "HEAD")}`
  }
  return {
    project: basename(common) === ".git" ? dirname(common) : common,
    worktree: realpathSync(root),
    branch,
  }
}

export function assertCheckout(saved: Checkout, current: Checkout) {
  if (saved.project !== current.project || saved.worktree !== current.worktree || saved.branch !== current.branch) {
    throw new Error(
      `Different project, worktree, or branch. Expected ${saved.worktree} (${saved.branch ?? "no Git"}); ` +
      `current ${current.worktree} (${current.branch ?? "no Git"}). Return to the original checkout to continue.`,
    )
  }
}

export function progress(index?: Index) {
  const total = index?.tasks.length ?? 0
  const done = index?.tasks.filter((task) => task.status === "completed").length ?? 0
  return { done, total, percent: total ? Math.round(done * 100 / total) : 0 }
}

function syncDirectory(directory: string) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function readRegular(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`Expected a regular file: ${path}`)
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

function optional<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

function requireSupportedPlatform() {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("Plan Manager storage currently requires macOS or Linux.")
  }
}

function unlinkFrom(directory: string, filename: string, expectedHash = "") {
  requireSupportedPlatform()
  if (basename(filename) !== filename || filename === "." || filename === ".." || !filename) {
    throw new Error("Expected a filename inside the data directory")
  }
  // A physical cwd pins the parent directory even if another process replaces its path.
  execFileSync("/bin/sh", ["-c", `
    set -eu
    [ "$(pwd -P)" = "$1" ] && [ -f "./$2" ] && [ ! -L "./$2" ] || exit 70
    if [ -n "$3" ]; then
      if [ "$4" = linux ]; then
        digest=$(sha256sum < "./$2")
      else
        digest=$(shasum -a 256 < "./$2")
      fi
      [ "\${digest%% *}" = "$3" ] || exit 70
    fi
    [ "$(pwd -P)" = "$1" ] && [ -f "./$2" ] && [ ! -L "./$2" ] || exit 70
    exec rm "./$2"
  `, "plan-manager", directory, filename, expectedHash, process.platform], {
    cwd: directory, timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
  })
}

export class Store {
  readonly plans: string
  readonly indexes: string

  constructor(plans = join(homedir(), ".opencode", "plan"), indexes = join(homedir(), ".opencode", "todo")) {
    for (const directory of [plans, indexes]) {
      if (!absolute(directory) || dirname(directory) === directory || /[\r\n]/.test(directory)) {
        throw new Error("Plan Manager storage directories must be normalized absolute paths below a filesystem root")
      }
    }
    this.plans = plans
    this.indexes = indexes
  }

  private directory(path: string, create = false) {
    requireSupportedPlatform()
    if (create) mkdirSync(path, { recursive: true, mode: 0o700 })
    const stats = lstatSync(path)
    if (!stats.isDirectory() || realpathSync(path) !== path) throw new Error(`Unsafe data directory: ${path}`)
    return path
  }

  private planPath(name: string) {
    if (!text(name) || /[/\\\0]/.test(name) || basename(name) !== name || extname(name) !== ".md") {
      throw new Error("Expected a Markdown filename, without a directory")
    }
    return join(this.plans, name)
  }

  private indexPath(name: string) {
    return join(this.indexes, `plan-manager-${hash(this.planPath(name))}.json`)
  }

  readPlan(name: string) {
    const path = this.planPath(name)
    if (!readdirSync(this.directory(this.plans)).includes(name)) throw new Error(`Plan not found: ${name}`)
    const buffer = readRegular(path)
    return { path, content: new TextDecoder("utf-8", { fatal: true }).decode(buffer), hash: hash(buffer) }
  }

  private readIndex(name: string) {
    const path = this.indexPath(name)
    const buffer = optional(() => {
      this.directory(this.indexes)
      return readRegular(path)
    })
    if (buffer === undefined) return
    const value: unknown = JSON.parse(buffer.toString("utf8"))
    validate(value)
    if (value.planPath !== this.planPath(name)) throw new Error("Index belongs to a different plan")
    return { index: value, hash: hash(buffer) }
  }

  load(name: string): Index | undefined {
    return this.readIndex(name)?.index
  }

  list() {
    const names = new Set(
      (optional(() => readdirSync(this.directory(this.plans), { withFileTypes: true })) ?? [])
        .filter((entry) => entry.isFile() && !entry.name.includes("\\") && extname(entry.name) === ".md")
        .map((entry) => entry.name),
    )
    for (const entry of optional(() => readdirSync(this.directory(this.indexes), { withFileTypes: true })) ?? []) {
      if (!entry.isFile() || !/^plan-manager-[a-f0-9]{64}\.json$/.test(entry.name)) continue
      try {
        const value: unknown = JSON.parse(readRegular(join(this.indexes, entry.name)).toString("utf8"))
        validate(value)
        const name = basename(value.planPath)
        if (this.planPath(name) === value.planPath && basename(this.indexPath(name)) === entry.name) names.add(name)
      } catch (error) {
        // Existing plans still surface their invalid index as an error row below.
        if (!isMissing(error)) console.error(`Plan Manager: unreadable ${entry.name}: ${error}`)
      }
    }
    return Array.from(names, (name) => {
      try {
        const index = this.load(name)
        return index ? { name, index } : { name }
      } catch (error) {
        return { name, error: String(error) }
      }
    }).sort((left, right) =>
      Number(Boolean(right.index || right.error)) - Number(Boolean(left.index || left.error)) ||
      left.name.localeCompare(right.name),
    )
  }

  // Callers hold the plan lock for every write or cleanup.
  save(name: string, index: Index) {
    const path = this.indexPath(name)
    validate(index)
    if (index.planPath !== this.planPath(name)) throw new Error("Index belongs to a different plan")
    this.directory(this.indexes, true)
    const temp = `${path}.${randomUUID()}.tmp`
    const fd = openSync(temp, "wx", 0o600)
    let renamed = false
    try {
      try {
        writeFileSync(fd, `${JSON.stringify(index, null, 2)}\n`)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      this.directory(this.indexes)
      renameSync(temp, path)
      renamed = true
      syncDirectory(this.indexes)
    } finally {
      if (!renamed && optional(() => lstatSync(temp))) unlinkFrom(this.directory(this.indexes), basename(temp))
    }
  }

  async lock(name: string): Promise<() => Promise<void>> {
    const path = `${this.indexPath(name)}.lock`
    this.directory(this.indexes, true)
    const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    // The kernel lock is held until stdin closes, including if the server process dies.
    // Keep the lock inode so competing processes never lock different inodes.
    const child = (() => {
      try {
        if (!fstatSync(fd).isFile()) throw new Error(`Unsafe lock: ${path}`)
        const command = process.platform === "darwin" ? "lockf" : "flock"
        const lock = process.platform === "darwin" ? ["-ks", "-t", "0", "/dev/fd/3"] :
          ["-n", "-E", "75", "/proc/self/fd/3"]
        return spawn(command, [...lock, "/bin/sh", "-c", "printf L; cat >/dev/null"], {
          stdio: ["pipe", "pipe", "ignore", fd],
        })
      } finally {
        closeSync(fd)
      }
    })()
    const { stdin, stdout } = child
    if (!stdin || !stdout) throw new Error("Could not open plan lock pipes")
    stdin.on("error", () => {})
    let acquired = false
    const closed = new Promise<void>((done) => child.once("close", () => done()))
    await new Promise<void>((done, fail) => {
      child.once("error", fail)
      child.once("close", (code) => fail(new Error(
        acquired ? "Plan lock exited" : code === 75 ? "This plan is already running in another session" :
          `Could not acquire plan lock (lockf exit ${code})`,
      )))
      stdout.once("data", () => { acquired = true; done() })
    })
    return async () => {
      stdin.end()
      await closed
    }
  }

  cleanup(name: string) {
    const saved = this.readIndex(name)
    if (saved?.index.status !== "cleanup") throw new Error("No verified cleanup to recover")
    const path = this.planPath(name)
    const planDirectory = this.directory(this.plans)
    const original = optional(() => readRegular(path))
    if (original) {
      if (hash(original) !== saved.index.planHash) throw new Error("Plan changed; cleanup stopped")
      unlinkFrom(planDirectory, name, saved.index.planHash)
    }
    syncDirectory(planDirectory)
    // The verified index is the recovery journal until the plan deletion is durable.
    unlinkFrom(this.directory(this.indexes), basename(this.indexPath(name)), saved.hash)
    syncDirectory(this.indexes)
  }
}
