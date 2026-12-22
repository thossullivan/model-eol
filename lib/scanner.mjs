import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { TextDecoder } from 'node:util'

import { buildModelPattern } from './feeds.mjs'
import { matchesAnyGlob, matchesGlob, normalizeRepoPath } from './glob.mjs'
import { parseScannerMode, resolveNativeScannerBin, runNativeBatchScan } from './native-scanner.mjs'

export const CODE_EXT = new Set([
  '.c', '.cc', '.cjs', '.cpp', '.cs', '.cxx', '.go', '.h', '.hpp', '.java', '.js',
  '.jsx', '.kt', '.kts', '.m', '.mjs', '.mm', '.php', '.py', '.rb', '.rs',
  '.scala', '.sh', '.swift', '.ts', '.tsx',
  '.baml', '.cfg', '.env', '.ini', '.json', '.toml', '.yaml', '.yml',
  '.sql', '.tf', '.tfvars',
])
export const DOC_EXT = new Set(['.md', '.mdx', '.txt', '.rst'])
export const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.venv', 'venv', '__pycache__',
  '.next', '.astro', '.worktrees', '.mypy_cache', '.ruff_cache', '.pytest_cache',
  '.tox', '.terraform', 'target', 'vendor', 'coverage', 'logs', 'tmp',
])
export const MAX_FILE_BYTES = 2 * 1024 * 1024
export const GIT_MAX_BUFFER = 1024 * 1024 * 1024
export const MAX_FILES = 100_000
export const INCOMPLETE_SCAN_REASONS = new Set([
  'file-too-large',
  'unreadable-file',
  'unreadable-path',
  'unreadable-directory',
  'invalid-utf8',
  'symlink-skipped',
  'submodule-skipped',
  'nested-repository-skipped',
  'file-count-cap',
  'git-listing-failure',
])

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export const incompleteScanNotes = notes => notes.filter(note => INCOMPLETE_SCAN_REASONS.has(note.reason))

export const scanIsIncomplete = notes => incompleteScanNotes(notes).length > 0

const directSignals = [
  ['openai', /\b(OPENAI_API_KEY|api\.openai\.com|from\s+openai\s+import|import\s+OpenAI\s+from\s+['"]openai['"]|require\(['"]openai['"]\)|new\s+OpenAI\s*\(|provider\s+['"]?openai\b)/i, 'OpenAI direct SDK/API or BAML provider'],
  ['anthropic', /\b(ANTHROPIC_API_KEY|api\.anthropic\.com|@anthropic-ai\/sdk|from\s+anthropic\s+import|import\s+Anthropic\s+from\s+['"]@anthropic-ai\/sdk['"]|new\s+Anthropic\s*\(|provider\s+['"]?anthropic\b)/i, 'Anthropic direct SDK/API or BAML provider'],
  ['google-gemini', /\b(GEMINI_API_KEY|GOOGLE_API_KEY|generativelanguage\.googleapis\.com|@google\/genai|google-generativeai|GoogleGenerativeAI|provider\s+['"]?google-ai\b)\b/i, 'Gemini direct SDK/API or BAML provider'],
  ['mistral', /\b(MISTRAL_API_KEY|api\.mistral\.ai|@mistralai\/mistralai|from\s+mistralai\s+import|MistralClient|provider\s+['"]?mistral\b)\b/i, 'Mistral direct SDK/API or BAML provider'],
  ['cohere', /\b(COHERE_API_KEY|api\.cohere\.ai|from\s+cohere\s+import|new\s+CohereClient\s*\(|provider\s+['"]?cohere\b)/i, 'Cohere direct SDK/API or BAML provider'],
  ['xai', /\b(XAI_API_KEY|api\.x\.ai|provider\s+['"]?xai\b)\b/i, 'xAI direct SDK/API or BAML provider'],
]

const cloudSignals = [
  ['azure-ai-foundry', /\b(AZURE_OPENAI|AzureOpenAI|@azure\/openai|azure\.ai\.openai|azure-ai-foundry|AZURE_AI|provider\s+['"]?azure-openai\b)\b/i, 'Azure Foundry/OpenAI deployment reference'],
  ['aws-bedrock', /\b(BEDROCK_MODEL_ID|bedrock-runtime|BedrockRuntime|InvokeModel|invoke_model|amazon\.bedrock|provider\s+['"]?aws-bedrock\b)\b/i, 'Amazon Bedrock reference'],
  ['vertex-ai', /\b(VERTEX_AI|GOOGLE_CLOUD_PROJECT|aiplatform|vertexai|VertexAI|PredictionServiceClient|publishers\/google\/models|provider\s+['"]?vertex-ai\b)\b/i, 'Vertex AI reference'],
]

const gatewaySignals = [
  ['openrouter', /\b(OPENROUTER_API_KEY|openrouter\.ai|openrouter\/|provider\s+['"]?openrouter\b)\b/i, 'OpenRouter gateway reference'],
  ['litellm', /\b(LITELLM|litellm|LiteLLM|provider\s+['"]?litellm\b)\b/, 'LiteLLM gateway reference'],
  ['portkey', /\b(PORTKEY_API_KEY|portkey|Portkey|provider\s+['"]?portkey\b)\b/, 'Portkey gateway reference'],
  ['ai-gateway', /\b(AI_GATEWAY|Vercel AI Gateway|ai-gateway|provider\s+['"]?ai-gateway\b)\b/i, 'AI gateway reference'],
]

const allSignals = [
  ...directSignals.map(([provider, pattern, evidence]) => ({ usage: 'direct-api', provider, pattern, evidence })),
  ...cloudSignals.map(([provider, pattern, evidence]) => ({ usage: 'cloud-provider', provider, pattern, evidence })),
  ...gatewaySignals.map(([provider, pattern, evidence]) => ({ usage: 'gateway', provider, pattern, evidence })),
]

const findSignals = text => allSignals.flatMap(signal => {
  const m = text.match(signal.pattern)
  return m ? [{ ...signal, matched: m[0] }] : []
})

const candidatePatterns = [
  /\b(?:model|model_id|modelId|modelName|engine|deployment|deployment_name)\b\s*[:=]\s*["']([^"']{4,120})["']/gi,
  /["']((?:openai|anthropic|google|mistral|cohere|xai|amazon|meta-llama|deepseek|qwen)[\/.:][A-Za-z0-9._:/-]{4,120})["']/gi,
  /["']((?:gpt|o[1345]|claude|gemini|mistral|command|grok|llama|deepseek|qwen|nova|embed)[A-Za-z0-9._:/-]{4,120})["']/gi,
]

const obviousCandidateNoise = value =>
  /^[A-Z][A-Z0-9_]+$/.test(value) ||
  /^commands?_[a-z0-9_]+$/i.test(value) ||
  /^claude_code[._]/i.test(value) ||
  /\.(?:md|mdx|json|ya?ml|toml|txt|rst)$/i.test(value) ||
  /\.(?:token|cost)\.usage$/i.test(value)

const suffixes = value => {
  const parts = value.split(/[\/.:]/).filter(Boolean)
  return parts.flatMap((_, i) => [parts.slice(i).join('/'), parts.slice(i).join('.'), parts.slice(i).join(':')])
}

const isKnownModel = (value, entries) =>
  entries.has(value) || suffixes(value).some(v => entries.has(v))

const findCandidates = (lineText, entries) => {
  const seen = new Set()
  const candidates = []
  for (const pattern of candidatePatterns) {
    pattern.lastIndex = 0
    let m
    while ((m = pattern.exec(lineText)) !== null) {
      const value = m[1].trim()
      if (seen.has(value)) continue
      seen.add(value)
      candidates.push(value)
    }
  }
  return candidates
}

const publisherForProvider = provider => provider === 'google-gemini' ? 'google' : provider

const providerMatchesPublisher = (provider, publisher) => publisherForProvider(provider) === publisher

const classifyRef = ({ file, line, lines, publisher }) => {
  const start = Math.max(0, line - 8)
  const end = Math.min(lines.length, line + 4)
  const signals = []
  for (let i = start; i < end; i++) {
    for (const signal of findSignals(lines[i])) {
      signals.push({ ...signal, distance: Math.abs((i + 1) - line) })
    }
  }
  signals.sort((a, b) => a.distance - b.distance)
  const nearest = signals[0]
  if (nearest) {
    const hasCompetingRoute = signals.some(signal => signal.usage === 'cloud-provider' || signal.usage === 'gateway')
    const providerMatches = nearest.usage !== 'direct-api' || providerMatchesPublisher(nearest.provider, publisher)
    const confidence = nearest.usage === 'direct-api' && !hasCompetingRoute && providerMatches ? 'high' : 'medium'
    const evidence = providerMatches
      ? nearest.evidence
      : `${nearest.evidence}; signal provider ${nearest.provider} differs from model publisher ${publisher}`
    return { usage: nearest.usage, provider: nearest.provider, confidence, evidence }
  }

  const lowerFile = file.toLowerCase()
  if (lowerFile.includes('azure')) return { usage: 'cloud-provider', provider: 'azure-ai-foundry', confidence: 'low', evidence: 'azure-like file path' }
  if (lowerFile.includes('bedrock')) return { usage: 'cloud-provider', provider: 'aws-bedrock', confidence: 'low', evidence: 'bedrock-like file path' }
  if (lowerFile.includes('vertex')) return { usage: 'cloud-provider', provider: 'vertex-ai', confidence: 'low', evidence: 'vertex-like file path' }

  return { usage: 'model-reference', provider: publisher, confidence: 'medium', evidence: 'tracked model ID or alias' }
}

export const isScannable = (file, includeDocs) => {
  const basename = path.basename(file)
  if (basename === '.model-eol.json') return false
  if (basename === '.env' || basename.startsWith('.env.')) return true
  const ext = path.extname(file)
  return CODE_EXT.has(ext) || (includeDocs && DOC_EXT.has(ext))
}

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export const displayPath = absolute => {
  const relative = path.relative(process.cwd(), absolute)
  return relative && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)
    ? relative
    : absolute
}

export const gitRootFor = target => {
  const cwd = fs.lstatSync(target).isDirectory() ? target : path.dirname(target)
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (result.error || result.status !== 0) return null
  const root = result.stdout.trim()
  return root ? fs.realpathSync(path.resolve(root)) : null
}

const changedKey = (file, line) => `${path.resolve(file)}:${line}`

const gitPathEscapes = new Map([
  ['a', 0x07],
  ['b', 0x08],
  ['t', 0x09],
  ['n', 0x0a],
  ['v', 0x0b],
  ['f', 0x0c],
  ['r', 0x0d],
  ['\\', 0x5c],
  ['"', 0x22],
])

const decodeGitQuotedPath = raw => {
  if (!raw.endsWith('"')) throw new Error(`malformed quoted Git diff path: ${raw}`)
  const bytes = []
  let literalStart = 1
  const appendLiteral = end => {
    if (end > literalStart) bytes.push(...Buffer.from(raw.slice(literalStart, end), 'utf8'))
  }
  for (let index = 1; index < raw.length - 1; index++) {
    const character = raw[index]
    if (character === '"') throw new Error(`malformed quoted Git diff path: ${raw}`)
    if (character !== '\\') continue
    appendLiteral(index)
    index++
    if (index >= raw.length - 1) throw new Error(`malformed quoted Git diff path: ${raw}`)
    const escaped = raw[index]
    if (/[0-7]/.test(escaped)) {
      let octal = escaped
      while (octal.length < 3 && index + 1 < raw.length - 1 && /[0-7]/.test(raw[index + 1])) {
        octal += raw[++index]
      }
      const value = Number.parseInt(octal, 8)
      if (value > 0xff) throw new Error(`invalid octal escape in Git diff path: ${raw}`)
      bytes.push(value)
    } else if (gitPathEscapes.has(escaped)) {
      bytes.push(gitPathEscapes.get(escaped))
    } else {
      throw new Error(`unsupported escape in Git diff path: ${raw}`)
    }
    literalStart = index + 1
  }
  appendLiteral(raw.length - 1)
  let decoded
  try {
    decoded = utf8Decoder.decode(Buffer.from(bytes))
  } catch {
    throw new Error(`Git diff path is not valid UTF-8: ${raw}`)
  }
  if (decoded.includes('\0')) throw new Error(`Git diff path contains a NUL byte: ${raw}`)
  return decoded
}

const decodeDiffPath = value => {
  const line = value.endsWith('\r') ? value.slice(0, -1) : value
  // Git appends a tab to ---/+++ names that contain a space; a literal tab in a name is always quoted.
  const raw = line.endsWith('\t') ? line.slice(0, -1) : line
  const decoded = raw.startsWith('"') ? decodeGitQuotedPath(raw) : raw
  return decoded === '/dev/null' ? null : decoded
}

const stripDiffPrefix = (decoded, prefix) => decoded !== null && decoded.startsWith(prefix) ? decoded.slice(prefix.length) : decoded

export const parseDiffPath = value => stripDiffPrefix(decodeDiffPath(value), 'b/')

export const resolveChangedRepository = (targets, baseRef) => {
  if (!baseRef) throw new Error('--changed requires a base ref')
  const roots = new Set()
  const resolvedTargets = []
  for (const target of targets) {
    let resolvedTarget
    try {
      resolvedTarget = fs.realpathSync(path.resolve(target))
    } catch {
      resolvedTarget = null
    }
    let root
    try {
      root = resolvedTarget ? gitRootFor(resolvedTarget) : null
    } catch {
      root = null
    }
    if (!root) throw new Error(`--changed requires a git repository for target ${target}`)
    roots.add(root)
    resolvedTargets.push({ target, path: resolvedTarget })
  }
  if (roots.size !== 1) throw new Error('--changed targets must belong to the same git repository')
  const gitRoot = [...roots][0]
  const relativeTargets = resolvedTargets.map(({ target, path: resolvedTarget }) => {
    const relative = path.relative(gitRoot, resolvedTarget)
    if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
      throw new Error(`--changed target is outside its git root: ${target}`)
    }
    return relative || '.'
  })
  if (baseRef.startsWith('-')) {
    throw new Error(`--changed base ref must not begin with "-": ${JSON.stringify(baseRef)}`)
  }
  const resolvedBase = spawnSync('git', [
    'rev-parse', '--verify', '--quiet', '--end-of-options', `${baseRef}^{commit}`,
  ], {
    cwd: gitRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const baseCommit = (resolvedBase.stdout ?? '').trim()
  if (resolvedBase.error || resolvedBase.status !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseCommit)) {
    const detail = (resolvedBase.stderr ?? '').trim()
    throw new Error(`--changed could not resolve base ref "${baseRef}" to a commit${detail ? `: ${detail}` : ''}`)
  }
  return { gitRoot, baseCommit, relativeTargets }
}

const DIFF_CONFIG = ['-c', 'core.quotePath=true', '-c', 'diff.relative=false', '-c', 'core.fsmonitor=false', '--literal-pathspecs']
const LISTING_OPTIONS = ['diff', '--no-color', '--text', '--no-ext-diff', '--no-textconv', '--raw', '--no-abbrev', '-z']
const CONTENT_OPTIONS = [
  'diff', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--find-renames',
  '--diff-algorithm=myers', '--indent-heuristic', '--inter-hunk-context=0',
  '--text', '--no-ext-diff', '--no-textconv', '--unified=0',
]
const DIFF_CHUNK_BYTES = 64 * 1024
const NARROW_MIN_DROPPED_BYTES = 8 * 1024 * 1024
const NARROW_DROPPED_BYTES_PER_KEPT_PATH = 16 * 1024
const NARROW_MAX_DROPPED_BYTES = 256 * 1024 * 1024

const runChangedDiff = (gitRoot, baseRef, args, encoding = 'utf8') => {
  const { GIT_DIFF_OPTS, ...env } = process.env
  const result = spawnSync('git', [...DIFF_CONFIG, ...args], {
    cwd: gitRoot,
    encoding,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: GIT_MAX_BUFFER,
  })
  if (result.error || result.status !== 0) {
    const detail = String(result.stderr ?? '').trim() || result.error?.message || ''
    throw new Error(`--changed git diff failed for base ref "${baseRef}"${detail ? `: ${detail}` : ''}`)
  }
  return result.stdout
}

// Null means a name that is not UTF-8 or an unexpected record: the caller then runs the full diff, which behaves as before.
const rawChanges = output => {
  const fields = []
  try {
    for (let start = 0; start < output.length;) {
      const end = output.indexOf(0, start)
      const stop = end === -1 ? output.length : end
      fields.push(utf8Decoder.decode(output.subarray(start, stop)))
      start = stop + 1
    }
  } catch {
    return null
  }
  const records = []
  for (let index = 0; index < fields.length;) {
    const raw = fields[index++].match(/^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) [0-9a-f]{40,64} ([ADMTU]|R\d*)$/)
    if (!raw) return null
    const [, oldMode, newMode, oldOid, status] = raw
    const paths = status.startsWith('R') ? [fields[index++], fields[index++]] : [fields[index++]]
    if (paths.some(relative => !relative)) return null
    records.push({ oldMode, newMode, oldOid, status, paths, head: paths.at(-1) })
  }
  return records
}

const GITLINK = '160000'
const SYMLINK = '120000'

// --changed always scans through the git listing, which skips SKIP_DIRS parts and submodules the same way.
const keptChange = (record, includeDocs) => record.status !== 'D' && record.newMode !== GITLINK &&
  isScannable(record.head, includeDocs) && !record.head.split('/').some(part => SKIP_DIRS.has(part))

const scannableChanges = (records, includeDocs) => {
  const entries = []
  const renames = new Map()
  const heads = new Set()
  for (const record of records) {
    if (heads.has(record.head) || !keptChange(record, includeDocs)) continue
    entries.push(record.paths)
    heads.add(record.head)
    if (record.paths.length === 2) renames.set(record.head, record.paths[0])
  }
  return { entries, renames, heads }
}

const blobSizes = (gitRoot, oids) => {
  const sizes = new Map()
  if (!oids.length) return sizes
  const { GIT_DIFF_OPTS, ...env } = process.env
  const result = spawnSync('git', ['-c', 'core.fsmonitor=false', 'cat-file', '--batch-check'], {
    cwd: gitRoot,
    input: oids.map(oid => `${oid}\n`).join(''),
    encoding: 'utf8',
    env: { ...env, GIT_NO_LAZY_FETCH: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: GIT_MAX_BUFFER,
  })
  if (result.error || result.status !== 0) return sizes
  for (const line of result.stdout.split('\n')) {
    const match = line.match(/^([0-9a-f]+) blob (\d+)$/)
    if (match) sizes.set(match[1], Number(match[2]))
  }
  return sizes
}

// Git's own rule: a NUL byte in the first 8000 bytes makes a file binary.
const looksBinary = absolute => {
  let descriptor
  try {
    descriptor = fs.openSync(absolute, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0))
    if (!fs.fstatSync(descriptor).isFile()) return false
    const prefix = Buffer.alloc(8000)
    return prefix.subarray(0, fs.readSync(descriptor, prefix, 0, prefix.length, 0)).includes(0)
  } catch {
    return false
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor)
  }
}

// Estimates the extra output the full diff prints for files the narrowed diff drops; unreadable sizes count as 0.
const droppedBytes = (gitRoot, records, includeDocs) => {
  const dropped = records.filter(record => !keptChange(record, includeDocs) && record.oldMode !== GITLINK && record.newMode !== GITLINK)
  const baseSizes = blobSizes(gitRoot, [...new Set(dropped.filter(record => record.status !== 'A' && !/^0+$/.test(record.oldOid)).map(record => record.oldOid))])
  const absolute = record => path.join(gitRoot, ...record.head.split('/'))
  const headSize = record => {
    try {
      return fs.lstatSync(absolute(record)).size
    } catch {
      return 0
    }
  }
  const baseSize = record => baseSizes.get(record.oldOid) ?? 0
  const deletions = dropped.filter(record => record.status === 'D').map(record => ({ record, size: baseSize(record), paired: false }))
  const pools = new Map()
  for (const deletion of deletions) {
    for (const key of [`${deletion.size}`, `${deletion.size}/${path.posix.basename(deletion.record.head)}`]) {
      if (!pools.has(key)) pools.set(key, [])
      pools.get(key).push(deletion)
    }
  }
  const take = key => {
    const pool = pools.get(key) ?? []
    while (pool.length && pool.at(-1).paired) pool.pop()
    return pool.pop()
  }
  let bytes = 0
  for (const record of dropped) {
    if (record.status === 'A') {
      const size = headSize(record)
      // This listing has no rename detection: an addition of the size of a deletion is probably a pure rename, which prints no lines.
      const deletion = take(`${size}/${path.posix.basename(record.head)}`) ?? take(`${size}`)
      if (deletion) deletion.paired = true
      else bytes += size
    } else if (record.status !== 'D') {
      const head = headSize(record)
      bytes += record.newMode !== SYMLINK && looksBinary(absolute(record)) ? baseSize(record) + head : Math.abs(head - baseSize(record))
    }
  }
  for (const deletion of deletions) {
    if (!deletion.paired && !isScannable(deletion.record.head, includeDocs)) bytes += deletion.size
  }
  return bytes
}

// Keeps both sides of a rename in one chunk so git can pair them again.
const pathChunks = entries => {
  const chunks = []
  let bytes = 0
  for (const paths of entries) {
    const size = paths.reduce((sum, relative) => sum + Buffer.byteLength(relative) + 1, 0)
    if (!chunks.length || bytes + size > DIFF_CHUNK_BYTES) {
      chunks.push([])
      bytes = 0
    }
    chunks.at(-1).push(...paths)
    bytes += size
  }
  return chunks
}

const sameSet = (left, right) => left.size === right.size && [...left].every(value => right.has(value))

const pairedAsListed = (gitRoot, files, { renames, heads }) =>
  [...files.values()].every(record => heads.has(record.headPath) &&
    (record.renamed ? renames.get(record.headPath) === record.basePath : !renames.has(record.headPath))) &&
  [...renames.keys()].every(head => files.get(path.resolve(gitRoot, head))?.renamed === true)

export const changedLinesForTargets = (targets, baseRef, { includeDocs = false, fullDiff = false } = {}) => {
  const { gitRoot, baseCommit, relativeTargets } = resolveChangedRepository(targets, baseRef)
  const stats = { mode: 'full', paths: 0, runs: 0, bytes: 0, droppedBytes: null, fallback: false }
  const contentDiff = pathspecs => {
    const output = runChangedDiff(gitRoot, baseRef, [...CONTENT_OPTIONS, baseCommit, '--', ...pathspecs])
    stats.runs++
    stats.bytes += Buffer.byteLength(output)
    return parseChangedDiff(output, gitRoot)
  }
  const full = () => {
    const { added, files } = contentDiff(relativeTargets)
    stats.mode = 'full'
    return { gitRoot, baseCommit, relativeTargets, added, files, stats }
  }
  if (fullDiff) return full()
  const listChanges = renames => rawChanges(runChangedDiff(gitRoot, baseRef, [
    ...LISTING_OPTIONS, renames ? '--find-renames' : '--no-renames', baseCommit, '--', ...relativeTargets,
  ], 'buffer'))
  const quick = listChanges(false)
  if (quick === null) {
    stats.fallback = true
    return full()
  }
  const keptCount = quick.filter(record => keptChange(record, includeDocs)).length
  if (keptCount) {
    stats.droppedBytes = droppedBytes(gitRoot, quick, includeDocs)
    // Every pathspec is matched against every index entry, so narrowing pays only when it skips a lot of output per kept path.
    const threshold = Math.min(NARROW_MAX_DROPPED_BYTES, Math.max(NARROW_MIN_DROPPED_BYTES, keptCount * NARROW_DROPPED_BYTES_PER_KEPT_PATH))
    if (stats.droppedBytes < threshold) return full()
  }
  const records = stats.droppedBytes === null ? [] : listChanges(true)
  if (records === null) {
    stats.fallback = true
    return full()
  }
  const listing = scannableChanges(records, includeDocs)
  stats.mode = 'narrow'
  const added = new Set()
  const files = new Map()
  const sections = new Set()
  let consistent = true
  for (const chunk of pathChunks(listing.entries)) {
    stats.paths += chunk.length
    const part = contentDiff(chunk)
    for (const key of part.added) added.add(key)
    for (const [absolute, record] of part.files) {
      if (files.has(absolute)) consistent = false
      files.set(absolute, record)
    }
    for (const head of part.sections) sections.add(head)
  }
  // A pathspec git rewrites (core.precomposeUnicode turns NFD names into NFC) can match nothing, so every kept path must show up.
  if (!consistent || !sameSet(sections, listing.heads) || !pairedAsListed(gitRoot, files, listing)) {
    stats.fallback = true
    return full()
  }
  return { gitRoot, baseCommit, relativeTargets, added, files, stats }
}

// Reads the head path of a "diff --git a/P b/P" line, whose two halves have the same length unless it is a rename; null if it cannot.
const sectionPath = rest => {
  const half = (rest.length - 1) / 2
  if (!Number.isInteger(half) || rest[half] !== ' ') return null
  try {
    const from = stripDiffPrefix(decodeDiffPath(rest.slice(0, half)), 'a/')
    const to = stripDiffPrefix(decodeDiffPath(rest.slice(half + 1)), 'b/')
    return from !== null && from === to ? to : null
  } catch {
    return null
  }
}

const parseChangedDiff = (output, gitRoot) => {
  const added = new Set()
  const files = new Map()
  const sections = new Set()
  let header = null
  let file = null
  let record = null
  let inHunk = false
  let newLine = 0
  let newLinesRemaining = 0
  const recordFor = headPath => {
    const absolute = path.resolve(gitRoot, headPath)
    if (!files.has(absolute)) {
      files.set(absolute, {
        headPath,
        basePath: header.renameFrom ?? header.minusPath,
        renamed: header.renameFrom !== null && header.renameFrom !== headPath,
        hunks: [],
      })
    }
    return files.get(absolute)
  }
  const finishHeader = () => {
    if (header) sections.add(header.renameTo ?? header.gitPath)
    if (header && !record && header.renameTo !== null) recordFor(header.renameTo)
  }
  for (const line of output.split('\n')) {
    if (line.startsWith('diff --git ')) {
      finishHeader()
      header = { minusPath: null, renameFrom: null, renameTo: null, gitPath: sectionPath(line.slice('diff --git '.length)) }
      file = null
      record = null
      inHunk = false
      newLinesRemaining = 0
      continue
    }
    if (header && !inHunk) {
      if (line.startsWith('rename from ')) {
        header.renameFrom = decodeDiffPath(line.slice('rename from '.length))
        continue
      }
      if (line.startsWith('rename to ')) {
        header.renameTo = decodeDiffPath(line.slice('rename to '.length))
        continue
      }
      if (line.startsWith('--- ')) {
        header.minusPath = stripDiffPrefix(decodeDiffPath(line.slice(4)), 'a/')
        continue
      }
    }
    if (!inHunk && line.startsWith('+++ ')) {
      const relative = parseDiffPath(line.slice(4))
      file = relative ? path.resolve(gitRoot, relative) : null
      record = relative && header ? recordFor(relative) : null
      continue
    }
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
    if (hunk) {
      inHunk = true
      newLine = Number(hunk[3])
      newLinesRemaining = hunk[4] === undefined ? 1 : Number(hunk[4])
      record?.hunks.push({
        oldStart: Number(hunk[1]),
        oldCount: hunk[2] === undefined ? 1 : Number(hunk[2]),
        newStart: newLine,
        newCount: newLinesRemaining,
      })
      continue
    }
    // Unified-diff metadata such as "\\ No newline at end of file" does not
    // consume a line on either side of the hunk.
    if (line.startsWith('\\ ')) continue
    if (!inHunk || !file || newLinesRemaining === 0) continue
    if (line.startsWith('+')) added.add(changedKey(file, newLine))
    if (!line.startsWith('-')) {
      newLine++
      newLinesRemaining--
    }
  }
  finishHeader()
  return { added, files, sections }
}

export const addedLinesForTargets = (targets, baseRef, options) => changedLinesForTargets(targets, baseRef, options).added

export const baseLineFor = (hunks, line) => {
  let offset = 0
  for (const hunk of hunks) {
    const newEnd = hunk.newCount === 0 ? hunk.newStart : hunk.newStart + hunk.newCount - 1
    if (hunk.newCount > 0 && line >= hunk.newStart && line <= newEnd) return null
    if (newEnd < line) offset += hunk.newCount - hunk.oldCount
  }
  return line - offset
}

export const isAddedLine = (addedLines, file, line) => addedLines.has(changedKey(file, line))

export const filterFindingsToChanged = (findings, addedLines) =>
  findings.filter(finding => isAddedLine(addedLines, finding.file, finding.line))

const collectFilesDetailed = (targets, {
  includeDocs = false,
  ignorePaths = [],
  ignoreRoots = [],
  ignoredFiles = [],
  policyForFile = null,
  noGit = false,
} = {}) => {
  const files = []
  const notes = []
  const validTargets = []
  const seen = new Set()
  const canonicalPath = value => {
    const resolved = path.resolve(value)
    try {
      return fs.realpathSync(resolved)
    } catch {
      return resolved
    }
  }
  const excludedFiles = new Set(ignoredFiles.map(canonicalPath))
  const roots = [...new Set(ignoreRoots.flatMap(root => [path.resolve(root), canonicalPath(root)]))]
  let fileLimitWarned = false
  let stopped = false

  const note = value => notes.push(value)
  const repoPathsFor = absolute => {
    const candidates = [...new Set([path.resolve(absolute), canonicalPath(absolute)])]
    const repoPaths = new Set()
    for (const candidate of candidates) {
      for (const root of roots) {
        const relative = path.relative(root, candidate)
        if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue
        repoPaths.add(normalizeRepoPath(relative))
      }
    }
    return [...repoPaths]
  }
  const matchesIgnoredRepoPath = repoPath => matchesAnyGlob(repoPath, ignorePaths) ||
    ignorePaths.some(pattern => {
      const normalizedPattern = normalizeRepoPath(pattern).replace(/\/+$/, '')
      return normalizedPattern && !/[*?]/.test(normalizedPattern) && repoPath.startsWith(`${normalizedPattern}/`)
    })
  const isIgnoredFile = absolute => {
    const resolved = canonicalPath(absolute)
    if (excludedFiles.has(resolved) || repoPathsFor(absolute).some(matchesIgnoredRepoPath)) return true
    const policyPaths = [...new Set([path.resolve(absolute), resolved])]
    return policyPaths.some(candidate => {
      const policy = policyForFile?.(candidate)
      return Boolean(policy?.repoPath && matchesIgnoredRepoPathWithPatterns(policy.repoPath, policy.ignore?.paths ?? []))
    })
  }
  const matchesIgnoredRepoPathWithPatterns = (repoPath, patterns) => matchesAnyGlob(repoPath, patterns) ||
    patterns.some(pattern => {
      const normalizedPattern = normalizeRepoPath(pattern).replace(/\/+$/, '')
      return normalizedPattern && !/[*?]/.test(normalizedPattern) && repoPath.startsWith(`${normalizedPattern}/`)
    })
  const isIgnoredDirectoryTree = absolute => repoPathsFor(absolute).some(repoPath =>
    ignorePaths.some(pattern => {
      const normalizedPattern = normalizeRepoPath(pattern)
      const literalDirectory = !/[*?]/.test(normalizedPattern) && normalizedPattern.replace(/\/+$/, '') === repoPath
      const subtreeGlob = normalizedPattern.endsWith('/**') && matchesGlob(repoPath, normalizedPattern.slice(0, -3))
      return literalDirectory || subtreeGlob
    }))
  const addFile = absolute => {
    if (stopped || seen.has(absolute) || isIgnoredFile(absolute)) return
    seen.add(absolute)

    let st
    try {
      st = fs.lstatSync(absolute)
    } catch (e) {
      note({ reason: 'unreadable-file', file: displayPath(absolute), message: e.message })
      return
    }
    if (st.isSymbolicLink()) {
      if (!isIgnoredFile(absolute)) note({ reason: 'symlink-skipped', file: displayPath(absolute) })
      return
    }
    if (!st.isFile() || !isScannable(absolute, includeDocs)) return
    if (st.size > MAX_FILE_BYTES) {
      note({
        reason: 'file-too-large',
        file: displayPath(absolute),
        bytes: st.size,
        limit_bytes: MAX_FILE_BYTES,
      })
      return
    }
    if (files.length >= MAX_FILES) {
      stopped = true
      if (!fileLimitWarned) {
        note({
          reason: 'file-count-cap',
          file: displayPath(absolute),
          limit_files: MAX_FILES,
          message: `file-count cap (${MAX_FILES}) reached; remaining files skipped`,
        })
        fileLimitWarned = true
      }
      return
    }
    files.push(displayPath(absolute))
  }

  const walk = absolute => {
    if (stopped || excludedFiles.has(canonicalPath(absolute))) return
    let st
    try {
      st = fs.lstatSync(absolute)
    } catch (e) {
      note({ reason: 'unreadable-path', file: displayPath(absolute), message: e.message })
      return
    }
    if (st.isSymbolicLink()) {
      if (!isIgnoredFile(absolute)) note({ reason: 'symlink-skipped', file: displayPath(absolute) })
      return
    }
    if (!st.isDirectory()) {
      addFile(absolute)
      return
    }
    if (isIgnoredDirectoryTree(absolute)) return
    if (SKIP_DIRS.has(path.basename(absolute))) return
    let names
    try {
      names = fs.readdirSync(absolute)
    } catch (e) {
      note({ reason: 'unreadable-directory', file: displayPath(absolute), message: e.message })
      return
    }
    for (const name of names) {
      walk(path.join(absolute, name))
      if (stopped) return
    }
  }

  const listGitFiles = (absoluteTarget, gitRoot) => {
    const relativeTarget = path.relative(gitRoot, absoluteTarget) || '.'
    const result = spawnSync('git', [
      '--literal-pathspecs', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', relativeTarget,
    ], {
      cwd: gitRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: GIT_MAX_BUFFER,
    })
    if (result.error || result.status !== 0) {
      const detail = result.error?.message || result.stderr?.trim() || `exit ${result.status}`
      note({
        reason: 'git-listing-failure',
        file: displayPath(absoluteTarget),
        message: `git file listing failed: ${detail}; no recursive fallback used`,
      })
      return
    }
    const tracked = spawnSync('git', [
      '--literal-pathspecs', 'ls-files', '-z', '--cached', '--stage', '--', relativeTarget,
    ], {
      cwd: gitRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: GIT_MAX_BUFFER,
    })
    if (tracked.error || tracked.status !== 0) {
      const detail = tracked.error?.message || tracked.stderr?.trim() || `exit ${tracked.status}`
      note({
        reason: 'git-listing-failure',
        file: displayPath(absoluteTarget),
        message: `git index metadata listing failed: ${detail}; no recursive fallback used`,
      })
      return
    }
    const gitlinks = new Set()
    for (const record of tracked.stdout.split('\0')) {
      if (!record) continue
      const separator = record.indexOf('\t')
      const metadata = separator === -1 ? '' : record.slice(0, separator)
      const relativeFile = separator === -1 ? '' : record.slice(separator + 1)
      if (!/^[0-7]{6} [0-9a-f]+ [0-3]$/.test(metadata) || !relativeFile) {
        note({
          reason: 'git-listing-failure',
          file: displayPath(absoluteTarget),
          message: 'git index metadata listing returned a malformed record; no recursive fallback used',
        })
        return
      }
      if (metadata.startsWith('160000 ')) gitlinks.add(relativeFile)
    }
    for (const relativeFile of result.stdout.split('\0')) {
      if (stopped) break
      if (!relativeFile) continue
      const absoluteFile = path.resolve(gitRoot, relativeFile)
      if (gitlinks.has(relativeFile)) {
        if (!isIgnoredFile(absoluteFile)) note({ reason: 'submodule-skipped', file: displayPath(absoluteFile) })
        continue
      }
      if (relativeFile.endsWith('/')) {
        if (!isIgnoredFile(absoluteFile)) note({ reason: 'nested-repository-skipped', file: displayPath(absoluteFile) })
        continue
      }
      if (path.relative(gitRoot, absoluteFile).split(path.sep).some(part => SKIP_DIRS.has(part))) continue
      addFile(absoluteFile)
    }
  }

  for (const target of targets) {
    const absoluteTarget = path.resolve(target)
    let st
    try {
      st = fs.lstatSync(absoluteTarget)
    } catch (e) {
      console.error(`model-eol: warning: target not found, skipping ${target}`)
      continue
    }
    validTargets.push(absoluteTarget)
    if (st.isSymbolicLink()) {
      note({ reason: 'symlink-skipped', file: displayPath(absoluteTarget) })
      continue
    }

    let resolvedTarget
    try {
      resolvedTarget = fs.realpathSync(absoluteTarget)
    } catch {
      resolvedTarget = absoluteTarget
    }
    const gitRoot = noGit ? null : gitRootFor(resolvedTarget)
    if (gitRoot) listGitFiles(resolvedTarget, gitRoot)
    else walk(absoluteTarget)
  }

  return { files, notes, validTargets }
}

export const collectFiles = (targets, options = {}) => collectFilesDetailed(targets, options).files

export const scanTargets = ({
  targets,
  entries,
  keys,
  includeDocs = false,
  ignoreModels = [],
  ignorePaths = [],
  ignoreRoots = [],
  ignoredFiles = [],
  policyForFile = null,
  routeForReference = null,
  mappedRoutesForFile = null,
  noGit = false,
  classificationPathFor = null,
}) => {
  const collected = collectFilesDetailed(targets, { includeDocs, ignorePaths, ignoreRoots, ignoredFiles, policyForFile, noGit })
  if (collected.validTargets.length === 0) throw new Error('no valid targets remain')
  const { files } = collected
  const pattern = buildModelPattern(keys)
  const ignoredSets = models => ({
    keys: new Set(models),
    canonicalIds: new Set(models.map(key => entries.get(key)?.entry.id ?? key)),
  })
  const baseIgnored = ignoredSets(ignoreModels)
  const ignoresModel = (file, matched, id = null) => {
    const configured = policyForFile?.(path.resolve(file))?.ignore?.models ?? []
    const dynamicIgnored = configured.length ? ignoredSets(configured) : null
    return baseIgnored.keys.has(matched) || (id !== null && baseIgnored.canonicalIds.has(id)) ||
      dynamicIgnored?.keys.has(matched) || (id !== null && dynamicIgnored?.canonicalIds.has(id))
  }
  const modelRefs = []
  const candidateRefs = []
  const integrationHints = []

  const modelEolDocument = (file, text) => {
    if (!file.endsWith('.json')) return false
    try {
      const value = JSON.parse(text)
      const productSchema = [value?.spec, value?.schema, value?.plan_schema]
        .some(identifier => typeof identifier === 'string' && (identifier.startsWith('model-eol/') || identifier.startsWith('model-eol.')))
      const generatedCycloneDx = value?.bomFormat === 'CycloneDX' &&
        value?.metadata?.properties?.some(property =>
          property?.name === 'model-eol:generator' && property?.value === 'model-eol/inventory-cyclonedx@0.1')
      return productSchema || generatedCycloneDx
    } catch {
      return false
    }
  }

  const generatedSource = text => {
    const header = text.slice(0, 8192)
    return /This file was generated by BAML/i.test(header) ||
      /Code generated .* DO NOT EDIT/i.test(header) ||
      /^\s*(?:[/#*;-]+\s*)?@generated\b/im.test(header) ||
      /AUTO[- ]GENERATED FILE[\s\S]{0,240}DO NOT EDIT/i.test(header)
  }

  const routeClassification = route => {
    const usage = cloudSignals.some(([provider]) => provider === route.via)
      ? 'cloud-provider'
      : gatewaySignals.some(([provider]) => provider === route.via)
        ? 'gateway'
        : 'model-reference'
    return {
      usage,
      provider: route.via,
      confidence: 'high',
      evidence: `configured route ${route.index} via ${route.via}`,
    }
  }

  const pushModelRef = ({ file, line, lineText = null, matchIndex = null, occurrence: precomputedOccurrence = null, matched, record, classification, route = null, mappedFrom = null }) => {
    if (ignoresModel(file, matched, record.entry.id) || (mappedFrom && ignoresModel(file, mappedFrom, record.entry.id))) return
    const waivers = policyForFile?.(path.resolve(file))?.waivers ?? []
    const occurrence = precomputedOccurrence !== null
      ? precomputedOccurrence
      : [...lineText.matchAll(new RegExp(escapeRegExp(matched), 'g'))]
          .findIndex(match => match.index === (matchIndex ?? lineText.indexOf(matched)))
    modelRefs.push({
      kind: 'model-reference',
      file,
      line,
      matched,
      id: record.entry.id,
      entry: record.entry,
      publisher: record.publisher,
      source: record.source,
      feedNote: record.feedNote,
      policy: record.policy,
      generated: record.generated,
      usage: classification.usage,
      resolved_provider: classification.provider,
      confidence: classification.confidence,
      evidence: classification.evidence,
      occurrence: occurrence < 0 ? 0 : occurrence,
      route_index: route?.index ?? null,
      mapped_from: mappedFrom,
      waivers,
    })
  }

  const scannerMode = parseScannerMode(process.env)
  const nativeBin = scannerMode === 'js' ? null : resolveNativeScannerBin(process.env)
  if (scannerMode === 'rust' && !nativeBin) {
    throw new Error('MODEL_EOL_SCANNER=rust requested, but model-eol-scan binary was not found; build with `cargo build --release --manifest-path rust/Cargo.toml` or set MODEL_EOL_SCANNER_BIN')
  }

  if (nativeBin && files.length > 0) {
    const perFileSelectedMappings = files.map(file => {
      const selectedMappings = new Map()
      for (const configuredRoute of mappedRoutesForFile?.(file) ?? []) {
        const route = routeForReference?.({ file, matched: configuredRoute.match, id: null }) ?? null
        if (!route?.model) continue
        selectedMappings.set(`${route.index}:${route.match}`, route)
      }
      return selectedMappings
    })
    const fileJobs = files.map((file, idx) => ({
      file,
      classifiedFile: classificationPathFor ? classificationPathFor(file) : file,
      mappedRoutes: [...perFileSelectedMappings[idx].values()].map(route => ({
        index: route.index,
        via: route.via,
        match: route.match,
        model: route.model,
      })),
    }))
    const nativeResults = runNativeBatchScan({ binPath: nativeBin, keys, entries, fileJobs })
    for (let fi = 0; fi < files.length; fi++) {
      const file = files[fi]
      const res = nativeResults[fi]
      const selectedMappings = perFileSelectedMappings[fi]
      for (const item of res.notes) {
        collected.notes.push(item.message !== undefined
          ? { reason: item.reason, file, message: item.message }
          : { reason: item.reason, file })
      }
      const resolvedProvidersByLine = new Map()
      const markResolvedProvider = (line, provider) => {
        let set = resolvedProvidersByLine.get(line)
        if (!set) {
          set = new Set()
          resolvedProvidersByLine.set(line, set)
        }
        set.add(provider)
      }
      for (const m of res.modelRefs) {
        if (m.mappedFrom !== null) {
          const route = selectedMappings.get(`${m.routeIndex}:${m.mappedFrom}`) ?? null
          const record = (route ? entries.get(route.model) : null) ?? entries.get(m.id)
          if (!record) continue
          markResolvedProvider(m.line, m.provider)
          pushModelRef({
            file,
            line: m.line,
            occurrence: m.occurrence,
            matched: m.matched,
            record,
            classification: {
              usage: m.usage,
              provider: m.provider,
              confidence: m.confidence,
              evidence: m.evidence,
            },
            route,
            mappedFrom: m.mappedFrom,
          })
          continue
        }
        const record = entries.get(m.matched) ?? entries.get(m.id)
        if (!record) continue
        const route = routeForReference?.({ file, matched: m.matched, id: record.entry.id }) ?? null
        const classification = route
          ? routeClassification(route)
          : {
              usage: m.usage,
              provider: m.provider,
              confidence: m.confidence,
              evidence: m.evidence,
            }
        if (route) markResolvedProvider(m.line, route.via)
        pushModelRef({
          file,
          line: m.line,
          occurrence: m.occurrence,
          matched: m.matched,
          record,
          classification,
          route,
        })
      }
      for (const c of res.candidateRefs) {
        if (ignoresModel(file, c.matched)) continue
        candidateRefs.push({
          kind: 'candidate-model-reference',
          file,
          line: c.line,
          matched: c.matched,
          usage: c.usage,
          resolved_provider: c.provider,
          confidence: c.confidence,
          evidence: c.evidence,
          reason: 'model-like string not present in loaded feeds',
        })
      }
      for (const s of res.signals) {
        if (resolvedProvidersByLine.get(s.line)?.has(s.provider)) continue
        integrationHints.push({
          kind: 'integration-hint',
          usage: s.usage,
          provider: s.provider,
          file,
          line: s.line,
          matched: s.matched,
          evidence: s.evidence,
        })
      }
    }
    return { files, modelRefs, candidateRefs, integrationHints, notes: collected.notes, validTargets: collected.validTargets }
  }

  for (const file of files) {
    const classifiedFile = classificationPathFor ? classificationPathFor(file) : file
    let bytes
    try {
      bytes = fs.readFileSync(file)
    } catch (e) {
      collected.notes.push({ reason: 'unreadable-file', file, message: e.message })
      continue
    }
    let text
    try {
      text = utf8Decoder.decode(bytes)
    } catch (e) {
      collected.notes.push({ reason: 'invalid-utf8', file, message: e.message })
      continue
    }
    // Product artifacts and generated clients describe model IDs but are not
    // authoritative usage or safe migration targets.
    if (modelEolDocument(file, text)) {
      collected.notes.push({ reason: 'model-eol-document-skipped', file })
      continue
    }
    if (generatedSource(text)) {
      collected.notes.push({ reason: 'generated-artifact-skipped', file })
      continue
    }
    const lines = text.split('\n')
    for (const [i, lineText] of lines.entries()) {
      const signals = findSignals(lineText)
      const candidates = findCandidates(lineText, entries)
      const mappedSources = new Set()
      const mappedSpans = []
      const resolvedProviders = new Set()
      const selectedMappings = new Map()
      for (const configuredRoute of mappedRoutesForFile?.(file) ?? []) {
        const route = routeForReference?.({ file, matched: configuredRoute.match, id: null }) ?? null
        if (!route?.model) continue
        selectedMappings.set(`${route.index}:${route.match}`, route)
      }
      for (const route of selectedMappings.values()) {
        const record = entries.get(route.model)
        if (!record) continue
        const exactRoutePattern = new RegExp(`(?<![A-Za-z0-9._:/-])${escapeRegExp(route.match)}(?![A-Za-z0-9._:/-])`, 'g')
        for (const match of lineText.matchAll(exactRoutePattern)) {
          mappedSources.add(route.match)
          mappedSpans.push({ start: match.index, end: match.index + route.match.length })
          resolvedProviders.add(route.via)
          pushModelRef({
            file,
            line: i + 1,
            lineText,
            matchIndex: match.index,
            matched: route.match,
            record,
            classification: routeClassification(route),
            route,
            mappedFrom: route.match,
          })
        }
      }

      if (pattern) {
        pattern.lastIndex = 0
        let m
        while ((m = pattern.exec(lineText)) !== null) {
          if (mappedSpans.some(span => m.index >= span.start && m.index + m[1].length <= span.end)) continue
          const record = entries.get(m[1])
          const route = routeForReference?.({ file, matched: m[1], id: record.entry.id }) ?? null
          const classification = route ? routeClassification(route) : classifyRef({
            file: classifiedFile,
            line: i + 1,
            lines,
            publisher: record.publisher,
          })
          if (route) resolvedProviders.add(route.via)
          pushModelRef({
            file,
            line: i + 1,
            lineText,
            matchIndex: m.index,
            matched: m[1],
            record,
            classification,
            route,
          })
        }
      }

      for (const candidate of candidates) {
        if (mappedSources.has(candidate) || isKnownModel(candidate, entries) || obviousCandidateNoise(candidate)) continue
        if (ignoresModel(file, candidate)) continue
        const classification = classifyRef({
          file: classifiedFile,
          line: i + 1,
          lines,
          publisher: 'unknown',
        })
        candidateRefs.push({
          kind: 'candidate-model-reference',
          file,
          line: i + 1,
          matched: candidate,
          usage: classification.usage,
          resolved_provider: classification.provider,
          confidence: classification.confidence === 'high' ? 'medium' : 'low',
          evidence: classification.evidence,
          reason: 'model-like string not present in loaded feeds',
        })
      }
      for (const signal of signals) {
        if (resolvedProviders.has(signal.provider)) continue
        integrationHints.push({
          kind: 'integration-hint',
          usage: signal.usage,
          provider: signal.provider,
          file,
          line: i + 1,
          matched: signal.matched,
          evidence: signal.evidence,
        })
      }
    }
  }

  return { files, modelRefs, candidateRefs, integrationHints, notes: collected.notes, validTargets: collected.validTargets }
}
