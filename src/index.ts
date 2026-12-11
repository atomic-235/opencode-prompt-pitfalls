import { Plugin } from "@opencode/plugin"

import {
  QUESTIONS,
  TOTAL_CHECKS,
  buildQuestions,
  classifyError,
  evaluate,
  hasSecret,
  messageHash,
  normalizeAnswers,
  statusReason,
  truncateForAnalysis,
} from "./logic"
import { Pitfalls } from "./rpc"

// Server part of the pitfalls sidebar. It owns the credential and the decision
// call; the TUI part only receives an annotation. Message text is
// redacted-or-skipped here, before anything leaves the machine.
//
// The decision contract (noul / choice questions, answers keyed by question id)
// is System One's, so the same questions run against three backends:
// - venice:   POST https://api.venice.ai/api/v1/decisions, key VENICE_API_KEY
// - typesafe: POST https://api.typesafe.ai/v1/systemone,   key TYPESAFE_API_KEY
// - opencode: ctx.experimental.generate.decisions, no key

type Backend = "venice" | "typesafe" | "opencode"

const HTTP_BACKENDS: Record<Exclude<Backend, "opencode">, { url: string; keyEnv: string; model: string }> = {
  venice: { url: "https://api.venice.ai/api/v1/decisions", keyEnv: "VENICE_API_KEY", model: "jev-latest" },
  typesafe: { url: "https://api.typesafe.ai/v1/systemone", keyEnv: "TYPESAFE_API_KEY", model: "jev-latest" },
}

const OPENCODE_MODEL = "jev-1.13"

const DEFAULTS = {
  backend: "venice",
  model: "",
  baseURL: "",
  questionSetVersion: "pitfalls-v1",
  maxMessageTokens: 8000,
  timeoutMs: 10_000,
  redactSecrets: true,
  logging: false,
  logFile: "",
}

type Decision =
  | { ok: true; answers: unknown; usage?: { inputTokens: number; outputTokens: number } }
  | { ok: false; status: number }

function option<T>(options: Record<string, unknown>, key: string, fallback: T): T {
  const value = options[key]
  return typeof value === typeof fallback ? (value as T) : fallback
}

function isBackend(value: string): value is Backend {
  return value === "venice" || value === "typesafe" || value === "opencode"
}

export default Plugin.define({
  id: "opencode.prompt-pitfalls",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Record<string, unknown>
    const backend = option(options, "backend", DEFAULTS.backend)
    const configuredModel = option(options, "model", DEFAULTS.model)
    const baseURL = option(options, "baseURL", DEFAULTS.baseURL)
    const questionSetVersion = option(options, "questionSetVersion", DEFAULTS.questionSetVersion)
    const maxMessageTokens = option(options, "maxMessageTokens", DEFAULTS.maxMessageTokens)
    const timeoutMs = option(options, "timeoutMs", DEFAULTS.timeoutMs)
    const redactSecrets = option(options, "redactSecrets", DEFAULTS.redactSecrets)
    const logging = option(options, "logging", DEFAULTS.logging)
    const logFile = option(options, "logFile", DEFAULTS.logFile)

    const decide = async (text: string, model: string, deadline: number): Promise<Decision> => {
      if (backend === "opencode") {
        const { answers } = await ctx.experimental.generate.decisions({
          model: { providerID: "opencode", id: model },
          input: [{ type: "text", text }],
          questions: QUESTIONS.map((question) =>
            question.kind === "choice"
              ? {
                  type: "choice" as const,
                  name: question.id,
                  instructions: question.instructions,
                  options: question.options,
                }
              : { type: "predicate" as const, name: question.id, instructions: question.instructions },
          ),
        })
        return { ok: true, answers }
      }

      const target = HTTP_BACKENDS[backend as Exclude<Backend, "opencode">]
      const key = process.env[target.keyEnv]
      if (!key) return { ok: false, status: 401 }

      const response = await fetch(baseURL || target.url, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ model, state: text, questions: buildQuestions() }),
        signal: AbortSignal.timeout(deadline),
      })
      if (!response.ok) return { ok: false, status: response.status }

      const payload = (await response.json()) as {
        answers?: unknown
        usage?: { input_tokens?: number; output_tokens?: number }
      }
      return {
        ok: true,
        answers: payload.answers,
        usage: payload.usage
          ? { inputTokens: payload.usage.input_tokens ?? 0, outputTokens: payload.usage.output_tokens ?? 0 }
          : undefined,
      }
    }

    await ctx.rpc.register(Pitfalls, {
      // The TUI part does not receive plugin options, so it asks for them here.
      async settings() {
        return { logging, logFile }
      },
      async analyze(input) {
        const started = Date.now()
        const messageID = String((input as { messageID?: unknown }).messageID ?? "")
        const text = String((input as { text?: unknown }).text ?? "")
        const version = String((input as { questionSetVersion?: unknown }).questionSetVersion ?? questionSetVersion)
        const maxTokens = Number((input as { maxTokens?: unknown }).maxTokens) || maxMessageTokens
        const deadline = Number((input as { timeoutMs?: unknown }).timeoutMs) || timeoutMs

        const hash = messageHash(text, version)
        const { text: analyzed, truncated } = truncateForAnalysis(text, maxTokens)

        const base = {
          messageID,
          messageHash: hash,
          questionSetVersion: version,
          analyzedAt: Date.now(),
          pitfalls: [],
          latencyMs: Date.now() - started,
          checks: 0,
          truncated,
        }

        if (!isBackend(backend)) {
          return { state: "error" as const, reason: `unknown backend: ${backend}`, annotation: base }
        }

        const model =
          String((input as { model?: unknown }).model ?? "") ||
          configuredModel ||
          (backend === "opencode" ? OPENCODE_MODEL : HTTP_BACKENDS[backend].model)

        if (redactSecrets && hasSecret(analyzed)) {
          return { state: "skipped" as const, reason: "secrets redacted; analysis skipped", annotation: base }
        }

        try {
          const decision = await decide(analyzed, model, deadline)
          if (!decision.ok) {
            return { state: "error" as const, reason: statusReason(decision.status), annotation: base }
          }

          const { pitfalls, checks } = evaluate(normalizeAnswers(decision.answers))
          const annotation = {
            ...base,
            analyzedAt: Date.now(),
            pitfalls,
            latencyMs: Date.now() - started,
            checks,
            usage: decision.usage,
          }

          if (checks === 0) return { state: "error" as const, reason: "unavailable", annotation }
          return { state: checks < TOTAL_CHECKS ? ("partial" as const) : ("ready" as const), annotation }
        } catch (error) {
          if (logging) console.error("[opencode-prompt-pitfalls] decision call failed", error)
          return {
            state: "error" as const,
            reason: classifyError(error),
            annotation: { ...base, latencyMs: Date.now() - started },
          }
        }
      },
    })
  },
})
