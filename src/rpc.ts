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

export type OutcomeEvent = {
  name: string
  message: string
  success: boolean
  cleanupWarning?: string
  cleanupRetriesRemaining?: number
  remainingFiles?: string[]
  suspicious?: string
}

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
  },
  events: {
    outcome: {
      schema: {
        type: "object",
        properties: {
          name: string,
          message: string,
          success: boolean,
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
