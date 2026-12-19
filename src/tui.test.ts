import { expect, mock, test } from "bun:test"
import { readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The panel must re-analyse when a session event arrives, and must ignore
// events for other sessions.

type Message = { id: string; role: string; parts: { type: string; text: string }[] }

const logFile = join(tmpdir(), "pitfalls-tui-test.log")
rmSync(logFile, { force: true })

const captured: { render?: (input: { sessionID: string }) => unknown } = {}
const stores = new Map<string, Record<string, unknown>>()
const calls: { text: string }[] = []
let messages: Message[] = []
let listener: ((event: unknown) => void) | undefined

const makeStore = (name: string, initial: Record<string, unknown>) => {
  const state = stores.get(name) ?? structuredClone(initial)
  stores.set(name, state)
  return [state, (mutate: (draft: Record<string, unknown>) => void) => (mutate(state), Promise.resolve())] as const
}

const context = {
  options: {},
  storage: {
    store: (name: string, options: { initial: Record<string, unknown> }) => makeStore(name, options.initial),
    memory: (name: string, options: { initial: Record<string, unknown> }) => makeStore(name, options.initial),
  },
  data: {
    listen: (handler: (event: unknown) => void) => {
      listener = handler
      return () => {
        listener = undefined
      }
    },
    session: {
      get: () => ({ location: { directory: "/tmp" } }),
      message: {
        list: () => messages,
        sync: async () => {},
        invalidate: () => {},
      },
    },
    location: { default: () => ({ directory: "/tmp" }) },
  },
  client: {
    rpc: () => ({
      settings: async () => ({ logging: true, logFile }),
      analyze: async (input: { text: string }) => {
        calls.push({ text: input.text })
        return {
          state: "ready",
          annotation: {
            messageID: "m",
            messageHash: "h",
            questionSetVersion: "pitfalls-v1",
            analyzedAt: 1,
            pitfalls: [],
            latencyMs: 1,
            checks: 12,
          },
        }
      },
    }),
  },
  ui: {
    slot: (config: { render: (input: { sessionID: string }) => unknown }) => {
      captured.render = config.render
      return () => {}
    },
    toast: {
      show: () => {},
    },
  },
  theme: { text: { base: "#fff", muted: "#888" } },
}

mock.module("@opencode/plugin/rpc", () => ({ Rpc: { define: (definition: unknown) => definition } }))
mock.module("@opencode/plugin/tui", () => ({
  Plugin: { define: (plugin: unknown) => plugin },
  usePlugin: () => context,
}))
mock.module("@opentui/solid/jsx-runtime", () => ({
  jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
}))

const tick = (ms = 50) => new Promise((done) => setTimeout(done, ms))
// The event handler debounces for 150 ms before analysing.
const eventTick = () => tick(400)

const emit = (type: string, sessionID: string) =>
  listener!({ details: { type, data: { sessionID } } })

test("re-analyses when a session event arrives", async () => {
  messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "implement" }] }]

  const module = await import("../dist/tui.js")
  const plugin = module.default as { setup: (ctx: unknown) => Promise<() => void> }
  const dispose = await plugin.setup(context)
  await tick()
  captured.render!({ sessionID: "ses_1" })
  await tick()

  expect(calls.map((call) => call.text)).toEqual(["implement"])
  expect(stores.get("pitfalls.state")?.phase).toBe("ready")

  messages = [{ id: "m2", role: "user", parts: [{ type: "text", text: "fix the login bug" }] }]
  emit("session.next.prompted", "ses_1")
  await eventTick()

  expect(calls.map((call) => call.text)).toEqual(["implement", "fix the login bug"])
  expect(readFileSync(logFile, "utf8")).toContain('"source":"event"')
  dispose()
})

test("ignores events for other sessions", async () => {
  messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "implement" }] }]

  const module = await import("../dist/tui.js")
  const plugin = module.default as { setup: (ctx: unknown) => Promise<() => void> }
  const dispose = await plugin.setup(context)
  await tick()
  captured.render!({ sessionID: "ses_1" })
  await tick()
  const before = calls.length

  emit("session.message.content.updated", "ses_other")
  await eventTick()

  expect(calls.length).toBe(before)
  dispose()
})

test("retries the settings call until the server answers", async () => {
  const secondLog = join(tmpdir(), "pitfalls-tui-test-2.log")
  rmSync(secondLog, { force: true })

  const analyze = context.client.rpc().analyze
  const originalRpc = context.client.rpc
  let attempts = 0
  context.client.rpc = () => ({
    analyze,
    settings: async () => {
      attempts += 1
      if (attempts === 1) throw { type: "rpc.unavailable", message: "RPC is unavailable: pitfalls" }
      return { logging: true, logFile: secondLog }
    },
  })

  const module = await import("../dist/tui.js")
  const plugin = module.default as { setup: (ctx: unknown) => Promise<() => void> }
  const dispose = await plugin.setup(context)
  await tick(1200)

  expect(attempts).toBeGreaterThan(1)
  expect(readFileSync(secondLog, "utf8")).toContain("settings applied")

  dispose()
  context.client.rpc = originalRpc
})

function nodeText(node: unknown): string {
  if (typeof node === "string") return node
  if (!node || typeof node !== "object") return ""
  if (Array.isArray(node)) return node.map(nodeText).join(" ")
  const element = node as { props?: Record<string, unknown> }
  try {
    return nodeText(element.props?.children)
  } catch {
    return ""
  }
}

function findHandler(node: unknown, label: string): (() => void) | undefined {
  if (!node || typeof node !== "object") return undefined
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findHandler(item, label)
      if (found) return found
    }
    return undefined
  }
  const element = node as { props?: Record<string, unknown> }
  if (typeof element.props?.onMouseDown === "function" && nodeText(node).includes(label)) {
    return element.props.onMouseDown as () => void
  }
  let children: unknown
  try {
    children = element.props?.children
  } catch {
    children = undefined
  }
  return findHandler(children, label)
}

test("triggers clarify with the last raised pitfalls from the sidebar", async () => {
  messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "fix the bug" }] }]
  const calls: unknown[] = []
  const originalRpc = context.client.rpc
  context.client.rpc = () => ({
    settings: async () => ({ logging: false, logFile: "" }),
    analyze: async () => ({
      state: "ready",
      annotation: {
        messageID: "m1",
        messageHash: "h",
        questionSetVersion: "pitfalls-v1",
        analyzedAt: 1,
        pitfalls: [{ id: "goal", label: "no clear goal", severity: "error", probability: 0.95 }],
        latencyMs: 1,
        checks: 12,
      },
    }),
    clarify: async (input: unknown) => {
      calls.push(input)
      return { state: "sent" }
    },
  }) as unknown as typeof context.client.rpc

  const module = await import("../dist/tui.js")
  const plugin = module.default as { setup: (ctx: unknown) => Promise<() => void> }
  const dispose = await plugin.setup(context)
  await tick()
  captured.render!({ sessionID: "ses_clarify" })
  await tick()

  const element = captured.render!({ sessionID: "ses_clarify" }) as { type: (props: unknown) => unknown; props: unknown }
  const tree = typeof element.type === "function" ? element.type(element.props) : element
  const handler = findHandler(tree, "Clarify")
  expect(handler).toBeDefined()
  handler!()
  await tick()

  expect(calls).toEqual([{ sessionID: "ses_clarify", pitfalls: [{ id: "goal", label: "no clear goal" }] }])
  dispose()
  context.client.rpc = originalRpc
})
