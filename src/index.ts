import { Plugin } from "@opencode/plugin"

import {
  QUESTIONS,
  TOTAL_CHECKS,
  buildContext,
  buildQuestions,
  clarifyInstruction,
  classifyError,
  evaluate,
  hasSecret,
  lastUserMessage,
  messageHash,
  messageText,
  normalizeAnswers,
  statusReason,
  truncateForAnalysis,
  type Pitfall,
  type PitfallRef,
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
//
// Clarify is manual: the sidebar action or the `/clarify-pitfalls` command
// sends the current agent a question-tool instruction covering the last raised
// pitfalls. The agent itself asks the form; the plugin does not call a model
// in the background or create forms.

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
  contextMessages: 5,
  timeoutMs: 10_000,
  redactSecrets: true,
  logging: false,
  logFile: "",
}

type Decision =
  | { ok: true; answers: unknown; usage?: { inputTokens: number; outputTokens: number } }
  | { ok: false; status: number }

type MessageLike = {
  id?: string
  role?: string
  type?: string
  text?: string
  parts?: readonly { type?: string; text?: string }[]
}

type AnalyzeInput = {
  messageID: string
  text: string
  version: string
  maxTokens: number
  deadline: number
  model?: string
}

type Annotation = {
  messageID: string
  messageHash: string
  questionSetVersion: string
  analyzedAt: number
  pitfalls: Pitfall[]
  latencyMs: number
  checks: number
  truncated: boolean
  usage?: { inputTokens: number; outputTokens: number }
}

type AnalyzeOutcome = {
  state: "ready" | "partial" | "skipped" | "error"
  reason?: string
  annotation: Annotation
}

type ClarifyOutcome = {
  state: "sent" | "clean" | "skipped" | "error"
  reason?: string
}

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
    const contextMessages = option(options, "contextMessages", DEFAULTS.contextMessages)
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

    const analyzeText = async (input: AnalyzeInput): Promise<AnalyzeOutcome> => {
      const started = Date.now()
      const hash = messageHash(input.text, input.version)
      const { text: analyzed, truncated } = truncateForAnalysis(input.text, input.maxTokens)

      const base: Annotation = {
        messageID: input.messageID,
        messageHash: hash,
        questionSetVersion: input.version,
        analyzedAt: Date.now(),
        pitfalls: [],
        latencyMs: Date.now() - started,
        checks: 0,
        truncated,
      }

      if (!isBackend(backend)) {
        return { state: "error", reason: `unknown backend: ${backend}`, annotation: base }
      }

      const model =
        input.model ||
        configuredModel ||
        (backend === "opencode" ? OPENCODE_MODEL : HTTP_BACKENDS[backend].model)

      if (redactSecrets && hasSecret(analyzed)) {
        return { state: "skipped", reason: "secrets redacted; analysis skipped", annotation: base }
      }

      try {
        const decision = await decide(analyzed, model, input.deadline)
        if (!decision.ok) {
          return { state: "error", reason: statusReason(decision.status), annotation: base }
        }

        const { pitfalls, checks } = evaluate(normalizeAnswers(decision.answers))
        const annotation: Annotation = {
          ...base,
          analyzedAt: Date.now(),
          pitfalls,
          latencyMs: Date.now() - started,
          checks,
          ...(decision.usage ? { usage: decision.usage } : {}),
        }

        if (checks === 0) return { state: "error", reason: "unavailable", annotation }
        return { state: checks < TOTAL_CHECKS ? "partial" : "ready", annotation }
      } catch (error) {
        if (logging) console.error("[opencode-prompt-pitfalls] decision call failed", error)
        return {
          state: "error",
          reason: classifyError(error),
          annotation: { ...base, latencyMs: Date.now() - started },
        }
      }
    }

    const loadLastUserText = async (
      sessionID: string,
    ): Promise<{ original: string; analysisText: string }> => {
      const messages = (await ctx.session.context({ sessionID })) as readonly MessageLike[] | undefined
      const last = lastUserMessage(messages)
      const original = messageText(last).trim()
      const context = buildContext(messages, { history: contextMessages, maxTokens: maxMessageTokens })
      return { original, analysisText: context.text.trim().length > 0 ? context.text : original }
    }

    const lastPitfalls = async (sessionID: string): Promise<AnalyzeOutcome> => {
      const loaded = await loadLastUserText(sessionID)
      if (loaded.original.trim().length === 0) {
        return {
          state: "error",
          reason: "no user message",
          annotation: {
            messageID: "",
            messageHash: messageHash("", questionSetVersion),
            questionSetVersion,
            analyzedAt: Date.now(),
            pitfalls: [],
            latencyMs: 0,
            checks: 0,
            truncated: false,
          },
        }
      }
      return analyzeText({
        messageID: `clarify:${messageHash(loaded.original, questionSetVersion).slice(0, 16)}`,
        text: loaded.analysisText,
        version: questionSetVersion,
        maxTokens: maxMessageTokens,
        deadline: timeoutMs,
      })
    }

    const sendClarify = async (
      sessionID: string,
      pitfalls: readonly PitfallRef[],
      delivery?: "steer" | "queue",
    ): Promise<ClarifyOutcome> => {
      if (pitfalls.length === 0) return { state: "clean" }
      try {
        await ctx.session.prompt({
          sessionID,
          text: clarifyInstruction(pitfalls),
          ...(delivery ? { delivery } : {}),
        })
        return { state: "sent" }
      } catch (error) {
        if (logging) console.error("[opencode-prompt-pitfalls] clarify prompt failed", error)
        return { state: "error", reason: classifyError(error) }
      }
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "clarify-pitfalls",
        description: "Ask the agent to clarify the last prompt's detected pitfalls with a question form",
        async execute(input) {
          const sessionID = String(input?.sessionID ?? "")
          const result = await lastPitfalls(sessionID)
          if (result.state === "skipped") {
            throw new Error(`/clarify-pitfalls skipped: ${result.reason ?? "skipped"}`)
          }
          if (result.state === "error") {
            throw new Error(`/clarify-pitfalls failed: ${result.reason ?? "error"}`)
          }
          const pitfalls = result.annotation.pitfalls
          if (pitfalls.length === 0) throw new Error("No pitfalls found to clarify")
          const outcome = await sendClarify(sessionID, pitfalls, input?.delivery)
          if (outcome.state !== "sent") {
            throw new Error(`/clarify-pitfalls failed: ${outcome.reason ?? outcome.state}`)
          }
        },
      })
    })

    await ctx.rpc.register(Pitfalls, {
      // The TUI part does not receive plugin options, so it asks for them here.
      async settings() {
        return { logging, logFile }
      },
      async analyze(input) {
        const record = input as Record<string, unknown>
        const text = String(record.text ?? "")
        const version =
          record.questionSetVersion !== undefined ? String(record.questionSetVersion) : questionSetVersion
        return analyzeText({
          messageID: String(record.messageID ?? ""),
          text,
          version,
          maxTokens: Number(record.maxTokens) || maxMessageTokens,
          deadline: Number(record.timeoutMs) || timeoutMs,
          model: record.model !== undefined ? String(record.model) : undefined,
        })
      },
      async clarify(input) {
        const record = input as Record<string, unknown>
        const sessionID = String(record.sessionID ?? "")
        if (!sessionID) return { state: "error" as const, reason: "missing sessionID" }

        const passed: PitfallRef[] = []
        if (Array.isArray(record.pitfalls)) {
          for (const item of record.pitfalls) {
            if (!item || typeof item !== "object") continue
            const ref = item as Record<string, unknown>
            if (typeof ref.label !== "string" || ref.label.trim().length === 0) continue
            passed.push({
              ...(typeof ref.id === "string" ? { id: ref.id } : {}),
              label: ref.label.trim(),
            })
          }
        }
        if (passed.length > 0) return sendClarify(sessionID, passed)

        try {
          const result = await lastPitfalls(sessionID)
          if (result.state === "skipped") return { state: "skipped" as const, reason: result.reason }
          if (result.state === "error") return { state: "error" as const, reason: result.reason }
          if (result.annotation.pitfalls.length === 0) return { state: "clean" as const }
          return sendClarify(sessionID, result.annotation.pitfalls)
        } catch (error) {
          if (logging) console.error("[opencode-prompt-pitfalls] clarify failed", error)
          return { state: "error" as const, reason: classifyError(error) }
        }
      },
    })
  },
})
