import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"

mock.module("@opencode/plugin", () => ({ Plugin: { define: (plugin: unknown) => plugin } }))
mock.module("@opencode/plugin/rpc", () => ({ Rpc: { define: (definition: unknown) => definition } }))

const { default: plugin } = await import("./index")

type Analyze = (input: unknown) => Promise<{
  state: string
  reason?: string
  annotation: { pitfalls: { id: string }[]; checks: number; truncated?: boolean }
}>

type Decisions = (input: unknown) => Promise<{ answers: unknown }>

const answers = {
  goal: { type: "noul", noul: 0.1 },
  assumptions: { type: "noul", noul: 0.9 },
  deliverable: { type: "choice", choice: "none", confidence: 0.9 },
}

async function load(
  options: Record<string, unknown>,
  decisions?: Decisions,
): Promise<{ analyze: Analyze; settings: () => Promise<{ logging: boolean; logFile: string }> }> {
  let analyze: Analyze | undefined
  let settings: (() => Promise<{ logging: boolean; logFile: string }>) | undefined
  const ctx = {
    options,
    rpc: {
      register: async (
        _contract: unknown,
        handlers: Record<string, Analyze> & { settings?: () => Promise<{ logging: boolean; logFile: string }> },
      ) => {
        analyze = handlers.analyze
        settings = handlers.settings
      },
    },
    experimental: { generate: { decisions: decisions ?? (async () => ({ answers: [] })) } },
  }
  await (plugin as { setup: (ctx: unknown) => Promise<void> }).setup(ctx)
  if (!analyze || !settings) throw new Error("analyze and settings were not registered")
  return { analyze, settings }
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

afterEach(() => {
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
    await analyze({ messageID: "m1", text: "implement" })
    expect(fetchStub.calls[0].url).toBe("https://api.typesafe.ai/v1/systemone")
    expect((fetchStub.calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer typesafe-test-key")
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
