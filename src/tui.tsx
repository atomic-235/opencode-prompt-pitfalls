import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"

import { fg, resolveColors, type Color } from "./colors"
import {
  TOTAL_CHECKS,
  classifyError,
  lastUserMessage,
  messageHash,
  messageText,
  readCache,
  writeCache,
  type CacheEntry,
  type Pitfall,
} from "./logic"
import { Pitfalls } from "./rpc"

// TUI part of the pitfalls sidebar: one `append` to `sidebar.content`, nothing
// else. No panel, command, keybind, toast, or message mutation.
//
// Practices borrowed from the existing sidebar plugins:
// - state lives in the slot-factory closure, because the host remounts the slot
//   on view switches and component signals would reset;
// - refresh comes from host events with a short debounce, not from re-running an
//   effect on every render;
// - every host read is guarded, and unresolved theme tokens simply omit `fg`;
// - one subdued line for loading and failure, one success-coloured line for
//   "no pitfalls", and rows as a coloured dot plus a truncated label.

const DEFAULTS = {
  model: "jev-latest",
  questionSetVersion: "pitfalls-v1",
  maxMessageTokens: 8000,
  timeoutMs: 10_000,
  cacheTtlMinutes: 1440,
  cacheMaxEntries: 200,
  maxChips: 6,
  logging: false,
  logFile: "",
}

const DEBOUNCE_MS = 150
const FALLBACK_POLL_MS = 2_000

// Logging is off unless the plugin is configured with `"logging": true`.
const log = { enabled: false, file: join(tmpdir(), "opencode-prompt-pitfalls.log") }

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

type AnalyzeResult = { state: string; reason?: string; annotation: { checks?: number } }

// The server answers `rpc.unavailable` while its plugin part is still loading
// for the location, and the host never retries (anomalyco/opencode#63280).
const RETRY_DELAYS_MS = [300, 700, 1500, 3000]

async function callWithRetry(call: () => Promise<AnalyzeResult>, signal: AbortSignal): Promise<AnalyzeResult> {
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

type Options = typeof DEFAULTS
type Phase = "nouser" | "loading" | "ready" | "failed"
type Rows = { pitfalls: Pitfall[]; checks: number }
type MessageLike = {
  id?: string
  role?: string
  type?: string
  text?: string
  parts?: readonly { type?: string; text?: string }[]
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
  const [phase, setPhase] = createSignal<Phase>("nouser")
  const [reason, setReason] = createSignal("unavailable")
  const [rows, setRows] = createSignal<Rows | null>(null)

  let sessionID = ""
  let mounted = false
  let currentKey = ""
  let pendingKey = ""
  let lastSynced = ""
  let inFlight: AbortController | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined

  const syncMessages = () => {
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

  const analyze = async (): Promise<void> => {
    if (!mounted) return
    if (!sessionID) {
      currentKey = ""
      setRows(null)
      setPhase("nouser")
      return
    }

    let messages: MessageLike[] = []
    try {
      messages = (context.data.session.message.list(sessionID) ?? []) as MessageLike[]
    } catch {
      messages = []
    }

    const last = lastUserMessage(messages)
    const text = messageText(last)
    const hash = messageHash(text, options.questionSetVersion)
    const messageID = last?.id ?? hash
    const key = `${sessionID}\u0000${messageID}\u0000${hash}`

    if (key !== currentKey) {
      currentKey = key
      pendingKey = ""
      inFlight?.abort()
      inFlight = undefined
      setRows(null)
    }

    if (!last || text.trim().length === 0) {
      setPhase("nouser")
      syncMessages()
      return
    }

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
      setRows({ pitfalls: cached.pitfalls, checks: cached.checks })
      setPhase("ready")
      return
    }

    if (pendingKey === key) return

    pendingKey = key
    const controller = new AbortController()
    inFlight = controller
    const timer = setTimeout(() => controller.abort(), options.timeoutMs)
    setPhase("loading")

    const input = {
      messageID,
      text,
      model: options.model,
      questionSetVersion: options.questionSetVersion,
      maxTokens: options.maxMessageTokens,
      timeoutMs: options.timeoutMs,
    }

    // An RPC domain is only reachable for its location; without it the server
    // answers `rpc.unavailable` (anomalyco/opencode#58438).
    const location = (() => {
      try {
        const candidates = [context.data.session.get(sessionID)?.location, context.location, context.data.location.default()]
        for (const candidate of candidates) {
          const directory = (candidate as { directory?: unknown } | undefined)?.directory
          if (typeof directory === "string" && directory.length > 0) return { directory }
        }
      } catch {
        // no location to send; the call may still resolve on the server side
      }
      return undefined
    })()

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
        setReason(result.reason ?? "unavailable")
        setPhase("failed")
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

      setRows({ pitfalls: annotation.pitfalls, checks: annotation.checks })
      setPhase("ready")
    } catch (error) {
      trace("rpc error", error)
      if (inFlight !== controller) return
      setReason(reasonOf(error))
      setPhase("failed")
    } finally {
      clearTimeout(timer)
      if (inFlight === controller) {
        inFlight = undefined
        pendingKey = ""
      }
    }
  }

  const schedule = () => {
    if (debounce) clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = undefined
      void analyze()
    }, DEBOUNCE_MS)
  }

  const onEvent = (event: { data?: { sessionID?: string } }) => {
    const id = event?.data?.sessionID
    if (typeof id === "string" && id !== sessionID) return
    schedule()
  }

  let subscribed = false
  try {
    context.data.on("session.message.content.updated", onEvent)
    context.data.on("session.status", onEvent)
    subscribed = true
  } catch {
    subscribed = false
  }
  trace("controller ready", {
    subscribed,
    clientKeys: Object.keys((context.client ?? {}) as Record<string, unknown>),
    rpc: typeof (context.client as { rpc?: unknown } | undefined)?.rpc,
  })
  const poll = subscribed ? undefined : setInterval(() => void analyze(), FALLBACK_POLL_MS)

  return {
    phase,
    reason,
    rows,
    view,
    maxChips: options.maxChips,
    toggle() {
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
    mount(id: string) {
      if (id !== sessionID) {
        sessionID = id
        lastSynced = ""
      }
      mounted = true
      trace("mount", { sessionID: id })
      void analyze()
    },
    unmount() {
      mounted = false
      if (debounce) clearTimeout(debounce)
      inFlight?.abort()
      inFlight = undefined
      pendingKey = ""
    },
    dispose() {
      if (poll) clearInterval(poll)
    },
  }
}

type Controller = ReturnType<typeof createController>

function Section(props: { controller: Controller; sessionID: string }) {
  const context = usePlugin()
  const colors = createMemo(() => resolveColors(context.theme))
  const dot = (severity: Pitfall["severity"]): Color =>
    severity === "error" ? colors().error : severity === "warn" ? colors().warning : colors().muted

  createEffect(() => props.controller.mount(props.sessionID))
  onCleanup(() => props.controller.unmount())

  const shown = createMemo(() => (props.controller.rows()?.pitfalls ?? []).slice(0, props.controller.maxChips))
  const hidden = createMemo(() => {
    const all = props.controller.rows()?.pitfalls.length ?? 0
    return Math.max(0, all - shown().length)
  })

  return (
    <box flexDirection="column">
      <box flexDirection="row" gap={1} onMouseDown={() => props.controller.toggle()}>
        <text flexShrink={0} {...fg(colors().muted)}>
          {props.controller.view.open ? "▼" : "▶"}
        </text>
        <text {...fg(colors().text)}>
          <b>Pitfalls</b>
        </text>
        <Show when={!props.controller.view.open && (props.controller.rows()?.pitfalls.length ?? 0) > 0}>
          <text {...fg(colors().muted)}>({props.controller.rows()?.pitfalls.length})</text>
        </Show>
      </box>
      <Show when={props.controller.view.open}>
        <box flexDirection="column">
          <Show when={props.controller.phase() === "nouser"}>
            <text {...fg(colors().muted)}>No message</text>
          </Show>
          <Show when={props.controller.phase() === "loading"}>
            <text {...fg(colors().muted)}>Analyzing…</text>
          </Show>
          <Show when={props.controller.phase() === "failed"}>
            <text {...fg(colors().muted)}>{props.controller.reason()}</text>
          </Show>
          <Show
            when={props.controller.phase() === "ready" && (props.controller.rows()?.pitfalls.length ?? 0) === 0}
          >
            <text {...fg(colors().success)}>No pitfalls</text>
          </Show>
          <For each={shown()}>
            {(pitfall) => (
              <box flexDirection="row" gap={1}>
                <text flexShrink={0} {...fg(dot(pitfall.severity))}>
                  •
                </text>
                <text {...fg(colors().text)} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
                  {pitfall.label}
                </text>
              </box>
            )}
          </For>
          <Show when={hidden() > 0}>
            <text {...fg(colors().muted)}>{hidden()} more</text>
          </Show>
          <Show
            when={
              props.controller.phase() === "ready" &&
              (props.controller.rows()?.checks ?? TOTAL_CHECKS) < TOTAL_CHECKS
            }
          >
            <text {...fg(colors().muted)}>
              {props.controller.rows()?.checks}/{TOTAL_CHECKS} checks
            </text>
          </Show>
        </box>
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "opencode.prompt-pitfalls.tui",
  setup(context) {
    const controller = createController(context)
    const slot = context.ui.slot({
      append: "sidebar.content",
      render: ({ sessionID }) => <Section controller={controller} sessionID={sessionID} />,
    })
    return () => {
      controller.dispose()
      slot()
    }
  },
})
