import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

export const NATIVE_SCANNER_PROTOCOL = 'model-eol-scan/1'
const NATIVE_MAX_BUFFER = 512 * 1024 * 1024
const BIN_NAME = process.platform === 'win32' ? 'model-eol-scan.exe' : 'model-eol-scan'
const REPO_ROOT = path.resolve(import.meta.dirname, '..')

const isExecutableFile = filePath => {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    fs.accessSync(filePath, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

const findOnPath = env => {
  const raw = env?.PATH ?? ''
  for (const dir of raw.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, BIN_NAME)
    if (isExecutableFile(candidate)) return candidate
  }
  return null
}

export const parseScannerMode = (env = process.env) => {
  const raw = (env?.MODEL_EOL_SCANNER ?? '').trim().toLowerCase()
  if (!raw || raw === 'auto') return 'auto'
  if (raw === 'js') return 'js'
  if (raw === 'rust' || raw === 'native') return 'rust'
  throw new Error(`invalid MODEL_EOL_SCANNER ${JSON.stringify(env.MODEL_EOL_SCANNER)}; expected auto, js, or rust`)
}

export const resolveNativeScannerBin = (env = process.env) => {
  const explicit = (env?.MODEL_EOL_SCANNER_BIN ?? '').trim()
  if (explicit) {
    const resolved = path.resolve(explicit)
    if (!isExecutableFile(resolved)) {
      throw new Error(`MODEL_EOL_SCANNER_BIN does not point to an executable file: ${resolved}`)
    }
    return resolved
  }
  const bundled = path.join(REPO_ROOT, 'rust', 'target', 'release', BIN_NAME)
  if (isExecutableFile(bundled)) return bundled
  return findOnPath(env)
}

export const runNativeBatchScan = ({ binPath, keys, entries, fileJobs }) => {
  const keyPayload = keys.map(key => {
    const rec = entries.get(key)
    return { key, id: rec.entry.id, publisher: rec.publisher }
  })
  const input = JSON.stringify({
    protocol: NATIVE_SCANNER_PROTOCOL,
    keys: keyPayload,
    files: fileJobs,
  })
  const result = spawnSync(binPath, ['--batch'], {
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: NATIVE_MAX_BUFFER,
  })
  if (result.error) {
    throw new Error(`native scanner failed to launch (${binPath}): ${result.error.message}`)
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim() || `exit ${result.status}`
    throw new Error(`native scanner exited ${result.status}: ${detail}`)
  }
  let parsed
  try {
    parsed = JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`native scanner emitted invalid JSON: ${error.message}`)
  }
  if (parsed?.protocol !== NATIVE_SCANNER_PROTOCOL || !Array.isArray(parsed.results)) {
    throw new Error(`native scanner protocol mismatch: got ${JSON.stringify(parsed?.protocol)}`)
  }
  if (parsed.results.length !== fileJobs.length) {
    throw new Error(`native scanner result count mismatch: expected ${fileJobs.length}, got ${parsed.results.length}`)
  }
  return parsed.results
}
