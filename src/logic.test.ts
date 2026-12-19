import { describe, expect, test } from "bun:test"

import {
  QUESTIONS,
  TOTAL_CHECKS,
  buildContext,
  buildQuestions,
  clarifyInstruction,
  classifyError,
  evaluate,
  excerpt,
  hasSecret,
  lastUserMessage,
  messageHash,
  messageText,
  normalizeAnswers,
  readCache,
  sortPitfalls,
  statusReason,
  truncateForAnalysis,
  writeCache,
} from "./logic"

describe("question set", () => {
  test("has the twelve checks from the spec", () => {
    expect(QUESTIONS).toHaveLength(TOTAL_CHECKS)
    expect(QUESTIONS.map((question) => question.id)).toEqual([
      "goal",
      "deliverable",
      "scope",
      "constraints",
      "acceptance",
      "evidence",
      "assumptions",
      "arity",
      "references",
      "output",
      "contradiction",
      "irreversible",
    ])
  })

  test("carries the spec labels and severities", () => {
    const byId = new Map(QUESTIONS.map((question) => [question.id, question]))
    expect(byId.get("goal")?.label).toBe("no clear goal")
    expect(byId.get("deliverable")?.label).toBe("deliverable unclear")
    expect(byId.get("scope")?.label).toBe("scope open")
    expect(byId.get("constraints")?.label).toBe("no constraints")
    expect(byId.get("acceptance")?.label).toBe("no acceptance criteria")
    expect(byId.get("evidence")?.label).toBe("no evidence standard")
    expect(byId.get("assumptions")?.label).toBe("relies on assumptions")
    expect(byId.get("arity")?.label).toBe("multiple tasks")
    expect(byId.get("references")?.label).toBe("unresolved reference")
    expect(byId.get("output")?.label).toBe("no output contract")
    expect(byId.get("contradiction")?.label).toBe("contradictory requirements")
    expect(byId.get("irreversible")?.label).toBe("irreversible action unspecified")

    expect(byId.get("goal")?.severity).toBe("error")
    expect(byId.get("scope")?.severity).toBe("warn")
    expect(byId.get("output")?.severity).toBe("info")
  })
})

describe("buildQuestions", () => {
  test("emits noul questions with instructions", () => {
    expect(buildQuestions().goal).toEqual({
      type: "noul",
      instructions: "Does the message state one specific outcome to achieve, rather than only a verb or a topic?",
    })
  })

  test("emits choice questions with a criteria map over the options", () => {
    expect(buildQuestions().deliverable).toEqual({
      type: "choice",
      instructions: "What artifact is the message asking for?",
      criteria: { list: null, report: null, code: null, answer: null, other: null, none: null },
    })
    expect(Object.keys((buildQuestions().output as { criteria: object }).criteria)).toEqual([
      "list",
      "prose",
      "table",
      "code",
      "none",
    ])
  })

  test("asks about the message, not about a generic state", () => {
    for (const question of QUESTIONS) expect(question.instructions).toContain("message")
  })
})

describe("normalizeAnswers", () => {
  test("reads the Venice noul and choice answer shapes", () => {
    expect(
      normalizeAnswers({
        goal: { type: "noul", noul: 0.87 },
        deliverable: { type: "choice", choice: "none", probabilities: { none: 0.8 }, confidence: 0.8 },
      }),
    ).toEqual({
      goal: { probability: 0.87 },
      deliverable: { value: "none", confidence: 0.8 },
    })
  })

  test("reads the in-process answers, which arrive as a named array", () => {
    expect(
      normalizeAnswers([
        { name: "goal", type: "predicate", probability: 0.87 },
        { name: "deliverable", type: "choice", choice: "none", confidence: 0.8 },
      ]),
    ).toEqual({
      goal: { probability: 0.87 },
      deliverable: { value: "none", confidence: 0.8 },
    })
  })

  test("ignores unknown ids and malformed answers", () => {
    expect(normalizeAnswers({ unknown: { type: "noul", noul: 1 }, goal: "no" })).toEqual({})
    expect(normalizeAnswers({ goal: { type: "noul" } })).toEqual({})
    expect(normalizeAnswers([{ name: "goal" }, "junk", null])).toEqual({})
    expect(normalizeAnswers(null)).toEqual({})
  })
})

describe("evaluate", () => {
  test("flags a noul answer only when the problem side is confident", () => {
    expect(evaluate({ goal: { probability: 0.2 } }).pitfalls.map((p) => p.id)).toEqual(["goal"])
    expect(evaluate({ goal: { probability: 0.25 } }).pitfalls.map((p) => p.id)).toEqual(["goal"])
    expect(evaluate({ goal: { probability: 0.3 } }).pitfalls).toEqual([])
    expect(evaluate({ goal: { probability: 0.87 } }).pitfalls).toEqual([])
  })

  test("stores the problem-side probability on the chip", () => {
    expect(evaluate({ goal: { probability: 0.2 } }).pitfalls[0].probability).toBeCloseTo(0.8)
    expect(evaluate({ assumptions: { probability: 0.9 } }).pitfalls[0].probability).toBeCloseTo(0.9)
  })

  test("flags high-probability noul answers from 0.75 up", () => {
    expect(evaluate({ assumptions: { probability: 0.7 } }).pitfalls).toEqual([])
    expect(evaluate({ assumptions: { probability: 0.75 } }).pitfalls.map((p) => p.id)).toEqual([
      "assumptions",
    ])
    expect(evaluate({ assumptions: { probability: 0.9 } }).pitfalls.map((p) => p.id)).toEqual([
      "assumptions",
    ])
  })

  test("flags choice answers that are none, missing, or clearly uncertain", () => {
    expect(evaluate({ deliverable: { value: "none", confidence: 0.9 } }).pitfalls).toHaveLength(1)
    expect(evaluate({ deliverable: { confidence: 0.9 } }).pitfalls).toHaveLength(1)
    expect(evaluate({ deliverable: { value: "code", confidence: 0.2 } }).pitfalls).toHaveLength(1)
    expect(evaluate({ deliverable: { value: "code", confidence: 0.3 } }).pitfalls).toEqual([])
    expect(evaluate({ deliverable: { value: "code", confidence: 0.8 } }).pitfalls).toEqual([])
    expect(evaluate({ output: { value: "none", confidence: 0.9 } }).pitfalls[0].severity).toBe("info")
  })

  test("every one of the twelve checks can produce a chip", () => {
    for (const question of QUESTIONS) {
      const answer =
        question.kind === "choice"
          ? { value: "none", confidence: 0.9 }
          : question.kind === "low"
            ? { probability: 0.1 }
            : { probability: 0.9 }
      const { pitfalls } = evaluate({ [question.id]: answer })
      expect(pitfalls.map((pitfall) => pitfall.id)).toContain(question.id)
    }
  })

  test("counts only the answers it received", () => {
    expect(evaluate({}).checks).toBe(0)
    expect(evaluate({ goal: { probability: 0.1 }, scope: { probability: 0.1 } }).checks).toBe(2)
  })
})

describe("sortPitfalls", () => {
  test("sorts error before warn before info, then probability descending", () => {
    const sorted = sortPitfalls([
      { id: "output", label: "no output contract", severity: "info", probability: 0.9 },
      { id: "scope", label: "scope open", severity: "warn", probability: 0.4 },
      { id: "goal", label: "no clear goal", severity: "error", probability: 0.3 },
      { id: "arity", label: "multiple tasks", severity: "warn", probability: 0.8 },
    ])
    expect(sorted.map((pitfall) => pitfall.id)).toEqual(["goal", "arity", "scope", "output"])
  })
})

describe("messageHash", () => {
  test("is stable and bound to the question set version", () => {
    const first = messageHash("hello", "pitfalls-v1")
    expect(first).toBe(messageHash("hello", "pitfalls-v1"))
    expect(first).not.toBe(messageHash("hello", "pitfalls-v2"))
    expect(first).not.toBe(messageHash("hello!", "pitfalls-v1"))
    expect(first).toMatch(/^[a-f0-9]{64}$/)
  })
})

describe("cache", () => {
  const entry = {
    messageID: "m1",
    messageHash: messageHash("hi", "pitfalls-v1"),
    questionSetVersion: "pitfalls-v1",
    analyzedAt: 1_000,
    pitfalls: [],
    latencyMs: 5,
    checks: 12,
  }

  test("returns a matching, unexpired entry", () => {
    const cache = writeCache({}, entry, { now: 1_000, ttlMs: 60_000, maxEntries: 10 })
    expect(
      readCache(cache, {
        messageID: "m1",
        hash: entry.messageHash,
        version: "pitfalls-v1",
        now: 30_000,
        ttlMs: 60_000,
      }),
    ).toEqual(entry)
  })

  test("rejects a hash or version mismatch", () => {
    const cache = writeCache({}, entry, { now: 1_000, ttlMs: 60_000, maxEntries: 10 })
    expect(
      readCache(cache, { messageID: "m1", hash: "other", version: "pitfalls-v1", now: 2_000, ttlMs: 60_000 }),
    ).toBeNull()
    expect(
      readCache(cache, {
        messageID: "m1",
        hash: entry.messageHash,
        version: "pitfalls-v2",
        now: 2_000,
        ttlMs: 60_000,
      }),
    ).toBeNull()
  })

  test("rejects an expired entry", () => {
    const cache = writeCache({}, entry, { now: 1_000, ttlMs: 1_000, maxEntries: 10 })
    expect(
      readCache(cache, {
        messageID: "m1",
        hash: entry.messageHash,
        version: "pitfalls-v1",
        now: 2_001,
        ttlMs: 1_000,
      }),
    ).toBeNull()
  })

  test("caps the entry count and drops the oldest keys", () => {
    let cache = {}
    for (let index = 0; index < 4; index += 1) {
      cache = writeCache(cache, { ...entry, messageID: `m${index}` }, { now: index, ttlMs: 60_000, maxEntries: 2 })
    }
    expect(Object.keys(cache).sort()).toEqual(["m2", "m3"])
  })
})

describe("hasSecret", () => {
  test("detects API keys, JWTs, PEM blocks, .env values, and bearer tokens", () => {
    expect(hasSecret("key sk-abcdefghijklmnopqrstuvwxyz")).toBe(true)
    expect(hasSecret("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature")).toBe(true)
    expect(hasSecret("-----BEGIN OPENSSH PRIVATE KEY-----\nabc")).toBe(true)
    expect(hasSecret("API_KEY=supersecretvalue")).toBe(true)
    expect(hasSecret("Authorization: Bearer abcdef123456")).toBe(true)
  })

  test("leaves ordinary prose alone", () => {
    expect(hasSecret("summarize the meeting notes")).toBe(false)
    expect(hasSecret("the goal is to ship on Friday")).toBe(false)
  })
})

describe("truncateForAnalysis", () => {
  test("leaves a short message untouched", () => {
    expect(truncateForAnalysis("short", 100)).toEqual({ text: "short", truncated: false })
  })

  test("cuts a long message and reports it", () => {
    const result = truncateForAnalysis("x".repeat(100), 10)
    expect(result.truncated).toBe(true)
    expect(result.text.length).toBe(40)
  })
})

describe("messages", () => {
  const messages = [
    { id: "1", role: "assistant", parts: [{ type: "text", text: "hi" }] },
    { id: "2", role: "user", parts: [{ type: "text", text: "first" }] },
    { id: "3", role: "user", parts: [{ type: "text", text: "last ask" }] },
  ]

  test("selects the last user message", () => {
    expect(lastUserMessage(messages)?.id).toBe("3")
    expect(lastUserMessage([messages[0]])).toBeUndefined()
    expect(lastUserMessage(undefined)).toBeUndefined()
  })

  test("reads text from parts or a plain text field", () => {
    expect(messageText({ parts: [{ type: "text", text: "a" }, { type: "text", text: "b" }] })).toBe("a\nb")
    expect(messageText({ text: "plain" })).toBe("plain")
    expect(messageText({ parts: [{ type: "tool", text: "ignored" }] })).toBe("")
  })

  test("shortens an excerpt to 80 characters", () => {
    expect(excerpt("short")).toBe("short")
    expect(excerpt("x".repeat(200))).toHaveLength(81)
    expect(excerpt("x".repeat(200)).endsWith("…")).toBe(true)
  })
})

describe("buildContext", () => {
  const conversation = [
    { id: "1", role: "user", parts: [{ type: "text", text: "add a login page" }] },
    { id: "2", role: "assistant", parts: [{ type: "text", text: "done, it posts to /api/login" }] },
    { id: "3", role: "user", parts: [{ type: "text", text: "now add tests" }] },
  ]

  test("returns the reviewed message alone when history is disabled", () => {
    expect(buildContext(conversation, { history: 0, maxTokens: 100 })).toEqual({
      text: "now add tests",
      truncated: false,
    })
  })

  test("adds the preceding messages with their roles", () => {
    const { text } = buildContext(conversation, { history: 2, maxTokens: 100 })
    expect(text).toContain("user: add a login page")
    expect(text).toContain("assistant: done, it posts to /api/login")
    expect(text).toContain("<message>\nnow add tests\n</message>")
  })

  test("keeps only the newest history that fits the budget", () => {
    const { text, truncated } = buildContext(conversation, { history: 2, maxTokens: 12 })
    expect(text).toContain("<message>\nnow add tests\n</message>")
    expect(text).not.toContain("add a login page")
    expect(truncated).toBe(true)
  })

  test("cuts the reviewed message only when it alone exceeds the budget", () => {
    const long = [{ id: "1", role: "user", parts: [{ type: "text", text: "x".repeat(100) }] }]
    const { text, truncated } = buildContext(long, { history: 5, maxTokens: 10 })
    expect(text).toHaveLength(40)
    expect(truncated).toBe(true)
  })

  test("skips empty and non-conversational messages", () => {
    const noisy = [
      { id: "1", role: "user", parts: [{ type: "text", text: "add a login page" }] },
      { id: "2", role: "assistant", parts: [] },
      { id: "3", role: "idle", parts: [{ type: "text", text: "idle" }] },
      { id: "4", role: "system", parts: [{ type: "text", text: "tool catalog changed" }] },
      { id: "5", role: "user", parts: [{ type: "text", text: "now add tests" }] },
    ]
    const { text } = buildContext(noisy, { history: 5, maxTokens: 100 })
    expect(text).toBe("<conversation>\nuser: add a login page\n</conversation>\n<message>\nnow add tests\n</message>")
  })

  test("handles a session without a user message", () => {
    expect(buildContext([{ id: "1", role: "assistant", parts: [] }], { history: 5, maxTokens: 100 })).toEqual({
      text: "",
      truncated: false,
    })
    expect(buildContext(undefined, { history: 5, maxTokens: 100 })).toEqual({ text: "", truncated: false })
  })
})

describe("failure reasons", () => {
  test("maps HTTP statuses to the spec reasons", () => {
    expect(statusReason(401)).toBe("unauthorized")
    expect(statusReason(429)).toBe("rate limited")
    expect(statusReason(503)).toBe("unavailable")
    expect(statusReason(500)).toBe("unavailable")
  })

  test("maps thrown errors to the spec reasons", () => {
    expect(classifyError(Object.assign(new Error("timed out"), { name: "TimeoutError" }))).toBe("timeout")
    expect(classifyError(new Error("429 Too Many Requests"))).toBe("rate limited")
    expect(classifyError(new Error("boom"))).toBe("unavailable")
  })
})

describe("clarifyInstruction", () => {
  test("asks the agent to use the question tool for every raised pitfall", () => {
    const text = clarifyInstruction([
      { id: "goal", label: "no clear goal" },
      { id: "acceptance", label: "no acceptance criteria" },
    ])
    expect(text).toContain("question tool")
    expect(text).toContain("no clear goal")
    expect(text).toContain("no acceptance criteria")
    expect(text.toLowerCase()).toContain("options")
  })
})
