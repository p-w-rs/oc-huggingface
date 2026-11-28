import { readFile, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"

const read = (path: string) => readFile(path, "utf8").catch(() => undefined)

/**
 * The remote URLs (`url` and `pushurl` of every `[remote "…"]`) of the git repository containing `dir`, read from its
 * config without running git. Empty when `dir` is not inside a repository. Worktrees and submodules (a `.git` file) work.
 */
export async function remoteUrls(dir: string): Promise<string[]> {
  let current = resolve(dir)
  for (let depth = 0; depth < 64; depth++) {
    const dotGit = join(current, ".git")
    const info = await stat(dotGit).catch(() => undefined)
    if (info) {
      let gitDir = dotGit
      if (info.isFile()) {
        const pointer = /^gitdir:\s*(.+)$/m.exec(await read(dotGit) ?? "")?.[1]?.trim()
        if (!pointer) return []
        gitDir = isAbsolute(pointer) ? pointer : resolve(current, pointer)
      }
      const common = (await read(join(gitDir, "commondir")))?.trim()
      const config = await read(join(common ? resolve(gitDir, common) : gitDir, "config")) ?? ""
      const urls: string[] = []
      let remote = false
      for (const raw of config.split("\n")) {
        const line = raw.replace(/(^|\s)[#;].*$/, "").trim()
        if (line.startsWith("[")) { remote = /^\[\s*remote\s+"/i.test(line); continue }
        const pair = remote ? /^(?:url|pushurl)\s*=\s*(.+)$/i.exec(line) : null
        if (pair) urls.push(pair[1]!.replace(/^"(.*)"$/, "$1"))
      }
      return urls
    }
    const parent = dirname(current)
    if (parent === current) return []
    current = parent
  }
  return []
}
