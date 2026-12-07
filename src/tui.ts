import { Plugin } from "@opencode/plugin/tui"
import { Plans, type PlanRow } from "./rpc.ts"
import { progress, record } from "./store.ts"

function summary(row: PlanRow) {
  const { done, total, percent } = progress(row.index)
  const status = row.error ? "index error" : row.index?.status ?? "new"
  return `${status} · ${done}/${total} · ${percent}%`
}

export default Plugin.define({
  id: "local.plan-manager",
  setup(context) {
    const client = context.client.rpc(Plans)
    const options = () => ({ location: context.location ?? context.data.location.default() })
    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") =>
      context.ui.toast.show({ title: "Plan Manager", message, variant })
    const unsubscribe = client.events.on("outcome", (event) => {
      const data = event.data as { name: string; message: string; success: boolean }
      if (event.location?.directory !== options().location.directory) return
      toast(`${data.name}: ${data.message}`, data.success ? "success" : "warning")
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
      const plans = response.plans.filter((row) => mode !== "status" || row.index || row.error)
      if (!plans.length) {
        await context.ui.dialog.alert({ title, message: mode === "status" ? "No implementations saved." : "No Markdown plans saved." })
        return
      }
      const selected = await context.ui.dialog.select({
        title,
        options: plans.map((row) => ({
          title: row.name.slice(0, -3),
          value: row.name,
          description: [summary(row), row.index?.project, row.index?.branch].filter(Boolean).join(" · "),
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
        }, options()) as { sessionID?: string; message: string }
        if (result.sessionID) context.ui.router.navigate({ type: "session", sessionID: result.sessionID })
        toast(result.message)
        return
      }
      const index = row.index
      if (!index) {
        await context.ui.dialog.alert({ title: row.name, message: summary(row) })
        return
      }
      const details = [
        `Project: ${index.project}`,
        `Worktree: ${index.worktree}`,
        `Branch: ${index.branch ?? "—"}`,
        `Session: ${index.activeSessionID ?? index.lastSessionID}`,
        ...index.tasks.map((task) => `${task.id} [${task.priority}] ${task.status}: ${task.description}`),
        ...index.blockers.map((blocker) => `Blocker: ${blocker}`),
        ...index.verification.map((check) =>
          `${check.scope} ${check.exitCode === 0 ? "passed" : check.exitCode === null ? "unverified" :
            `failed (${check.exitCode})`}: ${check.command}\nDirectory: ${check.directory}`),
      ]
      const detail = await context.ui.dialog.select({
        title: `${row.name.slice(0, -3)} · ${summary(row)}`,
        options: details.map((line, offset) => ({ title: line.replaceAll("\n", " "), value: offset })),
      })
      if (detail !== undefined) await context.ui.dialog.alert({ title: row.name, message: details[detail] })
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
