import { Plugin } from "@opencode/plugin/tui"
import { type CleanupResult, type OutcomeEvent, Plans, type PlanRow, type StartResult } from "./rpc.ts"
import { details, earlyPauseDetails, summary } from "./plan-view.ts"
import { record } from "./store.ts"

function formatRemaining(files?: string[]) {
  return files?.length ? `Remaining files:\n${files.map((file) => `- ${file}`).join("\n")}` : ""
}

function cleanupPromptMessage(info: {
  message: string
  warning?: string
  retriesRemaining?: number
  remainingFiles?: string[]
  suspicious?: string
}) {
  const parts = [info.message]
  if (info.warning) parts.push(`Cleanup error: ${info.warning}`)
  if (info.suspicious) {
    parts.push(`Safety warning: ${info.suspicious}`)
    parts.push("Inspect the files manually before deleting anything; do not blindly remove unexpected files.")
  } else if ((info.retriesRemaining ?? 0) > 0) {
    parts.push(`Retries remaining: ${info.retriesRemaining}`)
  } else {
    parts.push("Retry limit reached. Verify the remaining files and remove them manually if appropriate.")
  }
  const files = formatRemaining(info.remainingFiles)
  if (files) parts.push(files)
  return parts.join("\n\n")
}

export default Plugin.define({
  id: "local.plan-manager",
  setup(context) {
    const client = context.client.rpc(Plans)
    const options = () => ({ location: context.location ?? context.data.location.default() })
    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") =>
      context.ui.toast.show({ title: "Plan Manager", message, variant })

    async function handlePendingCleanup(name: string, info: {
      message: string
      warning?: string
      retriesRemaining?: number
      remainingFiles?: string[]
      suspicious?: string
    }) {
      const description = cleanupPromptMessage(info)
      if (info.suspicious || (info.retriesRemaining ?? 0) <= 0) {
        await context.ui.dialog.alert({ title: `${name} · Cleanup`, message: description })
        return
      }
      const retry = await context.ui.dialog.confirm({
        title: `${name} · Cleanup`,
        message: `${description}\n\nRetry cleanup now?`,
      })
      if (!retry) return
      const result = await client.cleanup({ name }, options()) as CleanupResult
      if (result.cleaned) {
        toast(`${name}: ${result.message}`, "success")
        return
      }
      await context.ui.dialog.alert({
        title: `${name} · Cleanup`,
        message: cleanupPromptMessage({
          message: result.message,
          retriesRemaining: result.retriesRemaining,
          remainingFiles: result.remainingFiles,
          suspicious: result.suspicious,
        }),
      })
    }

    const unsubscribe = client.events.on("outcome", (event) => {
      const data = event.data as OutcomeEvent
      if (event.location?.directory !== options().location.directory) return
      toast(`${data.name}: ${data.message}`, data.success ? "success" : "warning")
      if (data.cleanupWarning) {
        void handlePendingCleanup(data.name, {
          message: "Implementation succeeded and Build is ready, but cleanup needs attention.",
          warning: data.cleanupWarning,
          retriesRemaining: data.cleanupRetriesRemaining,
          remainingFiles: data.remainingFiles,
          suspicious: data.suspicious,
        }).catch((error) => {
          toast(record(error) && typeof error.message === "string" ? error.message : String(error), "error")
        })
      }
    })
    let busy = false
    function command(name: string, title: string, run: () => Promise<void>) {
      return {
        id: `local.plan-manager.${name}`, title, palette: true as const, slash: { name },
        async run() {
          if (busy) return
          busy = true
          try {
            await run()
          } catch (error) {
            toast(record(error) && typeof error.message === "string" ? error.message : String(error), "error")
          } finally {
            busy = false
          }
        },
      }
    }

    async function select(title: string, mode: "start" | "browse" | "status") {
      const response = await client.list({}, options()) as { plans: PlanRow[] }
      const plans = response.plans.filter((row) => mode !== "status" || row.index || row.earlyPause || row.error)
      if (!plans.length) {
        await context.ui.dialog.alert({ title, message: mode === "status" ? "No implementations saved." : "No Markdown plans saved." })
        return
      }
      const selected = await context.ui.dialog.select({
        title,
        options: plans.map((row) => ({
          title: row.name.slice(0, -3),
          value: row.name,
          description: [
            summary(row),
            row.index?.project ?? row.earlyPause?.project,
            row.index?.branch ?? row.earlyPause?.branch,
          ].filter(Boolean).join(" · "),
        })),
        search: (query, items) => items.filter((item) =>
          `${item.title} ${item.description}`.toLowerCase().includes(query.trim().toLowerCase())),
      })
      if (selected === undefined) return
      const row = plans.find((item) => item.name === selected)
      if (!row) return
      if (row.error) {
        await context.ui.dialog.alert({ title: row.name, message: row.error })
        return
      }
      if (mode === "start") {
        const current = context.ui.model.current()
        const result = await client.start({
          name: row.name,
          ...(current ? { model: { providerID: current.providerID, id: current.modelID, variant: current.variant } } : {}),
        }, options()) as StartResult
        if (result.cleanupPending) {
          await handlePendingCleanup(row.name, {
            message: result.message,
            warning: result.cleanupError,
            retriesRemaining: result.retriesRemaining,
            remainingFiles: result.remainingFiles,
            suspicious: result.suspicious,
          })
          return
        }
        if (result.sessionID) context.ui.router.navigate({ type: "session", sessionID: result.sessionID })
        toast(result.message)
        return
      }
      const lines = row.index ? details(row.index) : row.earlyPause ? earlyPauseDetails(row.earlyPause) : undefined
      if (!lines) {
        await context.ui.dialog.alert({ title: row.name, message: summary(row) })
        return
      }
      const detail = await context.ui.dialog.select({
        title: `${row.name.slice(0, -3)} · ${summary(row)}`,
        options: lines.map((line, offset) => ({ title: line.replaceAll("\n", " "), value: offset })),
      })
      if (detail !== undefined) await context.ui.dialog.alert({ title: row.name, message: lines[detail] })
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        command("implement", "Implement or resume a plan", () => select("Implement a saved plan", "start")),
        command("plans", "Browse saved plans", () => select("Saved plans", "browse")),
        command("plan-status", "Inspect saved implementation progress", () => select("Implementation progress", "status")),
        command("plan-pause", "Pause the current implementation", async () => {
          const route = context.ui.router.current()
          if (route.type !== "session") throw new Error("Open the implementation session to pause it")
          const result = await client.pause({ sessionID: route.sessionID }, options()) as { message: string }
          toast(result.message, "success")
        }),
      ],
    }))
    return unsubscribe
  },
})
