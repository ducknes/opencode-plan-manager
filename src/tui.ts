import { Plugin } from "@opencode/plugin/tui"
import {
  type AutoCleanupSource, type CleanupResult, type DeleteConfirmResult, type DeletePrepareResult,
  type OutcomeEvent, Plans, type PlanRow, type SettingsSetResult, type SettingsState, type StartResult,
} from "./rpc.ts"
import { details, earlyPauseDetails, orderForImplement, summary } from "./plan-view.ts"
import { record } from "./store.ts"

function formatRemaining(files?: string[]) {
  return files?.length ? `Remaining files:\n${files.map((file) => `- ${file}`).join("\n")}` : ""
}

function sourceLabel(source: AutoCleanupSource) {
  if (source === "tui") return "TUI project choice"
  if (source === "config") return "opencode.json(c) config"
  return "default (false)"
}

function formatDeletePreview(preview: DeletePrepareResult) {
  const parts: string[] = [`Plan: ${preview.name}`]
  if (preview.files.length) {
    parts.push(`Files to delete:\n${preview.files.map((file) => `- ${file}`).join("\n")}`)
  }
  if (preview.planModified) {
    parts.push(
      "WARNING: The Markdown plan was modified after completion. " +
      "Confirming will permanently lose your subsequent edits as well as saved TODO progress and verification checks.",
    )
  } else if (preview.planPresent === false) {
    parts.push(
      "The Markdown plan is already absent. " +
      "Confirming will permanently delete only the remaining TODO index, removing saved tasks and verification checks.",
    )
  } else {
    parts.push("Confirming will permanently delete the Markdown plan, saved TODO progress, and verification checks.")
  }
  parts.push("Your OpenCode session, conversation history, and Build access will be preserved.")
  if (preview.mode === "cleanup") {
    parts.push(`Cleanup retries remaining: ${preview.retriesRemaining ?? 0}`)
    if (preview.lastError) parts.push(`Last cleanup error: ${preview.lastError}`)
  }
  return parts.join("\n\n")
}

function cleanupPromptMessage(info: {
  message: string
  warning?: string
  retriesRemaining?: number
  remainingFiles?: string[]
  suspicious?: string
}) {
  const parts = [info.message]
  if (info.warning) {
    parts.push(info.retriesRemaining === undefined && !info.suspicious
      ? `Warning: ${info.warning}`
      : `Cleanup error: ${info.warning}`)
  }
  if (info.suspicious) {
    parts.push(`Safety warning: ${info.suspicious}`)
    parts.push("Inspect the files manually before deleting anything; do not blindly remove unexpected files.")
  } else if (info.retriesRemaining !== undefined) {
    if (info.retriesRemaining > 0) {
      parts.push(`Retries remaining: ${info.retriesRemaining}`)
    } else {
      parts.push("Retry limit reached. Verify the remaining files and remove them manually if appropriate.")
    }
  }
  const files = formatRemaining(info.remainingFiles)
  if (files) parts.push(files)
  return parts.join("\n\n")
}

type TuiSetupContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

export function setupPlanManagerTui(context: TuiSetupContext) {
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
      if (info.suspicious || info.retriesRemaining === undefined || info.retriesRemaining <= 0) {
        await context.ui.dialog.alert({
          title: info.retriesRemaining === undefined && !info.suspicious ? `${name} · Status` : `${name} · Cleanup`,
          message: description,
        })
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
      if (data.settingsWarning) {
        toast(`${data.name}: ${data.settingsWarning}`, "warning")
      }
      if (data.cleanupWarning) {
        const retainedMetadataWarning = data.cleanupRetriesRemaining === undefined && !data.suspicious
        const bindingConflict = Boolean(data.suspicious) && data.cleanupWarning.startsWith("Session metadata update failed")
        void handlePendingCleanup(data.name, {
          message: bindingConflict
            ? "Implementation succeeded and files were kept, but session binding conflicted; Build access could not be confirmed."
            : retainedMetadataWarning
              ? "Implementation succeeded and the plan was kept as completed, but session metadata could not be updated."
              : "Implementation succeeded and Build is ready, but cleanup needs attention.",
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
      const filtered = response.plans.filter((row) => mode !== "status" || row.index || row.earlyPause || row.error)
      const plans = mode === "start" ? orderForImplement(filtered) : filtered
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

    async function openDeleteDialog() {
      const response = await client.list({}, options()) as { plans: PlanRow[] }
      const eligible = response.plans.filter(
        (row) => row.index?.status === "completed" || row.index?.status === "cleanup",
      )
      if (!eligible.length) {
        await context.ui.dialog.alert({
          title: "Delete a completed plan",
          message: "No completed plans or pending cleanups are available to delete.",
        })
        return
      }
      const selected = await context.ui.dialog.select({
        title: "Delete a completed plan",
        options: eligible.map((row) => ({
          title: row.name.slice(0, -3),
          value: row.name,
          description: [
            summary(row),
            row.index?.project,
            row.index?.branch,
          ].filter(Boolean).join(" · "),
        })),
        search: (query, items) => items.filter((item) =>
          `${item.title} ${item.description}`.toLowerCase().includes(query.trim().toLowerCase())),
      })
      if (selected === undefined) return
      const row = eligible.find((item) => item.name === selected)
      if (!row) return

      let preview = await client.deletePrepare({
        name: row.name,
        ...(row.index ? { expectedSessionID: row.index.lastSessionID, expectedPlanHash: row.index.planHash } : {}),
      }, options()) as DeletePrepareResult

      while (true) {
        if (preview.status === "already_removed") {
          await context.ui.dialog.alert({
            title: `${preview.name} · Delete`,
            message: `${preview.message}\n\nNo files remain to delete.`,
          })
          return
        }
        if (preview.status === "blocked") {
          const parts = [preview.message, formatRemaining(preview.files)].filter(Boolean)
          await context.ui.dialog.alert({
            title: `${preview.name} · Delete blocked`,
            message: parts.join("\n\n"),
          })
          return
        }
        const confirmed = await context.ui.dialog.confirm({
          title: `${preview.name} · Confirm delete`,
          message: formatDeletePreview(preview),
          label: { confirm: "Confirm delete", cancel: "Close" },
        })
        if (confirmed !== true) {
          if (preview.token) await client.deleteCancel({ token: preview.token }, options()).catch(() => {})
          return
        }
        const result = await client.deleteConfirm({ token: preview.token! }, options()) as DeleteConfirmResult
        if (result.status === "deleted") {
          toast(`${preview.name}: ${result.message}`, "success")
          return
        }
        if (result.status === "changed" && result.updatedPreview) {
          preview = result.updatedPreview
          continue
        }
        if (result.status === "already_removed") {
          await context.ui.dialog.alert({
            title: `${preview.name} · Delete`,
            message: `${result.message}\n\nNo files remain to delete.`,
          })
          return
        }
        const parts = [
          result.message,
          ...(result.suspicious ? [`Safety warning: ${result.suspicious}`] : []),
          ...(result.retriesRemaining !== undefined
            ? [result.retriesRemaining > 0
              ? `Retries remaining: ${result.retriesRemaining}`
              : "Retry limit reached. Verify the remaining files and remove them manually if appropriate."]
            : []),
          formatRemaining(result.remainingFiles),
        ].filter(Boolean)
        await context.ui.dialog.alert({
          title: result.status === "blocked" ? `${preview.name} · Delete blocked` : `${preview.name} · Delete`,
          message: parts.join("\n\n"),
        })
        return
      }
    }

    async function confirmEnableAutoCleanup(project: string) {
      return await context.ui.dialog.confirm({
        title: "Enable automatic cleanup?",
        message: [
          `Project: ${project}`,
          "Automatic cleanup will delete both the Markdown plan and the TODO index (including saved tasks and verification checks) after future successful implementations in this project without asking again.",
          "Existing completed plans and pending cleanups will not be modified.",
        ].join("\n\n"),
        label: { confirm: "Enable auto-cleanup", cancel: "Cancel" },
      })
    }

    async function reportSettingsError(err: unknown) {
      const errMsg = record(err) && typeof err.message === "string" ? err.message : String(err)
      try {
        const confirmed = await client.settingsGet({}, options()) as SettingsState
        await context.ui.dialog.alert({
          title: "Plan Manager Settings",
          message: [
            `Failed to update setting: ${errMsg}`,
            `Confirmed server state for ${confirmed.project}: autoCleanup=${confirmed.autoCleanup} (${sourceLabel(confirmed.source)}).`,
          ].join("\n\n"),
        })
      } catch {
        await context.ui.dialog.alert({
          title: "Plan Manager Settings",
          message: [
            `Failed to update setting: ${errMsg}`,
            "Current autoCleanup value is unknown (could not read settings from server).",
          ].join("\n\n"),
        })
      }
    }

    async function openSettingsDialog() {
      let settings: SettingsState
      try {
        settings = await client.settingsGet({}, options()) as SettingsState
      } catch (error) {
        const errMsg = record(error) && typeof error.message === "string" ? error.message : String(error)
        await context.ui.dialog.alert({
          title: "Plan Manager Settings",
          message: `Could not read project settings: ${errMsg}\n\nCurrent autoCleanup value is unknown.`,
        })
        return
      }
      const modeText = settings.autoCleanup
        ? "auto-cleanup ON (deletes Markdown & TODO index on success)"
        : "retain ON (keeps Markdown & TODO index on success)"
      const fallbackText = settings.fallbackSource === "config"
        ? `config (${settings.fallbackAutoCleanup ? "auto-cleanup ON" : "retain ON"})`
        : "default (retain ON / false)"

      const choice = await context.ui.dialog.select({
        title: `Plan Manager Settings · ${settings.project}`,
        placeholder: `${modeText} · Source: ${sourceLabel(settings.source)}`,
        options: [
          {
            title: settings.autoCleanup
              ? "Disable auto-cleanup (retain completed plans)"
              : "Enable auto-cleanup (delete on completion)",
            value: settings.autoCleanup ? ("disable" as const) : ("enable" as const),
            description: settings.autoCleanup
              ? "Keep Markdown and TODO index after successful completion"
              : "Automatically delete Markdown and TODO index after successful completion",
          },
          {
            title: "Use configuration",
            value: "reset" as const,
            description: `Remove TUI choice for this project and use ${fallbackText}`,
          },
          {
            title: "Close",
            value: "close" as const,
            description: `Current: autoCleanup=${settings.autoCleanup} (${sourceLabel(settings.source)})`,
          },
        ],
      })
      if (choice === undefined || choice === "close") return

      const willEnable = (choice === "enable" && !settings.autoCleanup) ||
        (choice === "reset" && !settings.autoCleanup && settings.fallbackAutoCleanup)
      if (willEnable) {
        const ok = await confirmEnableAutoCleanup(settings.project)
        if (ok !== true) return
      }

      let result: SettingsSetResult
      try {
        result = await client.settingsSet({
          mode: choice,
          expectedProject: settings.project,
          ...(willEnable ? { confirmEnable: true } : {}),
        }, options()) as SettingsSetResult
      } catch (error) {
        await reportSettingsError(error)
        return
      }

      if (result.needsConfirmation) {
        const ok = await confirmEnableAutoCleanup(result.settings.project)
        if (ok !== true) return
        try {
          result = await client.settingsSet({
            mode: choice,
            confirmEnable: true,
            expectedProject: result.settings.project,
          }, options()) as SettingsSetResult
        } catch (error) {
          await reportSettingsError(error)
          return
        }
      }

      if (result.updated) {
        const next = result.settings
        toast(
          `Project auto-cleanup ${next.autoCleanup ? "enabled" : "disabled"} (${sourceLabel(next.source)}).`,
          "success",
        )
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        command("implement", "Implement or resume a plan", () => select("Implement a saved plan", "start")),
        command("plans", "Browse saved plans", () => select("Saved plans", "browse")),
        command("plan-status", "Inspect saved implementation progress", () => select("Implementation progress", "status")),
        command("plan-delete", "Delete a completed plan", openDeleteDialog),
        command("plan-settings", "Configure Plan Manager settings", openSettingsDialog),
        command("plan-pause", "Pause the current implementation", async () => {
          const route = context.ui.router.current()
          if (route.type !== "session") throw new Error("Open the implementation session to pause it")
          const result = await client.pause({ sessionID: route.sessionID }, options()) as { message: string }
          toast(result.message, "success")
        }),
      ],
    }))
    return unsubscribe
}

export default Plugin.define({
  id: "local.plan-manager",
  setup: setupPlanManagerTui,
})
