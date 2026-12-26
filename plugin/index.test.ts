import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import { PolicyStore, ToolEnv, Vault } from "oc-secure-kit"
import plugin, { createPlugin, parseOptions, PLUGIN_ID } from "./index.js"
import { startFakeHf, type FakeHf } from "./testhf.js"

const dirs: string[] = []
let fake: FakeHf
/** The plugin's own hf, git and git-lfs, installed once per tools version and shared by the test runs. */
const TOOLS_DIR = fileURLToPath(new URL("../.local/test-tools/", import.meta.url))
const tools = () => new ToolEnv({ plugin: "oc-huggingface", manifestDir: fileURLToPath(new URL("../tools/", import.meta.url)), dir: TOOLS_DIR })
before(async () => {
  await tools().ensure(line => console.log(line))
  fake = await startFakeHf()
})
after(async () => { await fake.stop(); await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))) })

type Effect = "allow" | "ask" | "deny"
type Tool = { name: string; description: string; execute: (input: unknown, context: unknown) => Promise<{ content: string }> }

async function host(reply: "approve" | "reject" = "approve", options: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ochf-"))
  dirs.push(dir)
  const hooks = { evaluate: [] as any[], before: [] as any[], after: [] as any[], shell: [] as any[] }
  const transforms: ((editor: any) => void)[] = []
  const skillTransforms: ((editor: any) => void)[] = []
  const tools = new Map<string, Tool>()
  const skills: { id: string; content: string }[] = []
  const prompts: { action: string; resources: string[]; metadata?: Record<string, unknown> }[] = []
  let rpc: any
  const registration = (list: unknown[], item: unknown) => { list.push(item); return { dispose: async () => { const i = list.indexOf(item); if (i >= 0) list.splice(i, 1) } } }
  const rebuild = () => { tools.clear(); for (const transform of transforms) transform({ add: (tool: Tool) => tools.set(tool.name, tool) }) }
  const rebuildSkills = () => { skills.length = 0; for (const transform of skillTransforms) transform({ add: (skill: any) => skills.push(skill) }) }
  const ctx = {
    options: { dataDirectory: dir, toolsDirectory: TOOLS_DIR, mcpUrl: fake.mcpUrl, hubUrl: fake.base, ...options },
    session: { get: async () => ({ parentID: undefined, location: { directory: dir } }), hook: async () => ({ dispose: async () => {} }) },
    permission: {
      hook: async (_: string, callback: any) => registration(hooks.evaluate, callback),
      assert: async (input: any) => {
        const event = { ...input, effect: "allow" as Effect }
        for (const hook of hooks.evaluate) await hook(event)
        if (event.effect === "deny") throw new Error(event.message ?? "denied")
        if (event.effect === "ask") { prompts.push({ action: input.action, resources: input.resources, metadata: input.metadata }); if (reply === "reject") throw new Error("rejected by user") }
      },
    },
    tool: {
      transform: async (callback: any) => { transforms.push(callback); rebuild(); return { dispose: async () => { transforms.splice(transforms.indexOf(callback), 1); rebuild() } } },
      reload: async () => rebuild(),
      hook: async (name: string, callback: any) => registration(name === "execute.before" ? hooks.before : hooks.after, callback),
    },
    shell: { hook: async (_: string, callback: any) => registration(hooks.shell, callback) },
    skill: {
      transform: async (callback: any) => { skillTransforms.push(callback); rebuildSkills(); return { dispose: async () => { skillTransforms.splice(skillTransforms.indexOf(callback), 1); rebuildSkills() } } },
      reload: async () => rebuildSkills(),
    },
    event: { subscribe: () => (async function* () {})() },
    agent: { list: async () => ({ data: [{ id: "build", name: "build", mode: "primary", hidden: false }] }) },
    rpc: { register: async (_: unknown, handlers: any) => { rpc = handlers; return { dispose: async () => { rpc = undefined } } } },
  }
  const cleanup = await createPlugin().setup(ctx as unknown as Plugin.Context) as () => Promise<void>
  let n = 0
  const context = (agent: string) => ({ sessionID: "s", agent, messageID: "m", id: `c${++n}`, signal: new AbortController().signal, progress: async () => {} })
  const finish = async (event: any) => { for (const hook of hooks.after) await hook(event); return event }
  const call = async (name: string, input: unknown, agent = "build") => {
    const tool = tools.get(name)
    if (!tool) throw new Error(`no tool ${name}`)
    const c = context(agent)
    let event: any
    try { event = { tool: name, id: c.id, input, status: "completed", result: await tool.execute(input, c) } }
    catch (error) { event = { tool: name, id: c.id, input, status: "error", error } }
    await finish(event)
    if (event.status === "error") throw event.error
    const text = event.result.content
    try { return JSON.parse(text) } catch { return text }
  }
  /**
   * Runs a command through the native shell path: execute.before, shell create.before, a real sh, execute.after.
   * Like OpenCode, the hook gets the shell's whole environment (`path` replaces the server's PATH); `env` in the result
   * lists only what the plugin changed.
   */
  const shell = async (command: string, agent = "build", path = process.env.PATH ?? "") => {
    const c = context(agent)
    const input = { command, description: "test" }
    for (const hook of hooks.before) await hook({ tool: "shell", ...c, input })
    const base = { ...process.env, PATH: path } as Record<string, string | undefined>
    const create = { command, cwd: dir, timeout: 60_000, shell: "/bin/sh", env: { ...base } }
    for (const hook of hooks.shell) await hook(create)
    const changed = Object.fromEntries(Object.entries(create.env).filter(([key, value]) => base[key] !== value)) as Record<string, string | undefined>
    const { exit, output } = await new Promise<{ exit: number; output: string }>((resolve, reject) => {
      const child = spawn("/bin/sh", ["-c", command], { cwd: dir, env: create.env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] })
      let output = ""
      child.stdout.on("data", chunk => { output += chunk }); child.stderr.on("data", chunk => { output += chunk })
      child.on("error", reject)
      child.on("close", code => resolve({ exit: code ?? -1, output }))
    })
    const event = await finish({ tool: "shell", id: c.id, input, status: "completed", result: { output: { exitCode: exit, wallTimeSeconds: 0.01, output }, content: [{ type: "text", text: output }], metadata: { status: "completed", truncated: false, exit } } })
    return { exit, text: event.result.content[0].text as string, env: changed }
  }
  const signIn = async (id: string) => {
    await call("huggingface_account_upsert", { id })
    const started = await call("huggingface_signin", { account: id })
    await fake.approve(/(http\S+\/oauth\/authorize\S+)/.exec(started.tellUser)![1]!)
    for (let i = 0; i < 100; i++) { const list = await rpc.state({}); if (list.accounts.find((a: { id: string; user?: string }) => a.id === id)?.user) return; await new Promise(r => setTimeout(r, 30)) }
    throw new Error("sign-in did not settle")
  }
  return { dir, tools, skills, prompts, call, shell, signIn, cleanup, rpc: () => rpc, policy: () => PolicyStore.open(dir), vault: () => Vault.open({ dir, plugin: PLUGIN_ID }) }
}

test("identity, tools, skill, and safe failure", async () => {
  assert.equal(plugin.id, PLUGIN_ID)
  const h = await host()
  assert.equal(h.tools.size, 8)
  assert.equal(h.skills[0]!.id, "huggingface")
  assert.match(h.skills[0]!.content, /hf download/)
  assert.match(h.tools.get("huggingface_list")!.description, /No Hugging Face accounts are configured yet/)
  await h.cleanup()
  assert.equal(h.tools.size, 0)
  const broken = await host("approve", { hubUrl: "ftp://x" })
  assert.equal(broken.tools.size, 0)
  assert.throws(() => parseOptions({ mcpUrl: 3 }), /string/)
})

test("browser sign-in registers the scopes it asks for, then the inventory, actions and a priced action that asks", async () => {
  const h = await host()
  await h.signIn("personal")
  assert.match(fake.registeredScopes()!, /write-repos/, "scopes are sent at registration (Hugging Face limits a client to them)")
  assert.match(h.tools.get("huggingface_list")!.description, /personal: patlee \(Pat Lee\); orgs acme-ml; token oauth/)
  const found = await h.call("huggingface_find_actions", { query: "search models" })
  assert.equal(found.actions[0].name, "hub_repo_search")
  assert.match(await h.call("huggingface_run", { action: "hub_repo_search", arguments: { query: "tiny" } }), /acme-ml\/tiny-model/)
  assert.equal(h.prompts.length, 0, "reading does not ask")
  await h.call("huggingface_run", { action: "hf_jobs", arguments: { operation: "run" } })
  assert.equal(h.prompts.at(-1)!.action, "oc-huggingface.spend", "Jobs ask first")
  fake.expireTokens()
  assert.match(await h.call("huggingface_run", { action: "hub_repo_search", arguments: {} }), /tiny-model/, "an expired token is refreshed")
  await h.cleanup()
})

test("a user access token; the token reaches hf, git for the Hub and $HF_TOKEN scripts, and nothing else", async () => {
  const h = await host()
  await h.call("huggingface_account_upsert", { id: "work", auth: "token" })
  assert.match((await h.call("huggingface_request_token", { account: "work" })).tellUser, /settings\/tokens/)
  await h.rpc().setToken({ id: "work", token: fake.userToken })
  assert.match(h.tools.get("huggingface_list")!.description, /work: patlee .*token write/)

  const script = await h.shell('test "$HF_TOKEN" = "' + fake.userToken + '" && echo got-it; echo "$HF_TOKEN"')
  assert.match(script.text, /got-it/)
  assert.doesNotMatch(script.text, new RegExp(fake.userToken), "the token is masked in the output")
  assert.equal((await h.shell("echo plain-$HF_TOKEN-x | tr a-z A-Z")).text.includes("PLAIN-"), true)
  assert.equal((await h.shell("ls")).env.HF_TOKEN, undefined, "other commands are untouched")

  const before = fake.gitAuth.length
  const git = await h.shell(`git ls-remote ${fake.base}/acme-ml/tiny-model 2>&1; echo exit=$?`)
  assert.match(git.text, /exit=0/, git.text)
  assert.equal(fake.gitAuth.slice(before).at(-1), fake.userToken, "git authenticated with the account's token")

  await h.policy().then(policy => policy.setCells([{ entity: "work", capability: "scripts", effect: "deny", row: { agent: "*" } }]))
  const denied = await h.shell('echo "[$HF_TOKEN]"')
  assert.match(denied.text, /\[\]/)
  assert.match(denied.text, /scripts on work: not granted/)
  await h.cleanup()
})

test("export and import move accounts, tokens and permissions to another install; import reads a picked file", async () => {
  const h = await host()
  await h.call("huggingface_account_upsert", { id: "work", auth: "token" })
  await h.rpc().setToken({ id: "work", token: fake.userToken })
  await h.policy().then(policy => policy.setCells([{ entity: "work", capability: "spend", effect: "deny", row: { agent: "*" } }]))
  const exported = await h.rpc().exportBundle({ passphrase: "export passphrase 1" })
  assert.doesNotMatch(exported.content, new RegExp(fake.userToken))
  const bundleDir = await mkdtemp(join(tmpdir(), "bundle-"))
  dirs.push(bundleDir)
  const bundlePath = join(bundleDir, exported.name)
  await writeFile(bundlePath, exported.content)
  const other = await host()
  await assert.rejects(other.rpc().previewImport({ path: "relative.ocbundle", passphrase: "export passphrase 1" }), /full path/)
  await assert.rejects(other.rpc().previewImport({ path: join(bundleDir, "missing.ocbundle"), passphrase: "export passphrase 1" }), /No file/)
  const preview = await other.rpc().previewImport({ path: bundlePath, passphrase: "export passphrase 1" })
  assert.deepEqual(preview.accounts.map((item: { id: string }) => item.id), ["work"])
  await other.rpc().applyImport({ path: bundlePath, passphrase: "export passphrase 1", mode: "merge" })
  const state = await other.rpc().state({})
  assert.equal(state.accounts[0].id, "work")
  assert.equal(state.cells.work["*"].spend, "deny")
  const script = await other.shell('test "$HF_TOKEN" = "' + fake.userToken + '" && echo got-it')
  assert.match(script.text, /got-it/, "the imported token works on the new install")
  await h.cleanup()
  await other.cleanup()
})

test("its own hf, git and git-lfs, even where PATH has only the OS folders; git for the Hub gets Git LFS", async () => {
  const h = await host()
  try {
    const shims = join(await tools().root(), "shims")
    const git = (await tools().bin("git"))!
    const bare = "/usr/bin:/bin"
    const hf = await h.shell("command -v hf git git-lfs; hf version", "build", bare)
    assert.equal(hf.exit, 0, hf.text)
    assert.deepEqual(hf.text.split("\n").slice(0, 3), ["hf", "git", "git-lfs"].map(name => join(shims, name)))
    assert.match(hf.text, /^\s*version[=:] ?2\./m, "huggingface_hub 2.x from conda-forge")
    assert.equal(hf.env.PATH, `${shims}:${bare}`)

    await h.call("huggingface_account_upsert", { id: "work", auth: "token" })
    await h.rpc().setToken({ id: "work", token: fake.userToken })
    const before = fake.gitAuth.length
    const remote = await h.shell(`command -v git; git ls-remote ${fake.base}/acme-ml/tiny-model; echo exit=$?`, "build", bare)
    assert.equal(remote.text.split("\n")[0], join(shims, "git"))
    assert.match(remote.text, /exit=0/, remote.text)
    assert.equal(fake.gitAuth.slice(before).at(-1), fake.userToken, "the plugin's git authenticated with the account's token")

    // A local clone of a Hub repo: local commands in it (here after a cd) run the plugin's git with Git LFS set up for
    // that command, and get no token. An empty HOME keeps the developer's own git config out of the test.
    execFileSync(git, ["init", "-q", join(h.dir, "tiny-model")])
    execFileSync(git, ["-C", join(h.dir, "tiny-model"), "remote", "add", "origin", `${fake.base}/acme-ml/tiny-model`])
    const commit = await h.shell([
      'mkdir -p home', 'export HOME="$PWD/home"', "cd tiny-model",
      "printf '*.bin filter=lfs diff=lfs merge=lfs -text\\n' > .gitattributes", "head -c 4096 /dev/urandom > weights.bin",
      "git add .gitattributes weights.bin", "git -c user.name=t -c user.email=t@example.com commit -q -m weights", "git show HEAD:weights.bin",
    ].join(" && "), "build", bare)
    assert.equal(commit.exit, 0, commit.text)
    assert.match(commit.text, /^version https:\/\/git-lfs\.github\.com\/spec\/v1$/m, "git stored an LFS pointer, not the file")
    assert.equal(commit.env.HF_TOKEN, undefined, "local git gets no token")
    assert.equal(commit.env.PATH, `${shims}:${bare}`)
    // git-lfs added its hooks to the repo; they find git-lfs through the shims on PATH.
    await access(join(h.dir, "tiny-model", ".git", "hooks", "pre-push"))
  } finally { await h.cleanup() }
})

test("the access tip follows only a command that failed", async () => {
  const h = await host()
  try {
    await writeFile(join(h.dir, "notes.txt"), "huggingface: the old run got a 401 from the Hub\n")
    const fine = await h.shell("grep huggingface notes.txt")
    assert.equal(fine.exit, 0)
    assert.doesNotMatch(fine.text, /gated or private repo/, "a command that worked gets no tip, even when its output mentions 401")
    const failed = await h.shell("grep huggingface notes.txt; exit 1")
    assert.match(failed.text, /\[oc-huggingface\] If this is a gated or private repo/)
  } finally { await h.cleanup() }
})
