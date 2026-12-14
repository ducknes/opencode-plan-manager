import { Rpc } from "@opencode/plugin/rpc"
import type { Index } from "./store.ts"

const string = { type: "string" } as const
const boolean = { type: "boolean" } as const
const integer = { type: "integer" } as const
const strings = { type: "array", items: string } as const
const ok = { type: "object", properties: { message: string }, required: ["message"], additionalProperties: false } as const
const errors = { unavailable: ok } as const

export type EarlyPause = {
  sessionID: string
  project?: string
  worktree?: string
  branch?: string | null
}
export type PlanRow = { name: string; index?: Index; earlyPause?: EarlyPause; error?: string }

export type StartResult = {
  sessionID?: string
  message: string
  cleanupPending?: boolean
  retriesRemaining?: number
  remainingFiles?: string[]
  suspicious?: string
  cleanupError?: string
}

export type CleanupResult = {
  message: string
  cleaned: boolean
  retriesRemaining?: number
  remainingFiles?: string[]
  suspicious?: string
}

export type AutoCleanupSource = "tui" | "config" | "default"

export type SettingsState = {
  project: string
  autoCleanup: boolean
  source: AutoCleanupSource
  configAutoCleanup?: boolean
  fallbackAutoCleanup: boolean
  fallbackSource: "config" | "default"
}

export type SettingsSetResult = {
  updated: boolean
  needsConfirmation?: boolean
  settings: SettingsState
}

export type DeletePrepareResult = {
  status: "ready" | "already_removed" | "blocked"
  name: string
  message: string
  token?: string
  mode?: "completed" | "cleanup"
  files: string[]
  planPath?: string
  indexPath?: string
  planPresent?: boolean
  planModified?: boolean
  retriesUsed?: number
  retriesRemaining?: number
  lastError?: string
  sessionID?: string
  reselectRequired?: boolean
}

export type DeleteConfirmResult = {
  status: "deleted" | "changed" | "already_removed" | "blocked" | "failed"
  name?: string
  message: string
  deletedFiles?: string[]
  remainingFiles?: string[]
  retriesRemaining?: number
  suspicious?: string
  reselectRequired?: boolean
  updatedPreview?: DeletePrepareResult
}

const deletePrepareSchema = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["ready", "already_removed", "blocked"] },
    name: string,
    message: string,
    token: string,
    mode: { type: "string", enum: ["completed", "cleanup"] },
    files: strings,
    planPath: string,
    indexPath: string,
    planPresent: boolean,
    planModified: boolean,
    retriesUsed: integer,
    retriesRemaining: integer,
    lastError: string,
    sessionID: string,
    reselectRequired: boolean,
  },
  required: ["status", "name", "message", "files"],
  additionalProperties: false,
} as const

export type OutcomeEvent = {
  name: string
  message: string
  success: boolean
  settingsWarning?: string
  cleanupWarning?: string
  cleanupRetriesRemaining?: number
  remainingFiles?: string[]
  suspicious?: string
}

const settingsSchema = {
  type: "object",
  properties: {
    project: string,
    autoCleanup: boolean,
    source: { type: "string", enum: ["tui", "config", "default"] },
    configAutoCleanup: boolean,
    fallbackAutoCleanup: boolean,
    fallbackSource: { type: "string", enum: ["config", "default"] },
  },
  required: ["project", "autoCleanup", "source", "fallbackAutoCleanup", "fallbackSource"],
  additionalProperties: false,
} as const

export const Plans = Rpc.define({
  id: "local.plan-manager",
  methods: {
    list: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object", required: ["plans"], additionalProperties: false,
        properties: { plans: { type: "array", items: { type: "object" } } },
      },
      errors,
    },
    read: {
      input: { type: "object", properties: { name: string }, required: ["name"], additionalProperties: false },
      output: { type: "object", properties: { content: string }, required: ["content"], additionalProperties: false },
      errors,
    },
    start: {
      input: {
        type: "object", required: ["name"], additionalProperties: false,
        properties: {
          name: string,
          model: {
            type: "object", required: ["providerID", "id"], additionalProperties: false,
            properties: { providerID: string, id: string, variant: string },
          },
        },
      },
      output: {
        type: "object",
        properties: {
          sessionID: string,
          message: string,
          cleanupPending: boolean,
          retriesRemaining: integer,
          remainingFiles: strings,
          suspicious: string,
          cleanupError: string,
        },
        required: ["message"],
        additionalProperties: false,
      },
      errors,
    },
    cleanup: {
      input: { type: "object", properties: { name: string }, required: ["name"], additionalProperties: false },
      output: {
        type: "object",
        properties: {
          message: string,
          cleaned: boolean,
          retriesRemaining: integer,
          remainingFiles: strings,
          suspicious: string,
        },
        required: ["message", "cleaned"],
        additionalProperties: false,
      },
      errors,
    },
    pause: {
      input: {
        type: "object", properties: { sessionID: string }, required: ["sessionID"], additionalProperties: false,
      },
      output: ok,
      errors,
    },
    settingsGet: {
      input: { type: "object", additionalProperties: false },
      output: settingsSchema,
      errors,
    },
    settingsSet: {
      input: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["enable", "disable", "reset"] },
          confirmEnable: boolean,
          expectedProject: string,
        },
        required: ["mode"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          updated: boolean,
          needsConfirmation: boolean,
          settings: settingsSchema,
        },
        required: ["updated", "settings"],
        additionalProperties: false,
      },
      errors,
    },
    deletePrepare: {
      input: {
        type: "object",
        properties: {
          name: string,
          expectedSessionID: string,
          expectedPlanHash: string,
        },
        required: ["name"],
        additionalProperties: false,
      },
      output: deletePrepareSchema,
      errors,
    },
    deleteConfirm: {
      input: {
        type: "object",
        properties: { token: string },
        required: ["token"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["deleted", "changed", "already_removed", "blocked", "failed"] },
          name: string,
          message: string,
          deletedFiles: strings,
          remainingFiles: strings,
          retriesRemaining: integer,
          suspicious: string,
          reselectRequired: boolean,
          updatedPreview: deletePrepareSchema,
        },
        required: ["status", "message"],
        additionalProperties: false,
      },
      errors,
    },
    deleteCancel: {
      input: {
        type: "object",
        properties: { token: string },
        required: ["token"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { cancelled: boolean },
        required: ["cancelled"],
        additionalProperties: false,
      },
      errors,
    },
  },
  events: {
    outcome: {
      schema: {
        type: "object",
        properties: {
          name: string,
          message: string,
          success: boolean,
          settingsWarning: string,
          cleanupWarning: string,
          cleanupRetriesRemaining: integer,
          remainingFiles: strings,
          suspicious: string,
        },
        required: ["name", "message", "success"],
        additionalProperties: false,
      },
    },
  },
})
