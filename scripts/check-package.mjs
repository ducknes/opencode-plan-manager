import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"

const [{ files }] = JSON.parse(execFileSync(process.execPath, [
  process.env.npm_execpath, "pack", "--dry-run", "--json", "--ignore-scripts",
], { encoding: "utf8" }))
const modules = ["gui", "plan-view", "rpc", "server", "store", "tui", "workflow"]
assert.deepEqual(files.map(({ path }) => path).sort(), [
  "CHANGELOG.md", "CONTRIBUTING.md", "LICENSE", "README.md", "README.ru.md",
  "assets/plan-picker.png", "install.sh", "package.json",
  "scripts/configure.mjs", "uninstall.sh",
  ...modules.flatMap((name) => [`dist/${name}.js`, `dist/${name}.d.ts`]),
].sort())
console.log(`Verified ${files.length} files in the npm package.`)
