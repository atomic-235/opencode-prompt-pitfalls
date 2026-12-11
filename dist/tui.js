// @bun
// src/tui.tsx
import { Plugin, usePlugin } from "@opencode/plugin/tui";
import { appendFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";

// src/colors.ts
var PATHS = {
  text: [["text", "base"], ["text"], ["current", "text"]],
  muted: [["text", "muted"], ["muted"], ["textMuted"], ["current", "muted"]],
  success: [["text", "feedback", "success", "base"], ["success"], ["current", "success"]],
  warning: [["text", "feedback", "warning", "base"], ["warning"], ["current", "warning"]],
  error: [["text", "feedback", "error", "base"], ["error"], ["current", "error"]]
};
function isColor(value) {
  if (typeof value === "string")
    return value.length > 0;
  return typeof value === "object" && value !== null && typeof value.r === "number";
}
function pick(root, paths) {
  for (const keys of paths) {
    let cursor = root;
    for (const key of keys) {
      if (typeof cursor !== "object" || cursor === null) {
        cursor = undefined;
        break;
      }
      cursor = cursor[key];
    }
    if (isColor(cursor))
      return cursor;
  }
  return;
}
function resolveColors(theme) {
  const root = theme && typeof theme === "object" ? theme : {};
  return {
    text: pick(root, PATHS.text),
    muted: pick(root, PATHS.muted),
    success: pick(root, PATHS.success),
    warning: pick(root, PATHS.warning),
    error: pick(root, PATHS.error)
  };
}
function fg(color) {
  return color === undefined ? {} : { fg: color };
}

// src/logic.ts
import { createHash } from "crypto";
var QUESTIONS = [
  {
    id: "goal",
    label: "no clear goal",
    severity: "error",
    kind: "low",
    instructions: "Does the state contain one clear goal or requested outcome?"
  },
  {
    id: "deliverable",
    label: "deliverable unclear",
    severity: "error",
    kind: "choice",
    instructions: "What kind of deliverable does the state ask for?",
    options: ["list", "report", "code", "answer", "other", "none"]
  },
  {
    id: "scope",
    label: "scope open",
    severity: "warn",
    kind: "low",
    instructions: "Does the state define what is in and out of scope?"
  },
  {
    id: "constraints",
    label: "no constraints",
    severity: "warn",
    kind: "low",
    instructions: "Does the state state hard constraints or exclusions?"
  },
  {
    id: "acceptance",
    label: "no acceptance criteria",
    severity: "warn",
    kind: "low",
    instructions: "Does the state define how the result will be judged correct?"
  },
  {
    id: "evidence",
    label: "no evidence standard",
    severity: "warn",
    kind: "low",
    instructions: "Does the state require evidence, sources, or verification?"
  },
  {
    id: "assumptions",
    label: "relies on assumptions",
    severity: "warn",
    kind: "high",
    instructions: "Does the state rely on facts or inputs it does not state?"
  },
  {
    id: "arity",
    label: "multiple tasks",
    severity: "warn",
    kind: "high",
    instructions: "Does the state contain more than one independent task?"
  },
  {
    id: "references",
    label: "unresolved reference",
    severity: "warn",
    kind: "high",
    instructions: "Does the state contain an unresolved reference such as 'that' or 'previous'?"
  },
  {
    id: "output",
    label: "no output contract",
    severity: "info",
    kind: "choice",
    instructions: "What output format is specified?",
    options: ["list", "prose", "table", "code", "none"]
  },
  {
    id: "contradiction",
    label: "contradictory requirements",
    severity: "error",
    kind: "high",
    instructions: "Are any requirements mutually contradictory?"
  },
  {
    id: "irreversible",
    label: "irreversible action unspecified",
    severity: "error",
    kind: "high",
    instructions: "Does the state request an irreversible or risky action without specifying approval?"
  }
];
var TOTAL_CHECKS = QUESTIONS.length;
var QUESTION_IDS = new Set(QUESTIONS.map((question) => question.id));
function messageHash(text, questionSetVersion) {
  return createHash("sha256").update(`${text}\x00${questionSetVersion}`).digest("hex");
}
function readCache(cache, input) {
  const entry = cache?.[input.messageID];
  if (!entry)
    return null;
  if (entry.messageHash !== input.hash)
    return null;
  if (entry.questionSetVersion !== input.version)
    return null;
  if (input.now - entry.analyzedAt >= input.ttlMs)
    return null;
  return entry;
}
function writeCache(cache, entry, input) {
  const next = {};
  for (const [key, value] of Object.entries(cache ?? {})) {
    if (input.now - value.analyzedAt < input.ttlMs)
      next[key] = value;
  }
  next[entry.messageID] = entry;
  const keys = Object.keys(next);
  for (let index = 0;index < keys.length - input.maxEntries; index += 1) {
    delete next[keys[index]];
  }
  return next;
}
function lastUserMessage(messages) {
  if (!messages)
    return;
  for (let index = messages.length - 1;index >= 0; index -= 1) {
    const message = messages[index];
    if ((message.role ?? message.type) === "user")
      return message;
  }
  return;
}
function messageText(message) {
  if (!message)
    return "";
  if (typeof message.text === "string" && message.text.length > 0)
    return message.text;
  return (message.parts ?? []).filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join(`
`);
}
function classifyError(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (error?.name === "TimeoutError" || /timeout|timed out|aborted/i.test(message)) {
    return "timeout";
  }
  if (/\b429\b/.test(message))
    return "rate limited";
  return "unavailable";
}

// src/rpc.ts
import { Rpc } from "@opencode/plugin/rpc";
var pitfallSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    label: { type: "string" },
    severity: { type: "string", enum: ["error", "warn", "info"] },
    probability: { type: "number" },
    confidence: { type: "number" }
  },
  required: ["id", "label", "severity", "probability"],
  additionalProperties: false
};
var annotationSchema = {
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
        outputTokens: { type: "number" }
      },
      required: ["inputTokens", "outputTokens"],
      additionalProperties: false
    }
  },
  required: ["messageID", "messageHash", "questionSetVersion", "analyzedAt", "pitfalls", "latencyMs", "checks"],
  additionalProperties: false
};
var Pitfalls = Rpc.define({
  id: "pitfalls",
  methods: {
    analyze: {
      input: {
        type: "object",
        properties: {
          messageID: { type: "string" },
          text: { type: "string" },
          model: { type: "string" },
          questionSetVersion: { type: "string" },
          maxTokens: { type: "number" },
          timeoutMs: { type: "number" }
        },
        required: ["messageID", "text"],
        additionalProperties: false
      },
      output: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["ready", "partial", "skipped", "error"] },
          reason: { type: "string" },
          annotation: annotationSchema
        },
        required: ["state", "annotation"],
        additionalProperties: false
      }
    }
  },
  events: {}
});

// src/tui.tsx
import { jsx, jsxs } from "@opentui/solid/jsx-runtime";
var DEFAULTS = {
  model: "jev-latest",
  questionSetVersion: "pitfalls-v1",
  maxMessageTokens: 8000,
  timeoutMs: 1e4,
  cacheTtlMinutes: 1440,
  cacheMaxEntries: 200,
  maxChips: 6,
  logging: false,
  logFile: ""
};
var DEBOUNCE_MS = 150;
var FALLBACK_POLL_MS = 2000;
var log = { enabled: false, file: join(tmpdir(), "opencode-prompt-pitfalls.log") };
function describe(value) {
  if (value instanceof Error)
    return `${value.name}: ${value.message}
${value.stack ?? ""}`;
  try {
    return JSON.stringify(value, (_key, item) => {
      if (item instanceof Error)
        return { name: item.name, message: item.message, stack: item.stack };
      if (typeof item === "function")
        return `[function ${item.name}]`;
      if (typeof item === "object" && item !== null && "aborted" in item)
        return "[signal]";
      return item;
    });
  } catch {
    return String(value);
  }
}
function trace(message, detail) {
  if (!log.enabled)
    return;
  try {
    appendFileSync(log.file, `${new Date().toISOString()} ${message}${detail === undefined ? "" : ` ${describe(detail)}`}
`);
  } catch {}
}
function reasonOf(error) {
  if (error && typeof error === "object") {
    const shape = error;
    if (typeof shape.message === "string" && shape.message.length > 0) {
      return typeof shape.type === "string" ? `${shape.type}: ${shape.message}` : shape.message;
    }
  }
  return classifyError(error);
}
function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
var RETRY_DELAYS_MS = [300, 700, 1500, 3000];
async function callWithRetry(call, signal) {
  for (let attempt = 0;attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      const type = error?.type;
      trace("rpc attempt failed", { attempt: attempt + 1, error });
      if (type !== "rpc.unavailable" || attempt === RETRY_DELAYS_MS.length)
        throw error;
      await sleep(RETRY_DELAYS_MS[attempt], signal);
      if (signal.aborted)
        throw error;
    }
  }
  throw new Error("unreachable");
}
function readOptions(raw) {
  const options = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    const value = raw[key];
    if (typeof value === typeof DEFAULTS[key])
      options[key] = value;
  }
  return options;
}
function createController(context) {
  const options = readOptions(context.options ?? {});
  const ttlMs = options.cacheTtlMinutes * 60000;
  log.enabled = options.logging === true;
  if (options.logFile.length > 0)
    log.file = options.logFile;
  const [cache, updateCache] = context.storage.store("pitfalls.cache", {
    initial: { entries: {} }
  });
  const [view, updateView] = context.storage.store("pitfalls.view", { initial: { open: true } });
  const [phase, setPhase] = createSignal("nouser");
  const [reason, setReason] = createSignal("unavailable");
  const [rows, setRows] = createSignal(null);
  let sessionID = "";
  let mounted = false;
  let currentKey = "";
  let pendingKey = "";
  let lastSynced = "";
  let inFlight;
  let debounce;
  const syncMessages = () => {
    if (lastSynced === sessionID)
      return;
    lastSynced = sessionID;
    try {
      context.data.session.message.sync(sessionID).then(() => context.data.session.message.invalidate(sessionID)).catch(() => {});
    } catch {}
  };
  const analyze = async () => {
    if (!mounted)
      return;
    if (!sessionID) {
      currentKey = "";
      setRows(null);
      setPhase("nouser");
      return;
    }
    let messages = [];
    try {
      messages = context.data.session.message.list(sessionID) ?? [];
    } catch {
      messages = [];
    }
    const last = lastUserMessage(messages);
    const text = messageText(last);
    const hash = messageHash(text, options.questionSetVersion);
    const messageID = last?.id ?? hash;
    const key = `${sessionID}\x00${messageID}\x00${hash}`;
    if (key !== currentKey) {
      currentKey = key;
      pendingKey = "";
      inFlight?.abort();
      inFlight = undefined;
      setRows(null);
    }
    if (!last || text.trim().length === 0) {
      setPhase("nouser");
      syncMessages();
      return;
    }
    let cached = null;
    try {
      cached = readCache(cache.entries, {
        messageID,
        hash,
        version: options.questionSetVersion,
        now: Date.now(),
        ttlMs
      });
    } catch {
      cached = null;
    }
    if (cached) {
      setRows({ pitfalls: cached.pitfalls, checks: cached.checks });
      setPhase("ready");
      return;
    }
    if (pendingKey === key)
      return;
    pendingKey = key;
    const controller = new AbortController;
    inFlight = controller;
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    setPhase("loading");
    const input = {
      messageID,
      text,
      model: options.model,
      questionSetVersion: options.questionSetVersion,
      maxTokens: options.maxMessageTokens,
      timeoutMs: options.timeoutMs
    };
    const location = (() => {
      try {
        const candidates = [context.data.session.get(sessionID)?.location, context.location, context.data.location.default()];
        for (const candidate of candidates) {
          const directory = candidate?.directory;
          if (typeof directory === "string" && directory.length > 0)
            return { directory };
        }
      } catch {}
      return;
    })();
    trace("rpc call", { sessionID, input, location });
    try {
      const result = await callWithRetry(() => context.client.rpc(Pitfalls).analyze(input, {
        signal: controller.signal,
        location
      }), controller.signal);
      trace("rpc ok", { state: result.state, reason: result.reason, checks: result.annotation?.checks });
      if (inFlight !== controller)
        return;
      if (result.state === "skipped" || result.state === "error") {
        setReason(result.reason ?? "unavailable");
        setPhase("failed");
        return;
      }
      const annotation = result.annotation;
      try {
        Promise.resolve(updateCache((draft) => {
          draft.entries = writeCache(draft.entries, annotation, {
            now: Date.now(),
            ttlMs,
            maxEntries: options.cacheMaxEntries
          });
        })).catch(() => {});
      } catch {}
      setRows({ pitfalls: annotation.pitfalls, checks: annotation.checks });
      setPhase("ready");
    } catch (error) {
      trace("rpc error", error);
      if (inFlight !== controller)
        return;
      setReason(reasonOf(error));
      setPhase("failed");
    } finally {
      clearTimeout(timer);
      if (inFlight === controller) {
        inFlight = undefined;
        pendingKey = "";
      }
    }
  };
  const schedule = () => {
    if (debounce)
      clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = undefined;
      analyze();
    }, DEBOUNCE_MS);
  };
  const onEvent = (event) => {
    const id = event?.data?.sessionID;
    if (typeof id === "string" && id !== sessionID)
      return;
    schedule();
  };
  let subscribed = false;
  try {
    context.data.on("session.message.content.updated", onEvent);
    context.data.on("session.status", onEvent);
    subscribed = true;
  } catch {
    subscribed = false;
  }
  trace("controller ready", {
    subscribed,
    clientKeys: Object.keys(context.client ?? {}),
    rpc: typeof context.client?.rpc
  });
  const poll = subscribed ? undefined : setInterval(() => void analyze(), FALLBACK_POLL_MS);
  return {
    phase,
    reason,
    rows,
    view,
    maxChips: options.maxChips,
    toggle() {
      try {
        Promise.resolve(updateView((draft) => {
          draft.open = !draft.open;
        })).catch(() => {});
      } catch {}
    },
    mount(id) {
      if (id !== sessionID) {
        sessionID = id;
        lastSynced = "";
      }
      mounted = true;
      trace("mount", { sessionID: id });
      analyze();
    },
    unmount() {
      mounted = false;
      if (debounce)
        clearTimeout(debounce);
      inFlight?.abort();
      inFlight = undefined;
      pendingKey = "";
    },
    dispose() {
      if (poll)
        clearInterval(poll);
    }
  };
}
function Section(props) {
  const context = usePlugin();
  const colors = createMemo(() => resolveColors(context.theme));
  const dot = (severity) => severity === "error" ? colors().error : severity === "warn" ? colors().warning : colors().muted;
  createEffect(() => props.controller.mount(props.sessionID));
  onCleanup(() => props.controller.unmount());
  const shown = createMemo(() => (props.controller.rows()?.pitfalls ?? []).slice(0, props.controller.maxChips));
  const hidden = createMemo(() => {
    const all = props.controller.rows()?.pitfalls.length ?? 0;
    return Math.max(0, all - shown().length);
  });
  return /* @__PURE__ */ jsxs("box", {
    flexDirection: "column",
    children: [
      /* @__PURE__ */ jsxs("box", {
        flexDirection: "row",
        gap: 1,
        onMouseDown: () => props.controller.toggle(),
        children: [
          /* @__PURE__ */ jsx("text", {
            flexShrink: 0,
            ...fg(colors().muted),
            children: props.controller.view.open ? "\u25BC" : "\u25B6"
          }),
          /* @__PURE__ */ jsx("text", {
            ...fg(colors().text),
            children: /* @__PURE__ */ jsx("b", {
              children: "Pitfalls"
            })
          }),
          /* @__PURE__ */ jsx(Show, {
            when: !props.controller.view.open && (props.controller.rows()?.pitfalls.length ?? 0) > 0,
            children: /* @__PURE__ */ jsxs("text", {
              ...fg(colors().muted),
              children: [
                "(",
                props.controller.rows()?.pitfalls.length,
                ")"
              ]
            })
          })
        ]
      }),
      /* @__PURE__ */ jsx(Show, {
        when: props.controller.view.open,
        children: /* @__PURE__ */ jsxs("box", {
          flexDirection: "column",
          children: [
            /* @__PURE__ */ jsx(Show, {
              when: props.controller.phase() === "nouser",
              children: /* @__PURE__ */ jsx("text", {
                ...fg(colors().muted),
                children: "No message"
              })
            }),
            /* @__PURE__ */ jsx(Show, {
              when: props.controller.phase() === "loading",
              children: /* @__PURE__ */ jsx("text", {
                ...fg(colors().muted),
                children: "Analyzing\u2026"
              })
            }),
            /* @__PURE__ */ jsx(Show, {
              when: props.controller.phase() === "failed",
              children: /* @__PURE__ */ jsx("text", {
                ...fg(colors().muted),
                children: props.controller.reason()
              })
            }),
            /* @__PURE__ */ jsx(Show, {
              when: props.controller.phase() === "ready" && (props.controller.rows()?.pitfalls.length ?? 0) === 0,
              children: /* @__PURE__ */ jsx("text", {
                ...fg(colors().success),
                children: "No pitfalls"
              })
            }),
            /* @__PURE__ */ jsx(For, {
              each: shown(),
              children: (pitfall) => /* @__PURE__ */ jsxs("box", {
                flexDirection: "row",
                gap: 1,
                children: [
                  /* @__PURE__ */ jsx("text", {
                    flexShrink: 0,
                    ...fg(dot(pitfall.severity)),
                    children: "\u2022"
                  }),
                  /* @__PURE__ */ jsx("text", {
                    ...fg(colors().text),
                    wrapMode: "none",
                    truncate: true,
                    flexGrow: 1,
                    flexShrink: 1,
                    minWidth: 0,
                    children: pitfall.label
                  })
                ]
              })
            }),
            /* @__PURE__ */ jsx(Show, {
              when: hidden() > 0,
              children: /* @__PURE__ */ jsxs("text", {
                ...fg(colors().muted),
                children: [
                  hidden(),
                  " more"
                ]
              })
            }),
            /* @__PURE__ */ jsx(Show, {
              when: props.controller.phase() === "ready" && (props.controller.rows()?.checks ?? TOTAL_CHECKS) < TOTAL_CHECKS,
              children: /* @__PURE__ */ jsxs("text", {
                ...fg(colors().muted),
                children: [
                  props.controller.rows()?.checks,
                  "/",
                  TOTAL_CHECKS,
                  " checks"
                ]
              })
            })
          ]
        })
      })
    ]
  });
}
var tui_default = Plugin.define({
  id: "opencode.prompt-pitfalls.tui",
  setup(context) {
    const controller = createController(context);
    const slot = context.ui.slot({
      append: "sidebar.content",
      render: ({ sessionID }) => /* @__PURE__ */ jsx(Section, {
        controller,
        sessionID
      })
    });
    return () => {
      controller.dispose();
      slot();
    };
  }
});
export {
  tui_default as default
};
