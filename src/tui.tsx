import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { fg, resolveColors, type Color } from "./colors"
import {
  TOTAL_CHECKS,
  buildContext,
  classifyError,
  lastUserMessage,
  messageHash,
  readCache,
  writeCache,
  type CacheEntry,
  type Pitfall,
} from "./logic"
import { Pitfalls } from "./rpc"

// TUI part of the pitfalls sidebar: one `append` to `sidebar.content`, plus
// the manual Clarify action that calls the server RPC. The host owns forms; the
// TUI part has no panel, command, keybind, or message mutation.
//
// This file deliberately imports no `solid-js`. A package-installed plugin that
// brings its own Solid instance renders once and never updates, so every piece
// of state lives in the host's stores (`storage.store` / `storage.memory`) and
// the elements read those stores through getters, which the host renderer
// tracks. Events and the analysis loop are plain async code.
//
// Other borrowed practices: one subdued line for loading and failure, a
// success-coloured line for "no pitfalls", a coloured dot plus a truncated
// label per row, and a collapsible header like the built-in MCP section.

const DEFAULTS = {
  model: "jev-latest",
  questionSetVersion: "pitfalls-v1",
  maxMessageTokens: 8000,
  contextMessages: 5,
  timeoutMs: 10_000,
  cacheTtlMinutes: 1440,
  cacheMaxEntries: 200,
  maxChips: 6,
  logging: false,
  logFile: "",
}

const DEBOUNCE_MS = 150
const RETRY_DELAYS_MS = [300, 700, 1500, 3000]

// Logging is off unless the plugin is configured with `"logging": true`.
const log = { enabled: false, file: join(tmpdir(), "opencode-prompt-pitfalls.log") }

type Options = typeof DEFAULTS
type Phase = "nouser" | "loading" | "ready" | "failed"
type Rows = { pitfalls: Pitfall[]; checks: number }
type State = { phase: Phase; reason: string; rows: Rows | null }
type MessageLike = {
  id?: string
  role?: string
  type?: string
  text?: string
  parts?: readonly { type?: string; text?: string }[]
}
type AnalyzeResult = { state: string; reason?: string; annotation: { checks?: number } }

function describe(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ""}`
  try {
    return JSON.stringify(value, (_key, item) => {
      if (item instanceof Error) return { name: item.name, message: item.message, stack: item.stack }
      if (typeof item === "function") return `[function ${item.name}]`
      if (typeof item === "object" && item !== null && "aborted" in item) return "[signal]"
      return item
    })
  } catch {
    return String(value)
  }
}

function trace(message: string, detail?: unknown): void {
  if (!log.enabled) return
  try {
    appendFileSync(
      log.file,
      `${new Date().toISOString()} ${message}${detail === undefined ? "" : ` ${describe(detail)}`}\n`,
    )
  } catch {
    // diagnostics are optional
  }
}

/** RPC errors arrive as plain `{ type, message }` objects, not `Error`s. */
function reasonOf(error: unknown): string {
  if (error && typeof error === "object") {
    const shape = error as { type?: unknown; message?: unknown }
    if (typeof shape.message === "string" && shape.message.length > 0) {
      return typeof shape.type === "string" ? `${shape.type}: ${shape.message}` : shape.message
    }
  }
  return classifyError(error)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}

function readOptions(raw: Record<string, unknown>): Options {
  const options = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS) as (keyof Options)[]) {
    const value = raw[key]
    if (typeof value === typeof DEFAULTS[key]) (options as Record<string, unknown>)[key] = value
  }
  return options
}

function createController(context: Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]) {
  const options = readOptions((context.options ?? {}) as Record<string, unknown>)
  const ttlMs = options.cacheTtlMinutes * 60_000

  log.enabled = options.logging === true
  if (options.logFile.length > 0) log.file = options.logFile

  const [cache, updateCache] = context.storage.store("pitfalls.cache", {
    initial: { entries: {} as Record<string, CacheEntry> },
  })
  const [view, updateView] = context.storage.store("pitfalls.view", { initial: { open: true } })
  const [state, updateState] = context.storage.memory("pitfalls.state", {
    initial: { phase: "nouser", reason: "unavailable", rows: null } as State,
  })

  let sessionID = ""
  let currentKey = ""
  let pendingKey = ""
  let lastSynced = ""
  let inFlight: AbortController | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  let clarifyRunning = false

  const set = (patch: Partial<State>): void => {
    try {
      void Promise.resolve(
        updateState((draft) => {
          Object.assign(draft, patch)
        }),
      ).catch(() => {})
    } catch {
      // a failed state write leaves the previous frame on screen
    }
  }

  const syncMessages = (): void => {
    if (lastSynced === sessionID) return
    lastSynced = sessionID
    try {
      void context.data.session.message
        .sync(sessionID)
        .then(() => context.data.session.message.invalidate(sessionID))
        .catch(() => {})
    } catch {
      // the host data layer is not ready; the next event retries
    }
  }

  // The server answers `rpc.unavailable` while its plugin part is still loading
  // for the location, and the host never retries (anomalyco/opencode#63280).
  const callWithRetry = async <T,>(call: () => Promise<T>, signal: AbortSignal): Promise<T> => {
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await call()
      } catch (error) {
        const type = (error as { type?: unknown } | null)?.type
        trace("rpc attempt failed", { attempt: attempt + 1, error })
        if (type !== "rpc.unavailable" || attempt === RETRY_DELAYS_MS.length) throw error
        await sleep(RETRY_DELAYS_MS[attempt], signal)
        if (signal.aborted) throw error
      }
    }
    throw new Error("unreachable")
  }

  let settingsApplied = false

  // The TUI part does not receive plugin options, so the logging toggle is read
  // from the server part through the RPC. At startup the server plugin may not
  // be registered yet, so this retries and is re-attempted on later triggers.
  const applySettings = async (): Promise<void> => {
    if (settingsApplied) return
    try {
      const result = await callWithRetry(
        () =>
          context.client.rpc(Pitfalls).settings({}) as Promise<{
            logging?: unknown
            logFile?: unknown
          }>,
        new AbortController().signal,
      )
      if (typeof result?.logging === "boolean") log.enabled = result.logging
      if (typeof result?.logFile === "string" && result.logFile.length > 0) log.file = result.logFile
      settingsApplied = true
      trace("settings applied", { logging: log.enabled, file: log.file })
    } catch (error) {
      trace("settings unavailable", error)
    }
  }

  const sessionLocation = () => {
    try {
      const candidates = [
        context.data.session.get(sessionID)?.location,
        context.location,
        context.data.location.default(),
      ]
      for (const candidate of candidates) {
        const directory = (candidate as { directory?: unknown } | undefined)?.directory
        if (typeof directory === "string" && directory.length > 0) return { directory }
      }
    } catch {
      // no location to send; the call may still resolve on the server side
    }
    return undefined
  }

  const notify = (message: string, variant: "info" | "warning" = "info"): void => {
    try {
      context.ui.toast?.show({ message, variant })
    } catch {
      // a missing toast surface must not break the action
    }
  }

  const analyze = async (source: "mount" | "event"): Promise<void> => {
    if (!settingsApplied) void applySettings()
    if (!sessionID) {
      currentKey = ""
      set({ phase: "nouser", rows: null })
      return
    }

    let messages: MessageLike[] = []
    try {
      messages = (context.data.session.message.list(sessionID) ?? []) as MessageLike[]
    } catch {
      messages = []
    }

    const last = lastUserMessage(messages)
    const text = buildContext(messages, {
      history: options.contextMessages,
      maxTokens: options.maxMessageTokens,
    }).text
    const hash = messageHash(text, options.questionSetVersion)
    const messageID = last?.id ?? hash
    const key = `${sessionID}\u0000${messageID}\u0000${hash}`

    const changed = key !== currentKey
    if (changed) {
      trace("new message", { source, messageID })
      currentKey = key
      pendingKey = ""
      inFlight?.abort()
      inFlight = undefined
      set({ rows: null })
    }

    if (!last || text.trim().length === 0) {
      set({ phase: "nouser" })
      syncMessages()
      return
    }

    // Nothing new to do while an analysis for this message is running or done.
    if (!changed && pendingKey !== key && state.phase !== "failed") return

    let cached: CacheEntry | null = null
    try {
      cached = readCache(cache.entries, {
        messageID,
        hash,
        version: options.questionSetVersion,
        now: Date.now(),
        ttlMs,
      })
    } catch {
      cached = null
    }
    if (cached) {
      set({ phase: "ready", rows: { pitfalls: cached.pitfalls, checks: cached.checks } })
      return
    }

    if (pendingKey === key) return

    pendingKey = key
    const controller = new AbortController()
    inFlight = controller
    const timer = setTimeout(() => controller.abort(), options.timeoutMs)
    set({ phase: "loading" })

    // An RPC domain is only reachable for its location (anomalyco/opencode#58438).
    const location = sessionLocation()

    const input = {
      messageID,
      text,
      model: options.model,
      questionSetVersion: options.questionSetVersion,
      maxTokens: options.maxMessageTokens,
      timeoutMs: options.timeoutMs,
    }
    trace("rpc call", { sessionID, input, location })

    try {
      const result = await callWithRetry(
        () =>
          context.client.rpc(Pitfalls).analyze(input, {
            signal: controller.signal,
            location,
          }) as Promise<AnalyzeResult>,
        controller.signal,
      )
      trace("rpc ok", { state: result.state, reason: result.reason, checks: result.annotation?.checks })

      if (inFlight !== controller) return

      if (result.state === "skipped" || result.state === "error") {
        set({ phase: "failed", reason: result.reason ?? "unavailable" })
        return
      }

      const annotation = result.annotation as unknown as CacheEntry
      try {
        void Promise.resolve(
          updateCache((draft) => {
            draft.entries = writeCache(draft.entries, annotation, {
              now: Date.now(),
              ttlMs,
              maxEntries: options.cacheMaxEntries,
            })
          }),
        ).catch(() => {})
      } catch {
        // a failed cache write only costs a re-analysis next time
      }

      set({ phase: "ready", rows: { pitfalls: annotation.pitfalls, checks: annotation.checks } })
    } catch (error) {
      trace("rpc error", error)
      if (inFlight !== controller) return
      set({ phase: "failed", reason: reasonOf(error) })
    } finally {
      clearTimeout(timer)
      if (inFlight === controller) {
        inFlight = undefined
        pendingKey = ""
      }
    }
  }

  const schedule = (): void => {
    if (debounce) clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = undefined
      void analyze("event")
    }, DEBOUNCE_MS)
  }

  // OpenCode 2 events carry their session id in several shapes depending on the
  // event family, and per-name subscriptions stop updating when the host
  // renames an event, so every event is read and filtered by session id.
  const eventSessionID = (event: unknown): string | undefined => {
    if (typeof event !== "object" || event === null) return undefined
    const record = event as Record<string, unknown>
    const data =
      typeof record.data === "object" && record.data !== null
        ? (record.data as Record<string, unknown>)
        : record
    for (const key of ["sessionID", "sessionId", "id"]) {
      if (typeof data[key] === "string") return data[key] as string
    }
    const info = data.info
    if (typeof info === "object" && info !== null) {
      const nested = info as Record<string, unknown>
      if (typeof nested.sessionID === "string") return nested.sessionID
      if (typeof nested.id === "string") return nested.id
    }
    return undefined
  }

  const seenTypes = new Set<string>()
  let stopListening: (() => void) | undefined
  let listening = false
  try {
    stopListening = context.data.listen((event: { details?: unknown }) => {
      const details = event?.details ?? event
      const type = (details as { type?: unknown } | undefined)?.type
      if (typeof type === "string" && !seenTypes.has(type)) {
        seenTypes.add(type)
        trace("event type", { type })
      }
      const id = eventSessionID(details)
      if (!id || id !== sessionID) return
      trace("event", { type })
      schedule()
    })
    listening = true
  } catch (error) {
    trace("event listen failed", error)
  }
  trace("controller ready", { listening })
  void applySettings()

  return {
    state,
    view,
    maxChips: options.maxChips,
    toggle(): void {
      try {
        void Promise.resolve(
          updateView((draft) => {
            draft.open = !draft.open
          }),
        ).catch(() => {})
      } catch {
        // a failed write only loses the collapse state
      }
    },
    clarify(): void {
      if (!sessionID || clarifyRunning) return
      const pitfalls = state.rows?.pitfalls ?? []
      if (pitfalls.length === 0) return
      clarifyRunning = true
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), options.timeoutMs)
      const input = {
        sessionID,
        pitfalls: pitfalls.map((pitfall) => ({ id: pitfall.id, label: pitfall.label })),
      }
      const location = sessionLocation()
      trace("clarify rpc call", { sessionID, input, location })
      void callWithRetry(
        () =>
          context.client.rpc(Pitfalls).clarify(input, {
            signal: controller.signal,
            location,
          }) as Promise<{ state?: unknown; reason?: unknown }>,
        controller.signal,
      )
        .then((result) => {
          trace("clarify rpc ok", result)
          if (result?.state === "clean") notify("No pitfalls to clarify")
          else if (result?.state === "skipped") notify("Clarify skipped: secrets redacted", "warning")
          else if (result?.state === "error") notify(`Clarify failed: ${String(result.reason ?? "error")}`, "warning")
        })
        .catch((error) => {
          trace("clarify rpc error", error)
          notify(`Clarify failed: ${reasonOf(error)}`, "warning")
        })
        .finally(() => {
          clearTimeout(timer)
          clarifyRunning = false
        })
    },
    mount(id: string): void {
      if (id === sessionID) return
      sessionID = id
      lastSynced = ""
      trace("mount", { sessionID: id })
      void analyze("mount")
    },
    dispose(): void {
      if (debounce) clearTimeout(debounce)
      stopListening?.()
      inFlight?.abort()
      inFlight = undefined
      pendingKey = ""
    },
  }
}

type Controller = ReturnType<typeof createController>

// Elements are built by hand with a `children` getter: a compiled JSX child is
// evaluated once, and only a getter is re-read by the host renderer.
const h = (type: string, props: Record<string, unknown>, children?: () => unknown): unknown =>
  (jsx as unknown as (type: string, props: Record<string, unknown>) => unknown)(
    type,
    children
      ? {
          ...props,
          get children() {
            return children()
          },
        }
      : props,
  )

function Section(props: { controller: Controller }) {
  const context = usePlugin()
  const controller = props.controller
  const colors = () => resolveColors(context.theme)
  const dot = (severity: Pitfall["severity"]): Color =>
    severity === "error" ? colors().error : severity === "warn" ? colors().warning : colors().muted

  const header = () => {
    const palette = colors()
    const parts: unknown[] = [
      h("text", { flexShrink: 0, ...fg(palette.muted) }, () => (controller.view.open ? "▼" : "▶")),
      h("text", { ...fg(palette.text) }, () => "Pitfalls"),
    ]
    if (!controller.view.open) {
      parts.push(
        h("text", { ...fg(palette.muted) }, () => `(${controller.state.rows?.pitfalls.length ?? 0})`),
      )
    }
    return parts
  }

  const body = () => {
    if (!controller.view.open) return []

    const { phase, reason, rows } = controller.state
    const palette = colors()

    if (phase === "nouser") return [h("text", { ...fg(palette.muted) }, () => "No message")]
    if (phase === "loading") return [h("text", { ...fg(palette.muted) }, () => "Analyzing…")]
    if (phase === "failed") return [h("text", { ...fg(palette.muted) }, () => reason)]

    const pitfalls = rows?.pitfalls ?? []
    const out: unknown[] = []
    if (pitfalls.length === 0) out.push(h("text", { ...fg(palette.success) }, () => "No pitfalls"))

    for (const pitfall of pitfalls.slice(0, controller.maxChips)) {
      out.push(
        h("box", { flexDirection: "row", gap: 1 }, () => [
          h("text", { flexShrink: 0, ...fg(dot(pitfall.severity)) }, () => "•"),
          h(
            "text",
            { ...fg(palette.text), wrapMode: "none", truncate: true, flexGrow: 1, flexShrink: 1, minWidth: 0 },
            () => pitfall.label,
          ),
        ]),
      )
    }

    if (pitfalls.length > 0) {
      out.push(
        h("box", { flexDirection: "row", gap: 1, onMouseDown: () => controller.clarify() }, () => [
          h("text", { ...fg(palette.muted) }, () => "Clarify…"),
        ]),
      )
    }

    if (pitfalls.length > controller.maxChips) {
      out.push(
        h("text", { ...fg(palette.muted) }, () => `${pitfalls.length - controller.maxChips} more`),
      )
    }
    if ((rows?.checks ?? TOTAL_CHECKS) < TOTAL_CHECKS) {
      out.push(h("text", { ...fg(palette.muted) }, () => `${rows?.checks}/${TOTAL_CHECKS} checks`))
    }
    return out
  }

  return h("box", { flexDirection: "column" }, () => [
    h("box", { flexDirection: "row", gap: 1, onMouseDown: () => controller.toggle() }, header),
    h("box", { flexDirection: "column" }, body),
  ])
}

export default Plugin.define({
  id: "opencode.prompt-pitfalls.tui",
  setup(context) {
    const controller = createController(context)
    const slot = context.ui.slot({
      append: "sidebar.content",
      render: ({ sessionID }) => {
        controller.mount(sessionID)
        return <Section controller={controller} />
      },
    })
    return () => {
      controller.dispose()
      slot()
    }
  },
})
