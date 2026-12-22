#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { loadFeeds } from '../lib/feeds.mjs'
import { parseScannerMode, resolveNativeScannerBin } from '../lib/native-scanner.mjs'
import { scanTargets } from '../lib/scanner.mjs'

const root = path.resolve(import.meta.dirname, '..')
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg)
  console.log(`ok: ${msg}`)
}

// Scanner mode parsing and fail-closed validation.
assert(parseScannerMode({}) === 'auto', 'default scanner mode is auto')
assert(parseScannerMode({ MODEL_EOL_SCANNER: '  ' }) === 'auto', 'blank scanner mode defaults to auto')
assert(parseScannerMode({ MODEL_EOL_SCANNER: 'js' }) === 'js', 'js scanner mode accepted')
assert(parseScannerMode({ MODEL_EOL_SCANNER: 'RUST' }) === 'rust', 'rust scanner mode accepted case-insensitively')
assert(parseScannerMode({ MODEL_EOL_SCANNER: 'native' }) === 'rust', 'native alias maps to rust mode')
let badModeError = ''
try {
  parseScannerMode({ MODEL_EOL_SCANNER: 'bogus' })
} catch (error) {
  badModeError = error.message
}
assert(badModeError.includes('invalid MODEL_EOL_SCANNER'), 'invalid scanner mode is refused')

let badBinError = ''
try {
  resolveNativeScannerBin({ MODEL_EOL_SCANNER_BIN: path.join(root, 'does-not-exist-bin') })
} catch (error) {
  badBinError = error.message
}
assert(badBinError.includes('does not point to an executable file'), 'missing MODEL_EOL_SCANNER_BIN is refused')

// Verify rust/Cargo.toml keeps zero external crate dependencies.
const cargoToml = fs.readFileSync(path.join(root, 'rust', 'Cargo.toml'), 'utf8')
const depsMatch = cargoToml.match(/\[dependencies\]([\s\S]*?)(?:\n\[|$)/)
const depLines = (depsMatch?.[1] ?? '')
  .split('\n')
  .map(line => line.trim())
  .filter(line => line && !line.startsWith('#'))
assert(depLines.length === 0, 'rust/Cargo.toml declares zero crate dependencies')

const syntheticFeedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-eol-native-feed-'))
fs.writeFileSync(path.join(syntheticFeedDir, 'openai.json'), JSON.stringify({
  spec: 'model-eol/0.1',
  publisher: 'openai',
  generated: '2026-06-01T00:00:00Z',
  source: 'https://example.invalid/deprecations',
  models: [
    {
      id: 'synth-model-2026-01-01',
      aliases: ['synth-model'],
      shutdown: '2026-07-01',
      replacement: 'synth-model-next',
    },
    {
      id: 'synth-model-next',
    },
  ],
}))
const syntheticFeeds = loadFeeds(syntheticFeedDir)
const loaded = loadFeeds(path.join(root, 'feeds'))
const prevMode = process.env.MODEL_EOL_SCANNER
const prevBin = process.env.MODEL_EOL_SCANNER_BIN

// Verify MODEL_EOL_SCANNER=rust fails closed when no binary is available.
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-eol-native-test-'))
try {
  process.env.MODEL_EOL_SCANNER = 'rust'
  process.env.MODEL_EOL_SCANNER_BIN = path.join(emptyDir, 'missing-bin')
  let missingRustErr = ''
  try {
    scanTargets({ targets: [path.join(root, 'test/fixture')], entries: syntheticFeeds.entries, keys: syntheticFeeds.keys })
  } catch (error) {
    missingRustErr = error.message
  }
  assert(missingRustErr.includes('does not point to an executable file'), 'rust mode refuses a missing binary without falling back')
} finally {
  if (prevMode === undefined) delete process.env.MODEL_EOL_SCANNER
  else process.env.MODEL_EOL_SCANNER = prevMode
  if (prevBin === undefined) delete process.env.MODEL_EOL_SCANNER_BIN
  else process.env.MODEL_EOL_SCANNER_BIN = prevBin
}

const nativeBin = resolveNativeScannerBin(process.env)
if (!nativeBin) {
  fs.rmSync(emptyDir, { recursive: true, force: true })
  fs.rmSync(syntheticFeedDir, { recursive: true, force: true })
  console.log('ok: native binary not built in this environment; parity checks skipped')
  process.exit(0)
}

try {
  // Build edge-case fixture directory covering routes, duplicates, BOM, invalid UTF-8, generated code, and signals.
  fs.writeFileSync(path.join(emptyDir, 'multi.js'), [
    '\uFEFFimport OpenAI from "openai"',
    'const a = "synth-model-2026-01-01"; const b = "synth-model-2026-01-01";',
    'const c = "synth-model"; const d = "gpt-99-unreleased";',
    'const routed = "my-azure-deploy";',
    'const proxy = "LiteLLM"; const notProxy = "LiteLlm";',
  ].join('\n'))
  fs.writeFileSync(path.join(emptyDir, 'azure_client.py'), 'model = "synth-model"\n')
  fs.writeFileSync(path.join(emptyDir, 'generated.ts'), '// @generated\nconst m = "synth-model";\n')
  fs.writeFileSync(path.join(emptyDir, 'report.json'), JSON.stringify({ spec: 'model-eol/0.1', models: [{ id: 'synth-model' }] }))
  fs.writeFileSync(path.join(emptyDir, 'bad.py'), Buffer.from([0x6d, 0x3d, 0xff, 0xfe]))

  const syntheticRoute = { index: 0, via: 'azure-ai-foundry', match: 'my-azure-deploy', model: 'synth-model-2026-01-01' }
  const runBoth = (targets, feedData, extra = {}) => {
    process.env.MODEL_EOL_SCANNER = 'js'
    const js = scanTargets({ targets, entries: feedData.entries, keys: feedData.keys, ...extra })
    process.env.MODEL_EOL_SCANNER = 'rust'
    const rust = scanTargets({ targets, entries: feedData.entries, keys: feedData.keys, ...extra })
    return { js, rust }
  }

  const normNotes = notes => notes.map(n => ({ reason: n.reason, file: n.file }))

  const fixturePair = runBoth([path.join(root, 'test/fixture')], loaded)
  assert(isDeepStrictEqual(fixturePair.js.files, fixturePair.rust.files), 'fixture file list matches between JS and Rust')
  assert(isDeepStrictEqual(fixturePair.js.modelRefs, fixturePair.rust.modelRefs), 'fixture modelRefs match between JS and Rust')
  assert(isDeepStrictEqual(fixturePair.js.candidateRefs, fixturePair.rust.candidateRefs), 'fixture candidateRefs match between JS and Rust')
  assert(isDeepStrictEqual(fixturePair.js.integrationHints, fixturePair.rust.integrationHints), 'fixture integrationHints match between JS and Rust')
  assert(isDeepStrictEqual(normNotes(fixturePair.js.notes), normNotes(fixturePair.rust.notes)), 'fixture notes match between JS and Rust')

  const edgePair = runBoth([emptyDir], syntheticFeeds, {
    noGit: true,
    mappedRoutesForFile: () => [syntheticRoute],
    routeForReference: ({ matched }) => (matched === syntheticRoute.match ? syntheticRoute : null),
    classificationPathFor: file => (file.endsWith('azure_client.py') ? 'cloud/bedrock/client.py' : file),
  })
  assert(isDeepStrictEqual(edgePair.js.files, edgePair.rust.files), 'edge-case file list matches between JS and Rust')
  assert(isDeepStrictEqual(edgePair.js.modelRefs, edgePair.rust.modelRefs), 'edge-case modelRefs match between JS and Rust')
  assert(isDeepStrictEqual(edgePair.js.candidateRefs, edgePair.rust.candidateRefs), 'edge-case candidateRefs match between JS and Rust')
  assert(isDeepStrictEqual(edgePair.js.integrationHints, edgePair.rust.integrationHints), 'edge-case integrationHints match between JS and Rust')
  assert(isDeepStrictEqual(normNotes(edgePair.js.notes), normNotes(edgePair.rust.notes)), 'edge-case notes match between JS and Rust')
  assert(edgePair.rust.modelRefs.some(r => r.mapped_from === 'my-azure-deploy' && r.resolved_provider === 'azure-ai-foundry'), 'mapped route matched in Rust')
  assert(edgePair.rust.modelRefs.some(r => r.occurrence === 1), 'second occurrence index preserved in Rust')
  assert(edgePair.rust.modelRefs.some(r => r.resolved_provider === 'aws-bedrock'), 'classificationPathFor override honored in Rust')
} finally {
  if (prevMode === undefined) delete process.env.MODEL_EOL_SCANNER
  else process.env.MODEL_EOL_SCANNER = prevMode
  if (prevBin === undefined) delete process.env.MODEL_EOL_SCANNER_BIN
  else process.env.MODEL_EOL_SCANNER_BIN = prevBin
  fs.rmSync(emptyDir, { recursive: true, force: true })
  fs.rmSync(syntheticFeedDir, { recursive: true, force: true })
}
