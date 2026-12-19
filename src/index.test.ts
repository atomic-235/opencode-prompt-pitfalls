import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"

mock.module("@opencode/plugin", () => ({ Plugin: { define: (plugin: unknown) => plugin } }))
mock.module("@opencode/plugin/rpc", () => ({ Rpc: { define: (definition: unknown) => definition } }))

const { default: plugin } = await import("./index")

type Analyze = (input: unknown) => Promise<{
  state: string
  reason?: string
  annotation: { pitfalls: { id: string; label: string }[]; checks: number; truncated?: boolean }
}>

type Clarify = (input: unknown) => Promise<{ state: string; reason?: string }>

type Decisions = (input: unknown) => Promise<{ answers: unknown }>

type Command = {
  name: string
  description?: string
  execute: (input: {
    sessionID: string
    prompt: Record<string, unknown> & { text?: string }
    delivery: "steer" | "queue"
  }) => Promise<void>
}

type Message = { id?: string; type?: string; role?: string; text?: string; parts?: { type?: string; text?: string }[] }

type Harness = {
  analyze: Analyze
  clarify: Clarify
  settings: () => Promise<{ logging: boolean; logFile: string }>
  commands: Record<string, Command>
  prompts: Record<string, unknown>[]
  contextCalls: { sessionID: string }[]
  decisionCalls: unknown[]
}

const cleanups: (() => void | Promise<void>)[] = []

const answers = {
  goal: { type: "noul", noul: 0.1 },
  assumptions: { type: "noul", noul: 0.9 },
  deliverable: { type: "choice", choice: "none", confidence: 0.9 },
}

const cleanAnswers = {
  goal: { type: "noul", noul: 0.9 },
  assumptions: { type: "noul", noul: 0.1 },
  deliverable: { type: "choice", choice: "list", confidence: 0.9 },
}

async function load(
  options: Record<string, unknown>,
  decisions?: Decisions,
  extra: { messages?: Message[] } = {},
): Promise<Harness> {
  let analyze: Analyze | undefined
  let clarify: Clarify | undefined
  let settings: (() => Promise<{ logging: boolean; logFile: string }>) | undefined
  const commands: Record<string, Command> = {}
  const prompts: Record<string, unknown>[] = []
  const contextCalls: { sessionID: string }[] = []
  const decisionCalls: unknown[] = []
  const ctx = {
    options,
    rpc: {
      register: async (
        _contract: unknown,
        handlers: Record<string, Analyze> & {
          settings?: () => Promise<{ logging: boolean; logFile: string }>
          clarify?: Clarify
        },
      ) => {
        analyze = handlers.analyze
        settings = handlers.settings
        clarify = handlers.clarify
      },
    },
    experimental: {
      generate: {
        decisions: async (input: unknown) => {
          decisionCalls.push(input)
          return decisions ? decisions(input) : { answers: [] }
        },
      },
    },
    command: {
      transform: async (callback: (editor: { add: (definition: Command) => void }) => void) => {
        callback({ add: (definition) => (commands[definition.name] = definition) })
      },
    },
    session: {
      context: async (input: { sessionID: string }) => {
        contextCalls.push(input)
        return extra.messages ?? []
      },
      prompt: async (input: Record<string, unknown>) => {
        prompts.push(input)
      },
    },
  }
  const cleanup = await (plugin as { setup: (ctx: unknown) => Promise<(() => void) | void> }).setup(ctx)
  cleanups.push(() => {
    if (typeof cleanup === "function") return cleanup()
  })
  if (!analyze || !settings || !clarify) throw new Error("analyze, clarify and settings were not registered")
  return { analyze, clarify, settings, commands, prompts, contextCalls, decisionCalls }
}

const originalFetch = globalThis.fetch
const originalEnv = { ...process.env }

function stubFetch(impl: (url: string, init: RequestInit) => Response): { calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = []
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init })
    return impl(String(url), init)
  }) as typeof fetch
  return { calls }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

beforeEach(() => {
  process.env.VENICE_API_KEY = "venice-test-key"
  process.env.TYPESAFE_API_KEY = "typesafe-test-key"
})

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  globalThis.fetch = originalFetch
  process.env = { ...originalEnv }
})

describe("backends", () => {
  test("rejects an unknown backend without calling out", async () => {
    const fetchStub = stubFetch(() => json({}, 500))
    const { analyze } = await load({ backend: "nope" })
    const result = await analyze({ messageID: "m1", text: "implement" })
    expect(result.state).toBe("error")
    expect(result.reason).toContain("unknown backend")
    expect(fetchStub.calls).toHaveLength(0)
  })

  test("posts the twelve questions to the Venice endpoint with the key", async () => {
    const fetchStub = stubFetch(() => json({ answers, usage: { input_tokens: 10, output_tokens: 2 } }))
    const { analyze } = await load({ backend: "venice" })
    const result = await analyze({ messageID: "m1", text: "implement" })

    expect(fetchStub.calls).toHaveLength(1)
    expect(fetchStub.calls[0].url).toBe("https://api.venice.ai/api/v1/decisions")
    expect(fetchStub.calls[0].init.method).toBe("POST")
    expect((fetchStub.calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer venice-test-key")

    const body = JSON.parse(String(fetchStub.calls[0].init.body))
    expect(body.model).toBe("jev-latest")
    expect(body.state).toBe("implement")
    expect(Object.keys(body.questions)).toHaveLength(12)

    expect(result.state).toBe("partial")
    expect(result.annotation.checks).toBe(3)
    expect(result.annotation.pitfalls.map((p) => p.id).sort()).toEqual(["assumptions", "deliverable", "goal"])
  })

  test("uses the TypeSafe endpoint and its own key", async () => {
    const fetchStub = stubFetch(() => json({ answers }))
    const { analyze } = await load({ backend: "typesafe" })
    const result = await analyze({ messageID: "m1", text: "implement" })
    expect(fetchStub.calls[0].url).toBe("https://api.typesafe.ai/v1/systemone")
    expect((fetchStub.calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer typesafe-test-key")
    expect("usage" in result.annotation).toBe(false)
  })

  test("honours a baseURL override", async () => {
    const fetchStub = stubFetch(() => json({ answers }))
    const { analyze } = await load({ backend: "venice", baseURL: "http://127.0.0.1:8788/decisions" })
    await analyze({ messageID: "m1", text: "implement" })
    expect(fetchStub.calls[0].url).toBe("http://127.0.0.1:8788/decisions")
  })

  test("uses the in-process decisions API for the opencode backend", async () => {
    const fetchStub = stubFetch(() => json({}, 500))
    const seen: unknown[] = []
    const { analyze } = await load(
      { backend: "opencode" },
      async (input) => {
        seen.push(input)
        return {
          answers: [
            { name: "goal", type: "predicate", probability: 0.1 },
            { name: "deliverable", type: "choice", choice: "none", confidence: 0.9 },
          ],
        }
      },
    )
    const result = await analyze({ messageID: "m1", text: "implement" })

    expect(fetchStub.calls).toHaveLength(0)
    expect((seen[0] as { model: { providerID: string; id: string } }).model).toEqual({
      providerID: "opencode",
      id: "jev-1.13",
    })
    expect(result.state).toBe("partial")
    expect(result.annotation.pitfalls.map((p) => p.id).sort()).toEqual(["deliverable", "goal"])
  })
})

describe("settings", () => {
  test("reports the logging options for the TUI part", async () => {
    const { settings } = await load({ backend: "venice", logging: true, logFile: "/tmp/pitfalls.log" })
    expect(await settings()).toEqual({ logging: true, logFile: "/tmp/pitfalls.log" })
  })

  test("defaults to logging off", async () => {
    const { settings } = await load({ backend: "venice" })
    expect(await settings()).toEqual({ logging: false, logFile: "" })
  })
})

describe("failures", () => {
  test("maps a non-2xx response to the status reason", async () => {
    stubFetch(() => json({}, 429))
    const { analyze } = await load({ backend: "venice" })
    const result = await analyze({ messageID: "m1", text: "implement" })
    expect(result.state).toBe("error")
    expect(result.reason).toBe("rate limited")
  })

  test("reports unauthorized when the key is missing", async () => {
    delete process.env.VENICE_API_KEY
    const fetchStub = stubFetch(() => json({ answers }))
    const { analyze } = await load({ backend: "venice" })
    const result = await analyze({ messageID: "m1", text: "implement" })
    expect(result.state).toBe("error")
    expect(result.reason).toBe("unauthorized")
    expect(fetchStub.calls).toHaveLength(0)
  })

  test("skips the remote call when the text looks like a secret", async () => {
    const fetchStub = stubFetch(() => json({ answers }))
    const { analyze } = await load({ backend: "venice" })
    const result = await analyze({ messageID: "m1", text: "use sk-abcdefghijklmnopqrstuvwxyz" })
    expect(result.state).toBe("skipped")
    expect(fetchStub.calls).toHaveLength(0)
  })

  test("reports unavailable when no answer came back", async () => {
    stubFetch(() => json({ answers: {} }))
    const { analyze } = await load({ backend: "venice" })
    const result = await analyze({ messageID: "m1", text: "implement" })
    expect(result.state).toBe("error")
    expect(result.reason).toBe("unavailable")
  })
})

describe("clarify RPC", () => {
  test("triggers the agent to ask a question form for the last raised pitfalls", async () => {
    const harness = await load({ backend: "opencode" }, async () => ({ answers }))

    const result = await harness.clarify({
      sessionID: "ses_1",
      pitfalls: [
        { id: "goal", label: "no clear goal" },
        { id: "acceptance", label: "no acceptance criteria" },
      ],
    })

    expect(result).toEqual({ state: "sent" })
    expect(harness.decisionCalls).toHaveLength(0)
    expect(harness.contextCalls).toHaveLength(0)
    expect(harness.prompts).toHaveLength(1)
    const sent = harness.prompts[0]
    expect(sent.sessionID).toBe("ses_1")
    expect(String(sent.text)).toContain("question tool")
    expect(String(sent.text)).toContain("no clear goal")
    expect(String(sent.text)).toContain("no acceptance criteria")
  })

  test("analyses the last user message when the TUI did not pass pitfalls", async () => {
    const harness = await load(
      { backend: "opencode" },
      async () => ({ answers }),
      { messages: [{ id: "m1", type: "user", text: "implement" }] },
    )

    const result = await harness.clarify({ sessionID: "ses_1" })
    expect(result.state).toBe("sent")
    expect(harness.prompts).toHaveLength(1)
    expect(String(harness.prompts[0].text)).toContain("no clear goal")
    expect(String(harness.prompts[0].text)).toContain("deliverable unclear")
  })

  test("reports clean when the last message has no confirmed pitfalls", async () => {
    const harness = await load(
      { backend: "opencode" },
      async () => ({ answers: cleanAnswers }),
      { messages: [{ id: "m1", type: "user", text: "list the files" }] },
    )

    const result = await harness.clarify({ sessionID: "ses_1" })
    expect(result.state).toBe("clean")
    expect(harness.prompts).toHaveLength(0)
  })

  test("skips analysis and prompting when the last message looks like a secret", async () => {
    const harness = await load(
      { backend: "opencode", redactSecrets: true },
      async () => ({ answers }),
      { messages: [{ id: "m1", type: "user", text: "use sk-abcdefghijklmnopqrstuvwxyz" }] },
    )

    const result = await harness.clarify({ sessionID: "ses_1" })
    expect(result.state).toBe("skipped")
    expect(harness.prompts).toHaveLength(0)
  })
})

describe("clarify-pitfalls command", () => {
  test("registers the clarify-pitfalls command", async () => {
    const harness = await load({ backend: "opencode" }, async () => ({ answers }))
    expect(harness.commands["clarify-pitfalls"]).toBeDefined()
  })

  test("sends the question-tool instruction for the last prompt's pitfalls", async () => {
    const harness = await load(
      { backend: "opencode" },
      async () => ({ answers }),
      { messages: [{ id: "m1", type: "user", text: "implement" }] },
    )

    await harness.commands["clarify-pitfalls"].execute({
      sessionID: "ses_1",
      prompt: { text: "" },
      delivery: "steer",
    })

    expect(harness.contextCalls).toEqual([{ sessionID: "ses_1" }])
    expect(harness.prompts).toHaveLength(1)
    expect(String(harness.prompts[0].text)).toContain("question tool")
    expect(String(harness.prompts[0].text)).toContain("no clear goal")
  })

  test("errors when the last prompt has no pitfalls", async () => {
    const harness = await load(
      { backend: "opencode" },
      async () => ({ answers: cleanAnswers }),
      { messages: [{ id: "m1", type: "user", text: "list the files" }] },
    )

    await expect(
      harness.commands["clarify-pitfalls"].execute({
        sessionID: "ses_1",
        prompt: { text: "" },
        delivery: "steer",
      }),
    ).rejects.toThrow(/no pitfalls/i)
    expect(harness.prompts).toHaveLength(0)
  })
})
