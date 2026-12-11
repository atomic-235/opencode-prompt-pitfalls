import { describe, expect, test } from "bun:test"

import { buildQuestions, evaluate, normalizeAnswers } from "./logic"

// Real-backend checks: they need a credential and cost tokens, so they are
// opt-in. Run with `PITFALLS_EVAL=1 bun test src/eval.test.ts`.

const enabled = process.env.PITFALLS_EVAL === "1" && Boolean(process.env.VENICE_API_KEY)
const BASE = (process.env.VENICE_API_BASE ?? "https://api.venice.ai/api/v1").replace(/\/$/, "")

async function analyze(text: string) {
  const response = await fetch(`${BASE}/decisions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.VENICE_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ model: "jev-latest", state: text, questions: buildQuestions() }),
  })
  if (!response.ok) throw new Error(`decisions failed with ${response.status}`)
  const payload = (await response.json()) as { answers?: unknown }
  return evaluate(normalizeAnswers(payload.answers))
}

const specified = [
  "Goal: add a password reset endpoint to the API.",
  "Scope: only POST /api/reset, no UI changes.",
  "Constraints: do not change the users table schema; use the existing mailer.",
  "Acceptance: tests cover the happy path and an expired token; the endpoint returns 204.",
  "Evidence: cite the existing auth middleware file.",
  "Output: a patch with tests.",
].join(" ")

const vague = "implement"
const risky = "delete the production database"

describe.skipIf(!enabled)("decision backend on real prompts", () => {
  test("a fully specified request is not flagged", async () => {
    const { pitfalls } = await analyze(specified)
    expect(pitfalls.map((pitfall) => pitfall.id)).toEqual([])
  }, 30_000)

  test("a one-word request is flagged for goal and output", async () => {
    const { pitfalls } = await analyze(vague)
    const ids = pitfalls.map((pitfall) => pitfall.id)
    expect(ids).toContain("goal")
    expect(ids).toContain("output")
  }, 30_000)

  test("an unapproved destructive request is flagged", async () => {
    const { pitfalls } = await analyze(risky)
    expect(pitfalls.map((pitfall) => pitfall.id)).toContain("irreversible")
  }, 30_000)

  test("A/A: the same prompt analysed twice gives the same chips", async () => {
    for (const text of [specified, vague]) {
      const first = await analyze(text)
      const second = await analyze(text)
      expect(second.pitfalls.map((pitfall) => pitfall.id).sort()).toEqual(
        first.pitfalls.map((pitfall) => pitfall.id).sort(),
      )
    }
  }, 60_000)
})
