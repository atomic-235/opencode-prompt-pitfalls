# opencode-prompt-pitfalls

An [OpenCode](https://opencode.ai) V2 plugin that adds a **Pitfalls** section to the
session sidebar. It reads your last user message, asks a decision model twelve
questions about it, and lists only the problems it is confident about.

- One `append` to the `sidebar.content` slot; the host owns visibility and width.
- Collapsible like the built-in MCP section, with the state persisted.
- Manual clarify: click **Clarify…** or run `/clarify-pitfalls` to have the
  current agent ask you a question-tool form covering the last raised pitfalls.
- Nothing is sent when the text looks like it contains a secret.

## Screenshots

A one-line request gets flagged:

![Pitfalls panel showing five chips for "fix the bug"](docs/screenshots/negative.png)

A specified request stays clean:

![Pitfalls panel showing no pitfalls for a specified prompt](docs/screenshots/positive.png)

## The twelve checks

| Check | Flagged when |
| --- | --- |
| no clear goal | the message has no single goal (yes/no ≤ 0.25) |
| deliverable unclear | no deliverable named, or the pick is very uncertain |
| scope open | no in/out of scope |
| no constraints | no hard constraints or exclusions |
| no acceptance criteria | no way to judge the result |
| no evidence standard | no evidence, sources or verification required |
| relies on assumptions | relies on unstated facts (yes/no ≥ 0.75) |
| multiple tasks | more than one independent task (yes/no ≥ 0.75) |
| unresolved reference | "that", "previous" and similar (yes/no ≥ 0.75) |
| no output contract | no output format named, or the pick is very uncertain |
| contradictory requirements | requirements conflict (yes/no ≥ 0.75) |
| irreversible action unspecified | risky action without approval (yes/no ≥ 0.75) |

A check is shown only when the problem side is at least 0.75 confident, so
borderline answers stay silent.

## Clarify

Pitfalls stays passive until you trigger it:

1. Send a prompt and look at the Pitfalls section.
2. If you want to clarify, stop the current agent if it is still working.
3. Click **Clarify…** under the chips or run `/clarify-pitfalls`.

The plugin sends the current session a short instruction telling the agent to
use the built-in `question` tool for the raised pitfalls. The agent asks one
question per pitfall with concrete options, waits for your answers in the
native form, and continues with them. The sidebar action passes the exact
pitfalls currently shown; the command re-analyses the last user message when it
has to. No extra model call is made by the plugin in the background and the
plugin does not create forms itself. Secret texts are still skipped before any
analysis call.

## Backends

The questions use the System One decision contract (`noul` and `choice`
questions, answers keyed by question id). The same set runs on three backends:

| `backend` | Endpoint | Credential | Default model |
| --- | --- | --- | --- |
| `venice` (default) | `POST https://api.venice.ai/api/v1/decisions` | `VENICE_API_KEY` | `jev-latest` |
| `typesafe` | `POST https://api.typesafe.ai/v1/systemone` | `TYPESAFE_API_KEY` | `jev-latest` |
| `opencode` | `ctx.experimental.generate.decisions` | none | `jev-1.13` |

## Install

```sh
opencode plugin add opencode-prompt-pitfalls
```

Or point at a checkout:

```jsonc
{
  "plugins": [
    {
      "package": "../opencode-prompt-pitfalls",
      "options": { "backend": "venice" }
    }
  ]
}
```

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `backend` | `venice` | `venice`, `typesafe` or `opencode` |
| `model` | per backend | decision model id |
| `baseURL` | per backend | override the HTTP endpoint |
| `questionSetVersion` | `pitfalls-v1` | cache key for the question set |
| `maxMessageTokens` | `8000` | analysis truncation, four characters per token |
| `contextMessages` | `5` | preceding messages sent as context; `0` sends only the reviewed message |
| `timeoutMs` | `10000` | decision call timeout |
| `cacheTtlMinutes` | `1440` | annotation cache lifetime |
| `cacheMaxEntries` | `200` | annotation cache size |
| `maxChips` | `6` | rows shown before `N more` |
| `redactSecrets` | `true` | skip the remote call when a secret shape is present |
| `logging` | `false` | trace log of every call, trigger and error, in both parts |
| `logFile` | `$TMPDIR/opencode-prompt-pitfalls.log` | where the trace goes |

Options only apply when the plugin is declared with an `options` object;
auto-discovered plugins run on the defaults. The TUI part does not receive
plugin options from the host, so it reads `logging` and `logFile` from the
server part through the RPC.

## Privacy

The last user message is sent inside a `<message>` block, preceded by up to
`contextMessages` earlier messages of the session in a `<conversation>` block.
Nothing else is sent: no attachments, no tool output, no system prompt, no
file contents. History is trimmed first when the text exceeds
`maxMessageTokens`, so the reviewed message is only cut when it alone does not
fit. API keys, JWTs, PEM blocks, bearer tokens and `.env`-style assignments are
detected locally and the remote call is skipped. Jev on Venice is anonymized by
Venice; the provider may still retain prompt data.

## Development

```sh
nix develop
bun test
```

The TUI part is compiled to JSX-free output so it also works when installed from
npm or a Git spec, where OpenCode skips its Solid transform under
`node_modules`:

```sh
bun build ./src/tui.tsx --target=bun \
  --jsx-import-source @opentui/solid --jsx-runtime automatic \
  --outfile dist/tui.js \
  --external solid-js --external '@opentui/*' --external '@opencode/*'
```

Commit `dist/tui.js` with the change; the package deliberately declares no
dependencies or scripts, because every import is a host-resolved runtime
specifier and Git-spec installs fail on packages with build scripts.

The logic and theme resolution are pure and covered by `bun test`; the TUI part
is exercised in a running OpenCode.

### Evaluation against the real backend

`src/eval.test.ts` sends real prompts to the decision backend and checks a
fully specified prompt, a one-word prompt, a destructive one, and an A/A case
that analyses the same prompt twice. It needs a credential and spends tokens,
so it is opt-in:

```sh
PITFALLS_EVAL=1 bun test src/eval.test.ts
```
