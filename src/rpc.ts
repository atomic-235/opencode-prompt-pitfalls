import { Rpc } from "@opencode/plugin/rpc"

// Typed contract shared by the server part (which owns credentials and the
// Venice call) and the TUI part (which only displays the annotation).

const pitfallSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    label: { type: "string" },
    severity: { type: "string", enum: ["error", "warn", "info"] },
    probability: { type: "number" },
    confidence: { type: "number" },
  },
  required: ["id", "label", "severity", "probability"],
  additionalProperties: false,
} as const

const annotationSchema = {
  type: "object",
  properties: {
    messageID: { type: "string" },
    messageHash: { type: "string" },
    questionSetVersion: { type: "string" },
    analyzedAt: { type: "number" },
    pitfalls: { type: "array", items: pitfallSchema },
    latencyMs: { type: "number" },
    checks: { type: "number" },
    truncated: { type: "boolean" },
    usage: {
      type: "object",
      properties: {
        inputTokens: { type: "number" },
        outputTokens: { type: "number" },
      },
      required: ["inputTokens", "outputTokens"],
      additionalProperties: false,
    },
  },
  required: ["messageID", "messageHash", "questionSetVersion", "analyzedAt", "pitfalls", "latencyMs", "checks"],
  additionalProperties: false,
} as const

export const Pitfalls = Rpc.define({
  id: "pitfalls",
  methods: {
    settings: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          logging: { type: "boolean" },
          logFile: { type: "string" },
        },
        required: ["logging", "logFile"],
        additionalProperties: false,
      },
    },
    analyze: {
      input: {
        type: "object",
        properties: {
          messageID: { type: "string" },
          text: { type: "string" },
          model: { type: "string" },
          questionSetVersion: { type: "string" },
          maxTokens: { type: "number" },
          timeoutMs: { type: "number" },
        },
        required: ["messageID", "text"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["ready", "partial", "skipped", "error"] },
          reason: { type: "string" },
          annotation: annotationSchema,
        },
        required: ["state", "annotation"],
        additionalProperties: false,
      },
    },
    clarify: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          pitfalls: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                label: { type: "string" },
              },
              required: ["label"],
              additionalProperties: false,
            },
          },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["sent", "clean", "skipped", "error"] },
          reason: { type: "string" },
        },
        required: ["state"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})

export default Pitfalls
