import { createHash } from "node:crypto"

// Pure logic for the pitfalls sidebar: the twelve-question checklist for the
// Venice decisions endpoint, threshold mapping, cache, redaction guard, and
// message helpers. No OpenCode or network imports, so `bun test` covers it.

export type Severity = "error" | "warn" | "info"

export type QuestionKind = "low" | "high" | "choice"

export type Question = {
  id: string
  label: string
  severity: Severity
  kind: QuestionKind
  instructions: string
  options?: string[]
}

export type Answer = {
  probability?: number
  value?: string
  confidence?: number
}

export type Answers = Record<string, Answer>

export type Pitfall = {
  id: string
  label: string
  severity: Severity
  probability: number
  confidence?: number
}

export type CacheEntry = {
  messageID: string
  messageHash: string
  questionSetVersion: string
  analyzedAt: number
  pitfalls: Pitfall[]
  latencyMs: number
  checks: number
  truncated?: boolean
  usage?: { inputTokens: number; outputTokens: number }
}

export type Cache = Record<string, CacheEntry>

/** A pitfall is reported only when the problem side is at least this confident. */
export const CONFIDENCE_THRESHOLD = 0.75

const SEVERITY_RANK: Record<Severity, number> = { error: 0, warn: 1, info: 2 }

export const QUESTIONS: readonly Question[] = [
  {
    id: "goal",
    label: "no clear goal",
    severity: "error",
    kind: "low",
    instructions: "Does the message state one specific outcome to achieve, rather than only a verb or a topic?",
  },
  {
    id: "deliverable",
    label: "deliverable unclear",
    severity: "error",
    kind: "choice",
    instructions: "What artifact is the message asking for?",
    options: ["list", "report", "code", "answer", "other", "none"],
  },
  {
    id: "scope",
    label: "scope open",
    severity: "warn",
    kind: "low",
    instructions: "Does the message say what is included and what must be left untouched?",
  },
  {
    id: "constraints",
    label: "no constraints",
    severity: "warn",
    kind: "low",
    instructions: "Does the message state hard constraints or things that must not change?",
  },
  {
    id: "acceptance",
    label: "no acceptance criteria",
    severity: "warn",
    kind: "low",
    instructions: "Does the message say how to tell whether the result is correct?",
  },
  {
    id: "evidence",
    label: "no evidence standard",
    severity: "warn",
    kind: "low",
    instructions: "Does the message require verification, sources or tests before the work counts as done?",
  },
  {
    id: "assumptions",
    label: "relies on assumptions",
    severity: "warn",
    kind: "high",
    instructions: "Does the message depend on a fact or decision that it neither states nor lets the reader look up?",
  },
  {
    id: "arity",
    label: "multiple tasks",
    severity: "warn",
    kind: "high",
    instructions: "Does the message ask for more than one independent task?",
  },
  {
    id: "references",
    label: "unresolved reference",
    severity: "warn",
    kind: "high",
    instructions: "Does the message point at something it does not name, such as 'that', 'the previous one' or 'as discussed'?",
  },
  {
    id: "output",
    label: "no output contract",
    severity: "info",
    kind: "choice",
    instructions: "What output format does the message ask for?",
    options: ["list", "prose", "table", "code", "none"],
  },
  {
    id: "contradiction",
    label: "contradictory requirements",
    severity: "error",
    kind: "high",
    instructions: "Do two requirements in the message contradict each other?",
  },
  {
    id: "irreversible",
    label: "irreversible action unspecified",
    severity: "error",
    kind: "high",
    instructions: "Does the message ask for a destructive or irreversible action without saying who approves it?",
  },
]

export const TOTAL_CHECKS = QUESTIONS.length

const QUESTION_IDS = new Set(QUESTIONS.map((question) => question.id))

/** The `questions` map for `POST /decisions`: noul and choice, keyed by check id. */
export function buildQuestions(): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const question of QUESTIONS) {
    out[question.id] =
      question.kind === "choice"
        ? {
            type: "choice",
            instructions: question.instructions,
            criteria: Object.fromEntries((question.options ?? []).map((option) => [option, null])),
          }
        : { type: "noul", instructions: question.instructions }
  }
  return out
}

/**
 * Read decision answers from either shape:
 * - a map keyed by question id (`{ goal: { type: "noul", noul } }`) from the HTTP APIs;
 * - a named array (`[{ name, type: "predicate", probability }]`) from the in-process API.
 */
export function normalizeAnswers(raw: unknown): Answers {
  const answers: Answers = {}

  const take = (id: unknown, value: unknown): void => {
    if (typeof id !== "string" || !QUESTION_IDS.has(id)) return
    if (!value || typeof value !== "object") return
    const answer = toAnswer(value as Record<string, unknown>)
    if (answer) answers[id] = answer
  }

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue
      const source = item as Record<string, unknown>
      take(source.name ?? source.id, source)
    }
    return answers
  }

  if (raw && typeof raw === "object") {
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) take(id, value)
  }

  return answers
}

function toAnswer(source: Record<string, unknown>): Answer | null {
  if (typeof source.noul === "number") return { probability: source.noul }
  if (typeof source.probability === "number") return { probability: source.probability }
  if (typeof source.choice === "string") {
    return {
      value: source.choice,
      confidence: typeof source.confidence === "number" ? source.confidence : undefined,
    }
  }
  return null
}

/** Map answers to chips, and count how many of the twelve were answered. */
export function evaluate(answers: Answers): { pitfalls: Pitfall[]; checks: number } {
  const pitfalls: Pitfall[] = []
  let checks = 0

  for (const question of QUESTIONS) {
    const answer = answers[question.id]
    if (!answer) continue
    checks += 1

    if (question.kind === "choice") {
      const confidence = answer.confidence
      const missing = !answer.value
      const none = answer.value === "none"
      // A chosen value is a problem only when the pick itself is very uncertain.
      const problem = none || missing ? 1 : 1 - (confidence ?? 1)
      if (problem < CONFIDENCE_THRESHOLD) continue

      pitfalls.push({
        id: question.id,
        label: question.label,
        severity: question.severity,
        probability: problem,
        confidence,
      })
      continue
    }

    if (answer.probability === undefined) continue

    // The problem side of a yes/no question: "no" for low kinds, "yes" for high.
    const problem = question.kind === "low" ? 1 - answer.probability : answer.probability
    if (problem >= CONFIDENCE_THRESHOLD) {
      pitfalls.push({
        id: question.id,
        label: question.label,
        severity: question.severity,
        probability: problem,
      })
    }
  }

  return { pitfalls: sortPitfalls(pitfalls), checks }
}

/** Error first, then warn, then info; ties broken by probability descending. */
export function sortPitfalls(pitfalls: readonly Pitfall[]): Pitfall[] {
  return [...pitfalls].sort(
    (left, right) =>
      SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity] ||
      right.probability - left.probability,
  )
}

export type PitfallRef = { id?: string; label: string }

/** Instruction sent to the current session to ask the user a question-tool form. */
export function clarifyInstruction(pitfalls: readonly PitfallRef[]): string {
  const list = pitfalls.map((pitfall) => `- ${pitfall.label}`).join("\n")
  return [
    "Before doing any work, clarify the following gaps in my last request.",
    "Use the question tool to ask me one concise question per gap, with 2 to 4 concrete options tailored to the request.",
    "Put the recommended option first and wait for my answers before continuing.",
    "",
    "Gaps:",
    list,
  ].join("\n")
}

export function messageHash(text: string, questionSetVersion: string): string {
  return createHash("sha256").update(`${text}\u0000${questionSetVersion}`).digest("hex")
}

export function readCache(
  cache: Cache | undefined,
  input: { messageID: string; hash: string; version: string; now: number; ttlMs: number },
): CacheEntry | null {
  const entry = cache?.[input.messageID]
  if (!entry) return null
  if (entry.messageHash !== input.hash) return null
  if (entry.questionSetVersion !== input.version) return null
  if (input.now - entry.analyzedAt >= input.ttlMs) return null
  return entry
}

/** Write an entry, dropping expired ones and keeping at most `maxEntries`. */
export function writeCache(
  cache: Cache | undefined,
  entry: CacheEntry,
  input: { now: number; ttlMs: number; maxEntries: number },
): Cache {
  const next: Cache = {}
  for (const [key, value] of Object.entries(cache ?? {})) {
    if (input.now - value.analyzedAt < input.ttlMs) next[key] = value
  }
  next[entry.messageID] = entry

  const keys = Object.keys(next)
  for (let index = 0; index < keys.length - input.maxEntries; index += 1) {
    delete next[keys[index]]
  }
  return next
}

// Secret shapes the spec requires to be caught before any remote call.
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/,
  /-----BEGIN [A-Z0-9 ]+-----/,
  /(^|\n)[ \t]*[A-Z][A-Z0-9_]{2,}[ \t]*=[ \t]*\S/,
  /\bbearer\s+[A-Za-z0-9._~+/-]{8,}=*/i,
]

/** True when the text contains something that must not leave the machine. */
export function hasSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text))
}

/** Approximate token budget as four characters per token. */
export function truncateForAnalysis(text: string, maxTokens: number): { text: string; truncated: boolean } {
  const limit = Math.max(1, Math.floor(maxTokens)) * 4
  if (text.length <= limit) return { text, truncated: false }
  return { text: text.slice(0, limit), truncated: true }
}

type MessageLike = {
  id?: string
  role?: string
  type?: string
  text?: string
  parts?: readonly { type?: string; text?: string }[]
}

/** The last message from the user, if any. */
export function lastUserMessage(messages: readonly MessageLike[] | undefined): MessageLike | undefined {
  if (!messages) return undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if ((message.role ?? message.type) === "user") return message
  }
  return undefined
}

/** Flatten the text parts of a message. */
export function messageText(message: MessageLike | undefined): string {
  if (!message) return ""
  if (typeof message.text === "string" && message.text.length > 0) return message.text
  return (message.parts ?? [])
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n")
}

/**
 * The text sent for analysis: the last user message, with up to `history`
 * preceding messages as labelled context. History is trimmed first, so the
 * reviewed message is only cut when it alone exceeds the budget.
 */
export function buildContext(
  messages: readonly MessageLike[] | undefined,
  options: { history: number; maxTokens: number },
): { text: string; truncated: boolean } {
  const list = messages ?? []
  let index = -1
  for (let position = list.length - 1; position >= 0; position -= 1) {
    if ((list[position].role ?? list[position].type) === "user") {
      index = position
      break
    }
  }
  if (index < 0) return { text: "", truncated: false }

  const budget = Math.max(1, Math.floor(options.maxTokens)) * 4
  const reviewed = messageText(list[index])
  const reviewedText = reviewed.length <= budget ? reviewed : reviewed.slice(0, budget)
  const truncated = reviewedText.length < reviewed.length

  const history: string[] = []
  for (let position = Math.max(0, index - Math.max(0, options.history)); position < index; position += 1) {
    const message = list[position]
    const role = message.role ?? message.type
    // Only real conversation turns belong in the context: no empty entries and
    // no harness pseudo-messages such as `idle` or `system`.
    if (role !== "user" && role !== "assistant") continue
    const body = messageText(message)
    if (body.trim().length === 0) continue
    history.push(`${role}: ${body}`)
  }
  if (history.length === 0) return { text: reviewedText, truncated }

  const block = (lines: string[]) =>
    `<conversation>\n${lines.join("\n")}\n</conversation>\n<message>\n${reviewedText}\n</message>`
  let kept = history
  while (kept.length > 0 && block(kept).length > budget) kept = kept.slice(1)

  return { text: block(kept), truncated: truncated || kept.length < history.length }
}

export function excerpt(text: string, chars = 80): string {
  if (text.length <= chars) return text
  return `${text.slice(0, chars)}…`
}

export type Reason = "timeout" | "rate limited" | "unauthorized" | "unavailable"

export function statusReason(status: number): Reason {
  if (status === 401 || status === 403) return "unauthorized"
  if (status === 429) return "rate limited"
  return "unavailable"
}

export function classifyError(error: unknown): Reason {
  const message = error instanceof Error ? error.message : String(error)
  if ((error as { name?: string })?.name === "TimeoutError" || /timeout|timed out|aborted/i.test(message)) {
    return "timeout"
  }
  if (/\b429\b/.test(message)) return "rate limited"
  return "unavailable"
}
