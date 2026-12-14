import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, realpathSync, renameSync, writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path"

export const MAX_CLEANUP_RETRIES = 3

export class CleanupJournalError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CleanupJournalError"
  }
}

export type Checkout = { project: string; worktree: string; branch: string | null }
export type Check = { scope: string; directory: string; command: string; exitCode: number | null; at: string }
export type Task = {
  id: string
  description: string
  status: "pending" | "in_progress" | "completed"
  priority: "high" | "medium" | "low"
}
export type CleanupInspection = {
  planExists: boolean
  indexExists: boolean
  planPath: string
  indexPath: string
  remainingFiles: string[]
  retriesUsed: number
  retriesRemaining: number
  lastError: string | null
  suspicious: string | null
  index?: Index
  indexHash?: string
}
export type FileProbe =
  | { state: "present"; hash: string }
  | { state: "missing" }
  | { state: "error"; message: string }
export type IndexProbe =
  | { state: "valid"; index: Index; hash: string }
  | { state: "missing" }
  | { state: "error"; message: string }
export type RetainedInspection = {
  planPath: string
  indexPath: string
  plan: FileProbe
  index: IndexProbe
}
// Per-attempt options: a confirmed hash never replaces the original planHash in the journal.
export type CleanupOptions = { confirmedPlanHash?: string; expectPlan?: boolean }
export type CleanupExpectation = { indexHash?: string; planHash?: string; sessionID?: string }
export type SessionLookup =
  | { status: "unique"; name: string; index: Index }
  | { status: "none" }
  | { status: "ambiguous" }
export type PlanStatus =
  | "running"
  | "awaiting_input"
  | "awaiting_decision"
  | "paused"
  | "interrupted"
  | "cleanup"
  | "completed"
export type StopReason =
  | "user_interrupt"
  | "input_requested"
  | "decision_required"
  | "explicit_pause"
  | "execution_failed"
  | "server_shutdown"
  | "inactivity"
  | "superseded"
  | "owner_lost"
  | "incomplete_turn"
export type BlockerKind = "input" | "decision"
export type BlockerCheckRef = { directory: string; command: string }
export type Index = Checkout & {
  version: 1 | 2
  planPath: string
  planHash: string
  createdAt: string
  updatedAt: string
  status: PlanStatus
  activeSessionID: string | null
  lastSessionID: string
  stopReason: StopReason | null
  stopDetail: string | null
  cleanupRetries: number
  cleanupError: string | null
  tasks: Task[]
  verification: Check[]
  blockers: string[]
  blockerKinds?: Record<string, BlockerKind>
  failedBlockerChecks?: BlockerCheckRef[]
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

const v1Statuses = new Set(["running", "paused", "cleanup", "completed"])
const v2Statuses = new Set<PlanStatus>([
  "running", "awaiting_input", "awaiting_decision", "paused", "interrupted", "cleanup", "completed",
])
const inputReasons = new Set<StopReason>(["user_interrupt", "input_requested"])
const interruptedReasons = new Set<StopReason>([
  "execution_failed", "server_shutdown", "inactivity", "superseded", "owner_lost", "incomplete_turn",
])

function validStopReason(status: PlanStatus, reason: unknown): reason is StopReason | null {
  if (status === "running" || status === "cleanup" || status === "completed") return reason === null
  if (status === "awaiting_input") return typeof reason === "string" && inputReasons.has(reason as StopReason)
  if (status === "awaiting_decision") return reason === "decision_required"
  if (status === "paused") return reason === null || reason === "explicit_pause"
  return typeof reason === "string" && interruptedReasons.has(reason as StopReason)
}

function normalizeAndValidate(value: unknown, requireV2 = false): Index {
  if (!record(value)) throw new Error("Invalid Plan Manager index schema")
  const version = value.version
  if (version !== 1 && version !== 2) throw new Error("Invalid Plan Manager index schema")
  if ((requireV2 && version !== 2) ||
    !absolute(value.planPath) ||
    typeof value.planHash !== "string" || !/^[a-f0-9]{64}$/.test(value.planHash) ||
    !absolute(value.project) || !absolute(value.worktree) ||
    !(value.branch === null || text(value.branch)) || !date(value.createdAt) || !date(value.updatedAt) ||
    typeof value.status !== "string" ||
    (version === 1 ? !v1Statuses.has(value.status) : !v2Statuses.has(value.status as PlanStatus)) ||
    (value.status === "running" ? !text(value.activeSessionID) : value.activeSessionID !== null) ||
    !text(value.lastSessionID) || (value.status === "running" && value.activeSessionID !== value.lastSessionID) ||
    !(value.revalidateTaskID === null || text(value.revalidateTaskID)) ||
    !Array.isArray(value.tasks) || value.tasks.length === 0 || !value.tasks.every(task) ||
    !Array.isArray(value.verification) || !Array.isArray(value.blockers) || !value.blockers.every(text)) {
    throw new Error("Invalid Plan Manager index schema")
  }
  const status = value.status as PlanStatus
  let stopReason: StopReason | null = null
  let stopDetail: string | null = null
  let cleanupRetries = 0
  let cleanupError: string | null = null
  if (version === 2) {
    if (!validStopReason(status, value.stopReason) ||
      !(value.stopDetail === null || text(value.stopDetail)) ||
      typeof value.cleanupRetries !== "number" || !Number.isInteger(value.cleanupRetries) ||
      value.cleanupRetries < 0 || value.cleanupRetries > MAX_CLEANUP_RETRIES ||
      (status !== "cleanup" && value.cleanupRetries !== 0) ||
      !(value.cleanupError === null || text(value.cleanupError)) ||
      (status !== "cleanup" && value.cleanupError !== null)) {
      throw new Error("Invalid Plan Manager index schema")
    }
    stopReason = value.stopReason
    stopDetail = value.stopDetail
    cleanupRetries = value.cleanupRetries
    cleanupError = value.cleanupError
  } else {
    if ((value.stopReason !== undefined && value.stopReason !== null) ||
      (value.stopDetail !== undefined && value.stopDetail !== null) ||
      (value.cleanupRetries !== undefined && value.cleanupRetries !== 0) ||
      (value.cleanupError !== undefined && value.cleanupError !== null)) {
      throw new Error("Invalid Plan Manager index schema")
    }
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
  let blockerKinds: Record<string, BlockerKind> | undefined
  if (value.blockerKinds !== undefined) {
    if (version !== 2 || !record(value.blockerKinds)) throw new Error("Invalid Plan Manager index schema")
    const blockerSet = new Set(value.blockers as string[])
    const parsedKinds: Record<string, BlockerKind> = {}
    for (const [reason, kind] of Object.entries(value.blockerKinds)) {
      if (!blockerSet.has(reason) || (kind !== "input" && kind !== "decision")) {
        throw new Error("Invalid Plan Manager index schema")
      }
      parsedKinds[reason] = kind
    }
    if (Object.keys(parsedKinds).length > 0) blockerKinds = parsedKinds
  }
  let failedBlockerChecks: BlockerCheckRef[] | undefined
  if (value.failedBlockerChecks !== undefined) {
    if (version !== 2 || !Array.isArray(value.failedBlockerChecks)) throw new Error("Invalid Plan Manager index schema")
    const seenFailed = new Set<string>()
    const parsedFailed: BlockerCheckRef[] = []
    for (const item of value.failedBlockerChecks) {
      if (!record(item) || !absolute(item.directory) || !text(item.command)) {
        throw new Error("Invalid Plan Manager index schema")
      }
      const key = JSON.stringify([item.directory, item.command])
      if (seenFailed.has(key)) throw new Error("Duplicate failed blocker check record")
      seenFailed.add(key)
      parsedFailed.push({ directory: item.directory, command: item.command })
    }
    if (parsedFailed.length > 0) failedBlockerChecks = parsedFailed
  }
  const index: Index = {
    project: value.project,
    worktree: value.worktree,
    branch: value.branch,
    version,
    planPath: value.planPath,
    planHash: value.planHash,
    createdAt: value.createdAt as string,
    updatedAt: value.updatedAt as string,
    status,
    activeSessionID: value.activeSessionID as string | null,
    lastSessionID: value.lastSessionID,
    stopReason,
    stopDetail,
    cleanupRetries,
    cleanupError,
    tasks: value.tasks,
    verification: value.verification as Check[],
    blockers: value.blockers,
    ...(blockerKinds ? { blockerKinds } : {}),
    ...(failedBlockerChecks ? { failedBlockerChecks } : {}),
    revalidateTaskID: value.revalidateTaskID as string | null,
  }
  const first = index.tasks.findIndex((item) => item.status !== "completed")
  if (index.tasks.some((item, offset) =>
    (item.status === "completed" && (first !== -1 && offset > first || !verified(index, item.id))) ||
    (item.status === "in_progress" && offset !== first)
  ) || (index.revalidateTaskID !== null && index.tasks[first]?.id !== index.revalidateTaskID) ||
    (["cleanup", "completed"].includes(index.status) &&
      (first !== -1 || index.blockers.length || index.failedBlockerChecks?.length || !verified(index, "final")))) {
    throw new Error("Invalid task or verification state")
  }
  return index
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

// Deletion of a retained result only requires the original project and worktree;
// the branch or detached commit may change after a merge.
export function assertScope(saved: Checkout, current: Checkout) {
  if (saved.project !== current.project || saved.worktree !== current.worktree) {
    throw new Error(
      `Different project or worktree. Expected ${saved.worktree}; current ${current.worktree}. ` +
      "Open the original worktree to delete this plan.",
    )
  }
}

export { progress } from "./plan-view.ts"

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
    has_exact() {
      for entry in .* *; do
        if [ "x$entry" = "x$1" ]; then
          return 0
        fi
      done
      return 1
    }
    [ "$(pwd -P)" = "$1" ] && has_exact "$2" && [ -f "./$2" ] && [ ! -L "./$2" ] || exit 70
    if [ -n "$3" ]; then
      if [ "$4" = linux ]; then
        digest=$(sha256sum < "./$2")
      else
        digest=$(shasum -a 256 < "./$2")
      fi
      [ "\${digest%% *}" = "$3" ] || exit 70
    fi
    [ "$(pwd -P)" = "$1" ] && has_exact "$2" && [ -f "./$2" ] && [ ! -L "./$2" ] || exit 70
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

  private hasEntry(directory: string, filename: string) {
    return readdirSync(directory).includes(filename)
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
    const index = normalizeAndValidate(value)
    if (index.planPath !== this.planPath(name)) throw new Error("Index belongs to a different plan")
    return { index, hash: hash(buffer) }
  }

  load(name: string): Index | undefined {
    return this.readIndex(name)?.index
  }

  loadWithHash(name: string): { index: Index; hash: string } | undefined {
    return this.readIndex(name)
  }

  readOwner(name: string): string | undefined {
    const path = `${this.indexPath(name)}.lock`
    const buffer = optional(() => {
      this.directory(this.indexes)
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unsafe lock: ${path}`)
        return readFileSync(fd)
      } finally {
        closeSync(fd)
      }
    })
    const owner = buffer?.toString("utf8").trim()
    return owner || undefined
  }

  writeOwner(name: string, sessionID: string): void {
    const path = `${this.indexPath(name)}.lock`
    this.directory(this.indexes, true)
    const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unsafe lock: ${path}`)
      ftruncateSync(fd, 0)
      writeFileSync(fd, `${sessionID}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }

  findByLastSession(sessionID: string): SessionLookup {
    const entries = optional(() => readdirSync(this.directory(this.indexes), { withFileTypes: true })) ?? []
    const matches: { name: string; index: Index }[] = []
    let corrupt = 0
    for (const entry of entries) {
      if (!/^plan-manager-[a-f0-9]{64}\.json$/.test(entry.name)) continue
      if (!entry.isFile()) {
        corrupt++
        continue
      }
      try {
        const value: unknown = JSON.parse(readRegular(join(this.indexes, entry.name)).toString("utf8"))
        const index = normalizeAndValidate(value)
        const name = basename(index.planPath)
        if (this.planPath(name) !== index.planPath || basename(this.indexPath(name)) !== entry.name) {
          corrupt++
          continue
        }
        if (index.lastSessionID === sessionID) matches.push({ name, index })
      } catch (error) {
        if (!isMissing(error)) corrupt++
      }
    }
    if (matches.length === 1 && corrupt === 0) return { status: "unique", ...matches[0] }
    if (matches.length === 0 && corrupt === 0) return { status: "none" }
    return { status: "ambiguous" }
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
        const index = normalizeAndValidate(value)
        const name = basename(index.planPath)
        if (this.planPath(name) === index.planPath && basename(this.indexPath(name)) === entry.name) names.add(name)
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
  save(name: string, index: Index, expectedHash?: string | null): string {
    const path = this.indexPath(name)
    if (index.version !== 1 && index.version !== 2) throw new Error("Invalid Plan Manager index schema")
    const normalized = normalizeAndValidate({ ...index, version: 2 }, true)
    if (normalized.planPath !== this.planPath(name)) throw new Error("Index belongs to a different plan")
    this.directory(this.indexes, true)
    const payload = `${JSON.stringify(normalized, null, 2)}\n`
    const temp = `${path}.${randomUUID()}.tmp`
    const fd = openSync(temp, "wx", 0o600)
    let renamed = false
    try {
      try {
        writeFileSync(fd, payload)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      this.directory(this.indexes)
      if (expectedHash === null) {
        if (optional(() => lstatSync(path))) {
          throw new CleanupJournalError("Plan index already exists unexpectedly before save; operation stopped")
        }
      } else if (expectedHash !== undefined) {
        const current = optional(() => readRegular(path))
        if (!current || hash(current) !== expectedHash) {
          throw new CleanupJournalError("Cleanup journal changed unexpectedly before save; cleanup stopped")
        }
      }
      renameSync(temp, path)
      renamed = true
      syncDirectory(this.indexes)
    } finally {
      if (!renamed && optional(() => lstatSync(temp))) unlinkFrom(this.directory(this.indexes), basename(temp))
    }
    return hash(payload)
  }

  async lock(name: string): Promise<() => Promise<void>> {
    const path = `${this.indexPath(name)}.lock`
    this.directory(this.indexes, true)
    const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    // The kernel lock is held until stdin closes, including if the server process dies.
    // Keep the lock inode so competing processes never lock different inodes.
    const child = (() => {
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unsafe lock: ${path}`)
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

  inspectCleanup(name: string): CleanupInspection {
    const planPath = this.planPath(name)
    const indexPath = this.indexPath(name)
    let suspicious: string | null = null
    let saved: { index: Index; hash: string } | undefined
    try {
      this.directory(this.indexes)
      saved = this.readIndex(name)
    } catch (error) {
      suspicious = error instanceof Error ? error.message : String(error)
    }
    let indexExists = Boolean(saved)
    if (!indexExists) {
      try {
        indexExists = Boolean(optional(() => lstatSync(indexPath)))
      } catch (error) {
        suspicious ??= error instanceof Error ? error.message : String(error)
      }
    }
    let planExists = false
    try {
      const planDirectory = this.directory(this.plans)
      const stat = this.hasEntry(planDirectory, name) ? optional(() => lstatSync(planPath)) : undefined
      if (stat) {
        planExists = true
        if (stat.isSymbolicLink()) {
          suspicious ??= `Refusing to remove symlinked plan: ${planPath}`
        } else if (!stat.isFile()) {
          suspicious ??= `Expected a regular file: ${planPath}`
        } else if (saved) {
          const original = readRegular(planPath)
          if (hash(original) !== saved.index.planHash) {
            suspicious ??= "Plan changed; cleanup stopped. Review and confirm the edited file in /plan-delete"
          }
        }
      }
    } catch (error) {
      try {
        planExists = this.hasEntry(this.directory(this.plans), name) && Boolean(optional(() => lstatSync(planPath)))
      } catch {
        planExists = false
      }
      suspicious ??= error instanceof Error ? error.message : String(error)
    }
    if (saved && saved.index.status !== "cleanup") {
      suspicious ??= "No verified cleanup journal"
    }
    const retriesUsed = saved?.index.cleanupRetries ?? 0
    const remainingFiles = [
      ...(planExists ? [planPath] : []),
      ...(indexExists ? [indexPath] : []),
    ]
    return {
      planExists,
      indexExists,
      planPath,
      indexPath,
      remainingFiles,
      retriesUsed,
      retriesRemaining: Math.max(0, MAX_CLEANUP_RETRIES - retriesUsed),
      lastError: saved?.index.cleanupError ?? null,
      suspicious,
      ...(saved ? { index: saved.index, indexHash: saved.hash } : {}),
    }
  }

  // Read-only inspection of a selected result: never writes, deletes or follows symlinks.
  inspectRetained(name: string): RetainedInspection {
    const planPath = this.planPath(name)
    const indexPath = this.indexPath(name)
    const describe = (error: unknown) => error instanceof Error ? error.message : String(error)
    let index: IndexProbe
    try {
      const saved = this.readIndex(name)
      index = saved ? { state: "valid", ...saved } : { state: "missing" }
    } catch (error) {
      index = { state: "error", message: `Cannot read the TODO index ${indexPath}: ${describe(error)}` }
    }
    let plan: FileProbe
    try {
      const directory = this.directory(this.plans)
      const stat = this.hasEntry(directory, name) ? optional(() => lstatSync(planPath)) : undefined
      if (!stat) {
        plan = { state: "missing" }
      } else if (stat.isSymbolicLink()) {
        plan = { state: "error", message: `Refusing to use symlinked plan: ${planPath}` }
      } else if (!stat.isFile()) {
        plan = { state: "error", message: `Expected a regular file: ${planPath}` }
      } else {
        plan = { state: "present", hash: hash(readRegular(planPath)) }
      }
    } catch (error) {
      plan = { state: "error", message: `Cannot read the plan ${planPath}: ${describe(error)}` }
    }
    return { planPath, indexPath, plan, index }
  }

  // Returns the hash allowed for deleting the current Markdown in this attempt.
  private allowedPlanHash(saved: { index: Index }, original: Buffer | undefined, options?: CleanupOptions) {
    if (options?.expectPlan === false && original) {
      throw new Error("Plan file reappeared after review; cleanup stopped. Review it again in /plan-delete")
    }
    if (options?.expectPlan === true && !original) {
      throw new Error("Plan file disappeared after review; cleanup stopped. Review it again in /plan-delete")
    }
    if (!original) return undefined
    const actual = hash(original)
    if (options?.confirmedPlanHash) {
      if (actual === options.confirmedPlanHash) return actual
      throw new Error("Plan changed after confirmation; cleanup stopped. Review it again in /plan-delete")
    }
    if (actual === saved.index.planHash) return actual
    throw new Error("Plan changed; cleanup stopped. Review and confirm the edited file in /plan-delete")
  }

  private assertExpectedCleanupJournal(
    name: string,
    expected?: CleanupExpectation,
  ): { index: Index; hash: string } {
    let saved: { index: Index; hash: string } | undefined
    try {
      saved = this.readIndex(name)
    } catch (error) {
      if (expected) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new CleanupJournalError(`Cleanup journal changed or became unreadable (${detail}); cleanup stopped`)
      }
      throw error
    }
    if (saved?.index.status !== "cleanup") {
      if (expected) {
        throw new CleanupJournalError("Cleanup journal was removed or replaced; cleanup stopped")
      }
      throw new Error("No verified cleanup to recover")
    }
    if (expected?.indexHash && saved.hash !== expected.indexHash) {
      throw new CleanupJournalError("Cleanup journal changed unexpectedly; cleanup stopped")
    }
    if (expected?.planHash && saved.index.planHash !== expected.planHash) {
      throw new CleanupJournalError("Cleanup journal does not match this plan; cleanup stopped")
    }
    if (expected?.sessionID && saved.index.lastSessionID !== expected.sessionID) {
      throw new CleanupJournalError("Cleanup journal belongs to a different session; cleanup stopped")
    }
    return saved
  }

  cleanup(name: string, expected?: CleanupExpectation, options?: CleanupOptions) {
    const saved = this.assertExpectedCleanupJournal(name, expected)
    const path = this.planPath(name)
    const planDirectory = this.directory(this.plans)
    const original = this.hasEntry(planDirectory, name) ? optional(() => readRegular(path)) : undefined
    const allowed = this.allowedPlanHash(saved, original, options)
    if (allowed) {
      unlinkFrom(planDirectory, name, allowed)
    } else if (this.hasEntry(planDirectory, name)) {
      throw new Error(options?.expectPlan === false
        ? "Plan file reappeared after review; cleanup stopped. Review it again in /plan-delete"
        : "Plan file reappeared during cleanup; cleanup stopped. Review it again in /plan-delete")
    }
    syncDirectory(planDirectory)
    // The verified index is the recovery journal until the plan deletion is durable.
    unlinkFrom(this.directory(this.indexes), basename(this.indexPath(name)), saved.hash)
    syncDirectory(this.indexes)
  }

  // Callers hold the plan lock. Increments retry counter before attempting deletion.
  retryCleanup(name: string, expected?: CleanupExpectation, options?: CleanupOptions) {
    const saved = this.assertExpectedCleanupJournal(name, expected)
    if (saved.index.cleanupRetries >= MAX_CLEANUP_RETRIES) {
      throw new Error(`Cleanup retry limit (${MAX_CLEANUP_RETRIES}) reached; remove remaining files manually after verifying them.`)
    }
    const planDirectory = this.directory(this.plans)
    const path = this.planPath(name)
    const original = this.hasEntry(planDirectory, name) ? optional(() => readRegular(path)) : undefined
    // Checks before the counter write: a refused attempt does not spend a retry.
    const allowed = this.allowedPlanHash(saved, original, options)
    const next: Index = {
      ...saved.index,
      version: 2,
      cleanupRetries: saved.index.cleanupRetries + 1,
    }
    const savedHash = this.save(name, next, saved.hash)
    try {
      const refreshed = this.assertExpectedCleanupJournal(name, {
        indexHash: savedHash,
        planHash: saved.index.planHash,
        sessionID: saved.index.lastSessionID,
      })
      if (allowed) {
        unlinkFrom(planDirectory, name, allowed)
      } else if (this.hasEntry(planDirectory, name)) {
        throw new Error(options?.expectPlan === false
          ? "Plan file reappeared after review; cleanup stopped. Review it again in /plan-delete"
          : "Plan file reappeared during cleanup; cleanup stopped. Review it again in /plan-delete")
      }
      syncDirectory(planDirectory)
      unlinkFrom(this.directory(this.indexes), basename(this.indexPath(name)), refreshed.hash)
      syncDirectory(this.indexes)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (!(error instanceof CleanupJournalError)) {
        let tampered: CleanupJournalError | undefined
        try {
          const current = this.readIndex(name)
          if (!current || current.index.status !== "cleanup" || current.hash !== savedHash) {
            tampered = new CleanupJournalError("Cleanup journal changed unexpectedly during retry; cleanup stopped")
          } else {
            this.save(name, { ...current.index, version: 2, cleanupError: msg }, savedHash)
          }
        } catch (saveError) {
          if (saveError instanceof CleanupJournalError) tampered = saveError
          // Ignore other secondary write failures if index directory became unsafe.
        }
        if (tampered) throw tampered
      }
      throw error
    }
  }
}
