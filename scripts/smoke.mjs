// Runtime test inside a real OpenCode server: the plugin must become active
// with both parts, and its RPC must answer through the configured backend.
//
// Usage: node scripts/smoke.mjs
// The decision backend is a local mock, so no credentials are needed.

import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Usage: node scripts/smoke.mjs [packed]
// Default loads the plugin from source. `packed` stages it under a
// node_modules directory, the layout an npm install produces, which is where
// the host skips its Solid transform.

const packed = process.argv.includes("packed")
const repo = resolve(import.meta.dirname, "..")
const root = mkdtempSync(join(tmpdir(), "pitfalls-smoke-"))
const project = join(root, "project")
const mockPort = 4500 + Math.floor(Math.random() * 400)
const password = "smoke-password"

let packagePath = repo
if (packed) {
  packagePath = join(root, "install", "node_modules", "opencode-prompt-pitfalls")
  mkdirSync(packagePath, { recursive: true })
  for (const entry of ["package.json", "README.md", "LICENSE", "src", "dist"]) {
    cpSync(join(repo, entry), join(packagePath, entry), { recursive: true })
  }
}

const ids = [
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
]
const answers = {}
for (const id of ids) {
  answers[id] =
    id === "deliverable" || id === "output"
      ? { type: "choice", choice: "list", probabilities: { list: 1 }, confidence: 0.9 }
      : { type: "noul", noul: id === "goal" ? 0.1 : 0.5 }
}

const seen = []
const mock = createServer((request, response) => {
  let body = ""
  request.on("data", (chunk) => (body += chunk))
  request.on("end", () => {
    seen.push(JSON.parse(body || "{}"))
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ model: "jev-latest", answers, usage: { input_tokens: 1, output_tokens: 1 } }))
  })
})
await new Promise((done) => mock.listen(mockPort, "127.0.0.1", done))

const { mkdirSync: makeDir } = await import("node:fs")
makeDir(project, { recursive: true })
writeFileSync(
  join(root, "opencode.json"),
  JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    plugins: [
      {
        package: packagePath,
        options: { backend: "venice", baseURL: `http://127.0.0.1:${mockPort}/decisions`, logging: true },
      },
    ],
  }),
)

const env = {
  ...process.env,
  // The mock backend ignores the header; the plugin only checks that a key exists.
  VENICE_API_KEY: "smoke-key",
  TYPESAFE_API_KEY: "smoke-key",
  OPENCODE_SERVER_PASSWORD: password,
  XDG_CONFIG_HOME: root,
  XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"),
  XDG_CACHE_HOME: join(root, "cache"),
}

const server = spawn("opencode", ["serve", "--port", "0", "--hostname", "127.0.0.1"], {
  cwd: project,
  env,
  stdio: ["ignore", "pipe", "pipe"],
})

let logs = ""
let base = ""
server.stdout.on("data", (chunk) => {
  logs += chunk
  const match = /server listening on (http:\/\/\S+)/.exec(logs)
  if (match) base = match[1]
})
server.stderr.on("data", (chunk) => (logs += chunk))

const auth = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
const headers = { "content-type": "application/json", "x-opencode-directory": project, ...auth }
const wait = (ms) => new Promise((done) => setTimeout(done, ms))

const fail = (message) => {
  console.error(`smoke: ${message}`)
  if (logs.trim()) console.error(logs.split("\n").slice(-25).join("\n"))
  server.kill("SIGTERM")
  mock.close()
  process.exit(1)
}

for (let attempt = 0; attempt < 120 && !base; attempt += 1) await wait(250)
if (!base) fail("server never reported a listening URL")

// The plugin registers per location; wait until the host reports it active with
// both parts before touching the RPC (anomalyco/opencode#58438, #63280).
let plugin
for (let attempt = 0; attempt < 120; attempt += 1) {
  try {
    const response = await fetch(`${base}/api/plugin`, { headers })
    if (response.ok) {
      const payload = await response.json()
      const list = Array.isArray(payload) ? payload : (payload?.data ?? payload?.plugins ?? [])
      plugin = list.find((entry) => String(entry?.id ?? "").includes("prompt-pitfalls"))
      if (plugin?.state?.status === "active" && plugin?.features?.server && plugin?.features?.tui) break
    }
  } catch {
    // server still booting
  }
  await wait(500)
}
if (!plugin) fail("plugin was not listed by the host")
if (plugin.state?.status !== "active") fail(`plugin state is ${plugin.state?.status}: ${plugin.state?.error ?? ""}`)
if (!plugin.features?.server || !plugin.features?.tui) {
  fail(`expected server and tui parts, got ${JSON.stringify(plugin.features)}`)
}

let output
for (let attempt = 0; attempt < 10; attempt += 1) {
  const response = await fetch(`${base}/api/rpc/pitfalls/analyze`, {
    method: "POST",
    headers,
    body: JSON.stringify({ input: { messageID: "smoke", text: "implement" } }),
  })
  const payload = await response.json().catch(() => null)
  if (response.ok && payload?.output) {
    output = payload.output
    break
  }
  await wait(500)
}
if (!output) fail("rpc call never succeeded")
if (output.state !== "ready") fail(`expected state ready, got ${output.state} (${output.reason ?? ""})`)
if (output.annotation.checks !== 12) fail(`expected 12 checks, got ${output.annotation.checks}`)
if (!output.annotation.pitfalls.some((pitfall) => pitfall.id === "goal")) {
  fail(`expected the goal pitfall, got ${JSON.stringify(output.annotation.pitfalls)}`)
}
if (seen.length === 0 || Object.keys(seen[0].questions ?? {}).length !== 12) {
  fail(`backend did not receive the twelve questions: ${JSON.stringify(seen[0]?.questions ?? null)}`)
}
if (/plugin operation failed|Cannot find package/.test(logs)) fail("plugin reported a load failure")

server.kill("SIGTERM")
mock.close()
console.log(
  `smoke: ok (${packed ? "packed" : "source"}) — plugin active with server and tui parts, rpc answered, twelve questions reached the backend`,
)
