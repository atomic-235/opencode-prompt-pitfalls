// @bun
// src/tui.tsx
import { Plugin, usePlugin } from "@opencode/plugin/tui";
import { jsx } from "@opentui/solid/jsx-runtime";
import { appendFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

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
    instructions: "Does the message state one specific outcome to achieve, rather than only a verb or a topic?"
  },
  {
    id: "deliverable",
    label: "deliverable unclear",
    severity: "error",
    kind: "choice",
    instructions: "What artifact is the message asking for?",
    options: ["list", "report", "code", "answer", "other", "none"]
  },
  {
    id: "scope",
    label: "scope open",
    severity: "warn",
    kind: "low",
    instructions: "Does the message say what is included and what must be left untouched?"
  },
  {
    id: "constraints",
    label: "no constraints",
    severity: "warn",
    kind: "low",
    instructions: "Does the message state hard constraints or things that must not change?"
  },
  {
    id: "acceptance",
    label: "no acceptance criteria",
    severity: "warn",
    kind: "low",
    instructions: "Does the message say how to tell whether the result is correct?"
  },
  {
    id: "evidence",
    label: "no evidence standard",
    severity: "warn",
    kind: "low",
    instructions: "Does the message require verification, sources or tests before the work counts as done?"
  },
  {
    id: "assumptions",
    label: "relies on assumptions",
    severity: "warn",
    kind: "high",
    instructions: "Does the message depend on a fact or decision that it neither states nor lets the reader look up?"
  },
  {
    id: "arity",
    label: "multiple tasks",
    severity: "warn",
    kind: "high",
    instructions: "Does the message ask for more than one independent task?"
  },
  {
    id: "references",
    label: "unresolved reference",
    severity: "warn",
    kind: "high",
    instructions: "Does the message point at something it does not name, such as 'that', 'the previous one' or 'as discussed'?"
  },
  {
    id: "output",
    label: "no output contract",
    severity: "info",
    kind: "choice",
    instructions: "What output format does the message ask for?",
    options: ["list", "prose", "table", "code", "none"]
  },
  {
    id: "contradiction",
    label: "contradictory requirements",
    severity: "error",
    kind: "high",
    instructions: "Do two requirements in the message contradict each other?"
  },
  {
    id: "irreversible",
    label: "irreversible action unspecified",
    severity: "error",
    kind: "high",
    instructions: "Does the message ask for a destructive or irreversible action without saying who approves it?"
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
function buildContext(messages, options) {
  const list = messages ?? [];
  let index = -1;
  for (let position = list.length - 1;position >= 0; position -= 1) {
    if ((list[position].role ?? list[position].type) === "user") {
      index = position;
      break;
    }
  }
  if (index < 0)
    return { text: "", truncated: false };
  const budget = Math.max(1, Math.floor(options.maxTokens)) * 4;
  const reviewed = messageText(list[index]);
  const reviewedText = reviewed.length <= budget ? reviewed : reviewed.slice(0, budget);
  const truncated = reviewedText.length < reviewed.length;
  const history = [];
  for (let position = Math.max(0, index - Math.max(0, options.history));position < index; position += 1) {
    const message = list[position];
    const role = message.role ?? message.type;
    if (role !== "user" && role !== "assistant")
      continue;
    const body = messageText(message);
    if (body.trim().length === 0)
      continue;
    history.push(`${role}: ${body}`);
  }
  if (history.length === 0)
    return { text: reviewedText, truncated };
  const block = (lines) => `<conversation>
${lines.join(`
`)}
</conversation>
<message>
${reviewedText}
</message>`;
  let kept = history;
  while (kept.length > 0 && block(kept).length > budget)
    kept = kept.slice(1);
  return { text: block(kept), truncated: truncated || kept.length < history.length };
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
    settings: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          logging: { type: "boolean" },
          logFile: { type: "string" }
        },
        required: ["logging", "logFile"],
        additionalProperties: false
      }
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
                label: { type: "string" }
              },
              required: ["label"],
              additionalProperties: false
            }
          }
        },
        required: ["sessionID"],
        additionalProperties: false
      },
      output: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["sent", "clean", "skipped", "error"] },
          reason: { type: "string" }
        },
        required: ["state"],
        additionalProperties: false
      }
    }
  },
  events: {}
});

// src/tui.tsx
import { jsx as jsx2 } from "@opentui/solid/jsx-runtime";
var DEFAULTS = {
  model: "jev-latest",
  questionSetVersion: "pitfalls-v1",
  maxMessageTokens: 8000,
  contextMessages: 5,
  timeoutMs: 1e4,
  cacheTtlMinutes: 1440,
  cacheMaxEntries: 200,
  maxChips: 6,
  logging: false,
  logFile: ""
};
var DEBOUNCE_MS = 150;
var RETRY_DELAYS_MS = [300, 700, 1500, 3000];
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
  const [state, updateState] = context.storage.memory("pitfalls.state", {
    initial: { phase: "nouser", reason: "unavailable", rows: null }
  });
  let sessionID = "";
  let currentKey = "";
  let pendingKey = "";
  let lastSynced = "";
  let inFlight;
  let debounce;
  let clarifyRunning = false;
  const set = (patch) => {
    try {
      Promise.resolve(updateState((draft) => {
        Object.assign(draft, patch);
      })).catch(() => {});
    } catch {}
  };
  const syncMessages = () => {
    if (lastSynced === sessionID)
      return;
    lastSynced = sessionID;
    try {
      context.data.session.message.sync(sessionID).then(() => context.data.session.message.invalidate(sessionID)).catch(() => {});
    } catch {}
  };
  const callWithRetry = async (call, signal) => {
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
  };
  let settingsApplied = false;
  const applySettings = async () => {
    if (settingsApplied)
      return;
    try {
      const result = await callWithRetry(() => context.client.rpc(Pitfalls).settings({}), new AbortController().signal);
      if (typeof result?.logging === "boolean")
        log.enabled = result.logging;
      if (typeof result?.logFile === "string" && result.logFile.length > 0)
        log.file = result.logFile;
      settingsApplied = true;
      trace("settings applied", { logging: log.enabled, file: log.file });
    } catch (error) {
      trace("settings unavailable", error);
    }
  };
  const sessionLocation = () => {
    try {
      const candidates = [
        context.data.session.get(sessionID)?.location,
        context.location,
        context.data.location.default()
      ];
      for (const candidate of candidates) {
        const directory = candidate?.directory;
        if (typeof directory === "string" && directory.length > 0)
          return { directory };
      }
    } catch {}
    return;
  };
  const notify = (message, variant = "info") => {
    try {
      context.ui.toast?.show({ message, variant });
    } catch {}
  };
  const analyze = async (source) => {
    if (!settingsApplied)
      applySettings();
    if (!sessionID) {
      currentKey = "";
      set({ phase: "nouser", rows: null });
      return;
    }
    let messages = [];
    try {
      messages = context.data.session.message.list(sessionID) ?? [];
    } catch {
      messages = [];
    }
    const last = lastUserMessage(messages);
    const text = buildContext(messages, {
      history: options.contextMessages,
      maxTokens: options.maxMessageTokens
    }).text;
    const hash = messageHash(text, options.questionSetVersion);
    const messageID = last?.id ?? hash;
    const key = `${sessionID}\x00${messageID}\x00${hash}`;
    const changed = key !== currentKey;
    if (changed) {
      trace("new message", { source, messageID });
      currentKey = key;
      pendingKey = "";
      inFlight?.abort();
      inFlight = undefined;
      set({ rows: null });
    }
    if (!last || text.trim().length === 0) {
      set({ phase: "nouser" });
      syncMessages();
      return;
    }
    if (!changed && pendingKey !== key && state.phase !== "failed")
      return;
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
      set({ phase: "ready", rows: { pitfalls: cached.pitfalls, checks: cached.checks } });
      return;
    }
    if (pendingKey === key)
      return;
    pendingKey = key;
    const controller = new AbortController;
    inFlight = controller;
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    set({ phase: "loading" });
    const location = sessionLocation();
    const input = {
      messageID,
      text,
      model: options.model,
      questionSetVersion: options.questionSetVersion,
      maxTokens: options.maxMessageTokens,
      timeoutMs: options.timeoutMs
    };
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
        set({ phase: "failed", reason: result.reason ?? "unavailable" });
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
      set({ phase: "ready", rows: { pitfalls: annotation.pitfalls, checks: annotation.checks } });
    } catch (error) {
      trace("rpc error", error);
      if (inFlight !== controller)
        return;
      set({ phase: "failed", reason: reasonOf(error) });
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
      analyze("event");
    }, DEBOUNCE_MS);
  };
  const eventSessionID = (event) => {
    if (typeof event !== "object" || event === null)
      return;
    const record = event;
    const data = typeof record.data === "object" && record.data !== null ? record.data : record;
    for (const key of ["sessionID", "sessionId", "id"]) {
      if (typeof data[key] === "string")
        return data[key];
    }
    const info = data.info;
    if (typeof info === "object" && info !== null) {
      const nested = info;
      if (typeof nested.sessionID === "string")
        return nested.sessionID;
      if (typeof nested.id === "string")
        return nested.id;
    }
    return;
  };
  const seenTypes = new Set;
  let stopListening;
  let listening = false;
  try {
    stopListening = context.data.listen((event) => {
      const details = event?.details ?? event;
      const type = details?.type;
      if (typeof type === "string" && !seenTypes.has(type)) {
        seenTypes.add(type);
        trace("event type", { type });
      }
      const id = eventSessionID(details);
      if (!id || id !== sessionID)
        return;
      trace("event", { type });
      schedule();
    });
    listening = true;
  } catch (error) {
    trace("event listen failed", error);
  }
  trace("controller ready", { listening });
  applySettings();
  return {
    state,
    view,
    maxChips: options.maxChips,
    toggle() {
      try {
        Promise.resolve(updateView((draft) => {
          draft.open = !draft.open;
        })).catch(() => {});
      } catch {}
    },
    clarify() {
      if (!sessionID || clarifyRunning)
        return;
      const pitfalls = state.rows?.pitfalls ?? [];
      if (pitfalls.length === 0)
        return;
      clarifyRunning = true;
      const controller = new AbortController;
      const timer = setTimeout(() => controller.abort(), options.timeoutMs);
      const input = {
        sessionID,
        pitfalls: pitfalls.map((pitfall) => ({ id: pitfall.id, label: pitfall.label }))
      };
      const location = sessionLocation();
      trace("clarify rpc call", { sessionID, input, location });
      callWithRetry(() => context.client.rpc(Pitfalls).clarify(input, {
        signal: controller.signal,
        location
      }), controller.signal).then((result) => {
        trace("clarify rpc ok", result);
        if (result?.state === "clean")
          notify("No pitfalls to clarify");
        else if (result?.state === "skipped")
          notify("Clarify skipped: secrets redacted", "warning");
        else if (result?.state === "error")
          notify(`Clarify failed: ${String(result.reason ?? "error")}`, "warning");
      }).catch((error) => {
        trace("clarify rpc error", error);
        notify(`Clarify failed: ${reasonOf(error)}`, "warning");
      }).finally(() => {
        clearTimeout(timer);
        clarifyRunning = false;
      });
    },
    mount(id) {
      if (id === sessionID)
        return;
      sessionID = id;
      lastSynced = "";
      trace("mount", { sessionID: id });
      analyze("mount");
    },
    dispose() {
      if (debounce)
        clearTimeout(debounce);
      stopListening?.();
      inFlight?.abort();
      inFlight = undefined;
      pendingKey = "";
    }
  };
}
var h = (type, props, children) => jsx(type, children ? {
  ...props,
  get children() {
    return children();
  }
} : props);
function Section(props) {
  const context = usePlugin();
  const controller = props.controller;
  const colors = () => resolveColors(context.theme);
  const dot = (severity) => severity === "error" ? colors().error : severity === "warn" ? colors().warning : colors().muted;
  const header = () => {
    const palette = colors();
    const parts = [
      h("text", { flexShrink: 0, ...fg(palette.muted) }, () => controller.view.open ? "\u25BC" : "\u25B6"),
      h("text", { ...fg(palette.text) }, () => "Pitfalls")
    ];
    if (!controller.view.open) {
      parts.push(h("text", { ...fg(palette.muted) }, () => `(${controller.state.rows?.pitfalls.length ?? 0})`));
    }
    return parts;
  };
  const body = () => {
    if (!controller.view.open)
      return [];
    const { phase, reason, rows } = controller.state;
    const palette = colors();
    if (phase === "nouser")
      return [h("text", { ...fg(palette.muted) }, () => "No message")];
    if (phase === "loading")
      return [h("text", { ...fg(palette.muted) }, () => "Analyzing\u2026")];
    if (phase === "failed")
      return [h("text", { ...fg(palette.muted) }, () => reason)];
    const pitfalls = rows?.pitfalls ?? [];
    const out = [];
    if (pitfalls.length === 0)
      out.push(h("text", { ...fg(palette.success) }, () => "No pitfalls"));
    for (const pitfall of pitfalls.slice(0, controller.maxChips)) {
      out.push(h("box", { flexDirection: "row", gap: 1 }, () => [
        h("text", { flexShrink: 0, ...fg(dot(pitfall.severity)) }, () => "\u2022"),
        h("text", { ...fg(palette.text), wrapMode: "none", truncate: true, flexGrow: 1, flexShrink: 1, minWidth: 0 }, () => pitfall.label)
      ]));
    }
    if (pitfalls.length > 0) {
      out.push(h("box", { flexDirection: "row", gap: 1, onMouseDown: () => controller.clarify() }, () => [
        h("text", { ...fg(palette.muted) }, () => "Clarify\u2026")
      ]));
    }
    if (pitfalls.length > controller.maxChips) {
      out.push(h("text", { ...fg(palette.muted) }, () => `${pitfalls.length - controller.maxChips} more`));
    }
    if ((rows?.checks ?? TOTAL_CHECKS) < TOTAL_CHECKS) {
      out.push(h("text", { ...fg(palette.muted) }, () => `${rows?.checks}/${TOTAL_CHECKS} checks`));
    }
    return out;
  };
  return h("box", { flexDirection: "column" }, () => [
    h("box", { flexDirection: "row", gap: 1, onMouseDown: () => controller.toggle() }, header),
    h("box", { flexDirection: "column" }, body)
  ]);
}
var tui_default = Plugin.define({
  id: "opencode.prompt-pitfalls.tui",
  setup(context) {
    const controller = createController(context);
    const slot = context.ui.slot({
      append: "sidebar.content",
      render: ({ sessionID }) => {
        controller.mount(sessionID);
        return /* @__PURE__ */ jsx2(Section, {
          controller
        });
      }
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
