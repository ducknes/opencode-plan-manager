import { Command, Plugin, type MountedSession } from "@opencode/plugin/gui"
import { details, earlyPauseDetails, summary } from "./plan-view.ts"
import { type CleanupResult, type OutcomeEvent, Plans, type PlanRow, type StartResult } from "./rpc.ts"

export default Plugin.define({
  setup(ctx) {
    const toast = (description: string, variant: "default" | "success" | "error" = "default") =>
      ctx.toast.show({ title: "Plan Manager", description, variant })
    const unsubscribe = ctx.client.rpc(Plans).events.on("outcome", (event) => {
      const session = ctx.sessions.current()
      if (!session?.server.builtin || session.location?.directory !== event.location?.directory) return
      const data = event.data as { name: string; message: string; success: boolean }
      toast(`${data.name}: ${data.message}`, data.success ? "success" : "error")
    })

    let busy = false
    function command(id: string, title: string, run: (session: MountedSession) => Promise<void>) {
      ctx.add(Command, {
        id, title, group: "Plan Manager", slash: { name: id },
        async run() {
          if (busy) return
          busy = true
          try {
            const session = ctx.sessions.current()
            if (!session?.location) throw new Error("Open a session in the project to use Plan Manager.")
            if (!session.server.builtin) throw new Error("Open the project on the local Desktop server to use Plan Manager.")
            await run(session)
          } catch (error) {
            const description = error && typeof error === "object" && "message" in error &&
              typeof error.message === "string" ? error.message : String(error)
            toast(description, "error")
          } finally {
            busy = false
          }
        },
      })
    }

    async function select(session: MountedSession, title: string, mode: "browse" | "status" | "start") {
      const options = { location: session.location }
      const client = ctx.client.rpc(Plans)
      const model = ctx.screen.current()?.composer.model()
      const { plans } = await client.list({}, options) as { plans: PlanRow[] }
      const rows = plans.filter((row) => mode !== "status" || row.index || row.earlyPause || row.error)
      if (!rows.length) {
        await ctx.dialogs.alert({ title, description: mode === "status" ? "No implementations saved." : "No Markdown plans saved." })
        return
      }
      const row = await ctx.dialogs.select({
        title,
        options: rows.map((row) => ({
          title: row.name.slice(0, -3),
          value: row,
          description: [
            summary(row),
            row.index?.project ?? row.earlyPause?.project,
            row.index?.branch ?? row.earlyPause?.branch,
          ].filter(Boolean).join(" · "),
        })),
      })
      if (!row || ctx.signal.aborted) return

      if (mode === "browse") {
        const { content } = await client.read({ name: row.name }, options) as { content: string }
        await ctx.dialogs.alert({ title: row.name, description: content })
      } else if (row.error) {
        await ctx.dialogs.alert({ title: row.name, description: row.error })
      } else if (mode === "start") {
        const current = ctx.sessions.current()
        if (current?.visit !== session.visit || current.directory !== session.directory) {
          throw new Error("The active project changed. Run /implement again from the intended project.")
        }
        const result = await client.start({
          name: row.name,
          ...(model ? { model: { providerID: model.providerID, id: model.modelID, variant: model.variant } } : {}),
        }, options) as StartResult
        if (result.cleanupPending) {
          const files = result.remainingFiles?.length ? `\n\nRemaining files:\n${result.remainingFiles.join("\n")}` : ""
          const warning = result.suspicious ? `\n\nSafety warning: ${result.suspicious}` : ""
          if (result.suspicious || (result.retriesRemaining ?? 0) <= 0) {
            await ctx.dialogs.alert({ title: row.name, description: `${result.message}${warning}${files}` })
          } else {
            const retry = await ctx.dialogs.confirm({
              title: row.name,
              description: `${result.message}${files}\n\nRetry cleanup now?`,
            })
            if (retry) {
              const cleaned = await client.cleanup({ name: row.name }, options) as CleanupResult
              toast(cleaned.message, cleaned.cleaned ? "success" : "error")
            }
          }
          return
        }
        if (result.sessionID) ctx.tabs.open({ server: session.server.id, id: result.sessionID }, { focus: true })
        toast(result.message)
      } else if (row.index || row.earlyPause) {
        const lines = row.index ? details(row.index) : earlyPauseDetails(row.earlyPause!)
        const line = await ctx.dialogs.select({
          title: `${row.name.slice(0, -3)} · ${summary(row)}`,
          options: lines.map((line) => ({ title: line.replaceAll("\n", " "), value: line })),
        })
        if (line !== undefined) await ctx.dialogs.alert({ title: row.name, description: line })
      }
    }

    command("plans", "Browse saved plans", (session) => select(session, "Saved plans", "browse"))
    command("plan-status", "Inspect saved implementation progress",
      (session) => select(session, "Implementation progress", "status"))
    command("implement", "Implement or resume a plan", (session) => select(session, "Implement a saved plan", "start"))
    command("plan-pause", "Pause the current implementation", async (session) => {
      const result = await ctx.client.rpc(Plans).pause({ sessionID: session.id }, { location: session.location }) as { message: string }
      toast(result.message, "success")
    })
    return unsubscribe
  },
})
