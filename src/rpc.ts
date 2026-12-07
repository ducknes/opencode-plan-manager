import { Rpc } from "@opencode/plugin/rpc"
import type { Index } from "./store.ts"

const string = { type: "string" } as const
const ok = { type: "object", properties: { message: string }, required: ["message"], additionalProperties: false } as const
const errors = { unavailable: ok } as const

export type PlanRow = { name: string; index?: Index; error?: string }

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
        type: "object", properties: { sessionID: string, message: string },
        required: ["message"], additionalProperties: false,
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
        type: "object", properties: { name: string, message: string, success: { type: "boolean" } },
        required: ["name", "message", "success"], additionalProperties: false,
      },
    },
  },
})
