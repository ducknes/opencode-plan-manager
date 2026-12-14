import { createHash, randomUUID } from "node:crypto"
import {
  closeSync, constants, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const { applyEdits, modify, parseTree, getNodeValue } = await import("jsonc-parser").catch(() => {
  console.error("Run npm ci --ignore-scripts in the Plan Manager source directory first.")
  process.exit(1)
})
const source = fileURLToPath(new URL("..", import.meta.url))
const config = resolve(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
const plugins = join(config, "local-plugins")
const target = join(plugins, "plan-manager")
const manifestName = ".local-plan-manager.json"
const files = ["package.json", ...["server", "tui", "rpc", "store", "workflow", "plan-view"].map((part) => `dist/${part}.js`)]
const format = { formattingOptions: { insertSpaces: true, tabSize: 2 } }
const hash = (value) => createHash("sha256").update(value).digest("hex")

function stat(path) {
  try {
    return lstatSync(path)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
}

function read(path) {
  const metadata = stat(path)
  if (!metadata) return
  if (!metadata.isFile()) throw new Error(`Expected a regular file at ${path}`)
  return readFileSync(path, "utf8")
}

function readConfig(path) {
  const original = read(path)
  const raw = original ?? "{}\n"
  const errors = []
  const tree = parseTree(raw, errors, { allowTrailingComma: true })
  if (errors.length || tree?.type !== "object") throw new Error(`Invalid JSON/JSONC config: ${path}`)
  for (const name of ["plugins", "experimental"]) {
    if (tree.children.filter((item) => item.children[0].value === name).length > 1) {
      throw new Error(`Duplicate ${name} field: ${path}`)
    }
  }
  const experimental = tree.children.find((item) => item.children[0].value === "experimental")?.children[1]
  if (experimental?.type === "object" &&
    experimental.children.filter((item) => item.children[0].value === "todo").length > 1) {
    throw new Error(`Duplicate experimental.todo field: ${path}`)
  }
  const value = getNodeValue(tree)
  if (Object.hasOwn(value, "plugins") && !Array.isArray(value.plugins)) {
    throw new Error(`Expected a V2 'plugins' array in ${path}`)
  }
  return { path, original, raw, value }
}

function writeConfig(entry, content) {
  if (entry.raw === content) return
  const { path, original } = entry
  if (read(path) !== original) throw new Error(`Config changed during installation: ${path}. Retry.`)
  const temp = `${path}.${randomUUID()}.tmp`
  if (original !== undefined) {
    const backup = `${path}.plan-manager-${randomUUID()}.bak`
    copyFileSync(path, backup, constants.COPYFILE_EXCL)
    console.log(`Backup: ${backup}`)
  }
  try {
    const fd = openSync(temp, "wx", stat(path)?.mode & 0o777 || 0o600)
    try {
      writeFileSync(fd, content)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if (read(path) !== original) throw new Error(`Config changed during installation: ${path}. Retry.`)
    renameSync(temp, path)
  } finally {
    if (stat(temp)) unlinkSync(temp)
  }
}

function refersToTarget(item) {
  const spec = typeof item === "string" ? item : item?.package
  if (typeof spec !== "string") return false
  if (spec.startsWith("file:")) return resolve(fileURLToPath(spec)) === target
  if (isAbsolute(spec) || spec.startsWith(".")) return resolve(config, spec) === target
  return false
}

function ownedFiles(manifest) {
  if (!manifest || Object.keys(manifest).length !== files.length ||
    files.some((file) => typeof manifest[file] !== "string" || !/^[a-f0-9]{64}$/.test(manifest[file]))) {
    throw new Error(`Existing plugin is not an installation owned by these scripts: ${target}`)
  }
  for (const file of files) {
    if (realpathSync(dirname(join(target, file))) !== dirname(join(target, file))) {
      throw new Error(`Unsafe plugin directory: ${file}`)
    }
    const installed = read(join(target, file))
    if (installed === undefined || hash(installed) !== manifest[file]) {
      throw new Error(`Installed file was modified: ${join(target, file)}. Preserve it before uninstalling or reinstalling.`)
    }
  }
}

function main(action) {
  if (action !== "install" && action !== "uninstall") throw new Error("Expected install or uninstall")
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("The Plan Manager installer requires macOS or Linux.")
  }
  if (action === "install") mkdirSync(config, { recursive: true, mode: 0o700 })
  if (!stat(config)) return
  if (realpathSync(config) !== config) throw new Error(`Refusing to edit a symlinked config directory: ${config}`)
  const manifestPath = join(target, manifestName)
  let installed
  if (stat(target)) {
    if (realpathSync(target) !== target || !stat(target).isDirectory()) throw new Error(`Unsafe plugin path: ${target}`)
    installed = JSON.parse(read(manifestPath) ?? "null")
    ownedFiles(installed)
  } else if (action === "uninstall") {
    console.log("Plan Manager is not installed.")
    return
  }
  const configs = [readConfig(join(config, "opencode.json")), readConfig(join(config, "opencode.jsonc"))]
  // cli.json is client-only. OpenCode loads ./tui from the same server package.
  const references = configs.flatMap((entry) => (entry.value.plugins ?? []).flatMap((item, index) =>
    refersToTarget(item) ? [{ entry, index, item }] : []))
  if (references.length > 1 || references.some(({ item }) => (typeof item === "string" ? item : item.package) !== target) ||
    (!installed && references.length)) {
    throw new Error("Plan Manager already has a separately managed config entry; resolve it before using these scripts.")
  }

  if (action === "install") {
    const entries = Object.fromEntries(files.map((file) => {
      const content = read(join(source, file))
      if (content === undefined) throw new Error(`Missing ${file}. Run npm run build before installing from source.`)
      return [file, hash(content)]
    }))
    if (installed && files.some((file) => entries[file] !== installed[file])) {
      throw new Error("A different Plan Manager version is installed. Uninstall it before installing this copy.")
    }
    const preferred = configs[1].original === undefined ? configs[0] : configs[1]
    const entry = references[0]?.entry ?? preferred
    const configuredTodo = configs[1].value.experimental?.todo ?? configs[0].value.experimental?.todo
    if (configuredTodo === false) {
      throw new Error("experimental.todo is explicitly disabled. Enable it in OpenCode server config before installing.")
    }
    let content = entry.raw
    if (!references.length) {
      const path = entry.value.plugins ? ["plugins", -1] : ["plugins"]
      content = applyEdits(content, modify(content, path, entry.value.plugins ? target : [target], format))
    }
    if (configuredTodo !== true) {
      if (preferred.value.experimental !== undefined &&
        (preferred.value.experimental === null || typeof preferred.value.experimental !== "object" ||
          Array.isArray(preferred.value.experimental))) throw new Error("Invalid experimental config object")
      if (preferred === entry) {
        content = applyEdits(content, modify(content, ["experimental", "todo"], true, format))
      } else {
        writeConfig(preferred, applyEdits(preferred.raw, modify(preferred.raw, ["experimental", "todo"], true, format)))
      }
    }
    if (!installed) {
      mkdirSync(plugins, { recursive: true, mode: 0o700 })
      if (realpathSync(plugins) !== plugins) throw new Error(`Unsafe plugin directory: ${plugins}`)
      const staging = join(plugins, `.plan-manager-${randomUUID()}`)
      mkdirSync(join(staging, "dist"), { recursive: true, mode: 0o700 })
      try {
        for (const file of files) copyFileSync(join(source, file), join(staging, file), constants.COPYFILE_EXCL)
        writeFileSync(join(staging, manifestName), JSON.stringify(entries), { flag: "wx", mode: 0o600 })
        if (stat(target)) throw new Error(`Plugin path was created by another process: ${target}`)
        renameSync(staging, target)
      } finally {
        if (stat(staging)) {
          for (const file of [...files, manifestName]) if (stat(join(staging, file))) unlinkSync(join(staging, file))
          rmdirSync(join(staging, "dist"))
          rmdirSync(staging)
        }
      }
    }
    writeConfig(entry, content)
    console.log(`Plan Manager installed at ${target}. Use /reload in OpenCode to reload configuration.`)
    return
  }

  for (const { entry, index } of references) {
    writeConfig(entry, applyEdits(entry.raw, modify(entry.raw, ["plugins", index], undefined, format)))
  }
  for (const file of [...files, manifestName]) unlinkSync(join(target, file))
  for (const directory of [join(target, "dist"), target]) {
    if (readdirSync(directory).length === 0) rmdirSync(directory)
  }
  console.log("Plan Manager uninstalled. The native TODO setting and saved implementation progress were kept.")
}

try {
  main(process.argv[2])
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
