#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { lifecycleFor, loadFeeds } from '../lib/feeds.mjs'
import { parseScannerMode, resolveNativeScannerBin } from '../lib/native-scanner.mjs'
import { scanTargets } from '../lib/scanner.mjs'
import { validateFeed } from '../lib/validate-feed.mjs'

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

  // Differential parity for eval-feed across all committed feeds and channels.
  const fixedNowIso = '2026-08-15T12:00:00Z'
  const fixedNow = new Date(fixedNowIso)
  const feedFiles = fs.readdirSync(path.join(root, 'feeds')).filter(f => f.endsWith('.json')).sort()
  let evaluatedPairs = 0
  for (const file of feedFiles) {
    const fullPath = path.join(root, 'feeds', file)
    const feed = JSON.parse(fs.readFileSync(fullPath, 'utf8'))
    for (const via of [null, 'aws-bedrock', 'azure-ai-foundry', 'vertex-ai']) {
      const args = ['eval-feed', '--file', fullPath, '--days', '90', '--now', fixedNowIso]
      if (via) args.push('--via', via)
      const res = spawnSync(nativeBin, args, { encoding: 'utf8' })
      assert(res.status === 0, `eval-feed succeeds for ${file} (via=${via ?? 'publisher'})`)
      const out = JSON.parse(res.stdout)
      assert(out.schema === 'model-eol-scan/eval-feed@1', `eval-feed schema matches for ${file}`)
      assert(out.models.length === feed.models.length, `eval-feed model count matches for ${file}`)
      for (let i = 0; i < feed.models.length; i++) {
        const entry = feed.models[i]
        const jsLife = lifecycleFor(entry, {
          days: 90,
          via,
          today: fixedNow,
          policy: feed.policy ?? null,
          generated: feed.generated,
        })
        const rsLife = out.models[i]
        const expected = {
          status: jsLife.status,
          shutdown: jsLife.shutdown ?? null,
          date_precision: jsLife.date_precision ?? null,
          distribution_status: jsLife.distribution_status ?? null,
          via: jsLife.via ?? null,
          days: jsLife.days ?? null,
          safe_until: jsLife.safe_until ?? null,
        }
        const actual = {
          status: rsLife.status,
          shutdown: rsLife.shutdown,
          date_precision: rsLife.date_precision,
          distribution_status: rsLife.distribution_status,
          via: rsLife.via,
          days: rsLife.days,
          safe_until: rsLife.safe_until,
        }
        if (!isDeepStrictEqual(expected, actual)) {
          throw new Error(`eval-feed parity mismatch on ${file} model ${entry.id} (via=${via}): JS=${JSON.stringify(expected)} RS=${JSON.stringify(actual)}`)
        }
        evaluatedPairs++
      }
    }
  }
  assert(evaluatedPairs > 0, `eval-feed matches JS lifecycleFor across all committed feeds and channels (${evaluatedPairs} checks)`)

  // Verify --format rows expands aliases and sorts by id, and enforces HTTPS evidence unless overridden.
  const rowsRes = spawnSync(nativeBin, ['eval-feed', '--format', 'rows', '--days', '90', '--now', '2026-06-01T12:00:00Z'], {
    input: fs.readFileSync(path.join(syntheticFeedDir, 'openai.json'), 'utf8'),
    encoding: 'utf8',
  })
  assert(rowsRes.status === 0, 'eval-feed --format rows succeeds from stdin')
  const rowsOut = JSON.parse(rowsRes.stdout)
  assert(rowsOut.schema === 'model-eol-scan/registry-rows@1', 'eval-feed rows emits expected schema')
  assert(isDeepStrictEqual(rowsOut.rows.map(r => r.id), ['synth-model', 'synth-model-2026-01-01', 'synth-model-next']), 'eval-feed rows expands aliases and sorts ids')
  assert(rowsOut.rows[0].status === 'retiring' && rowsOut.rows[0].evidence[0].url === 'https://example.invalid/deprecations', 'eval-feed rows computes retiring status and evidence')

  const httpFeed = JSON.stringify({
    spec: 'model-eol/0.1',
    publisher: 'openai',
    generated: '2026-06-01T00:00:00Z',
    source: 'http://example.invalid/deprecations',
    models: [{ id: 'm1', shutdown: '2026-07-01' }],
  })
  const httpBlocked = spawnSync(nativeBin, ['eval-feed', '--now', '2026-06-01T00:00:00Z'], { input: httpFeed, encoding: 'utf8' })
  assert(httpBlocked.status === 2, 'eval-feed refuses http:// evidence by default')
  const httpAllowed = spawnSync(nativeBin, ['eval-feed', '--allow-http-evidence', '--now', '2026-06-01T00:00:00Z'], { input: httpFeed, encoding: 'utf8' })
  assert(httpAllowed.status === 0, 'eval-feed accepts http:// evidence with --allow-http-evidence')

  // Negative validation parity against validateFeed().
  const kelvinFallback = `publisher-fallbac${String.fromCharCode(0x212a)}`
  const invalidFeeds = [
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', extra: 1, models: [] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-02-29T00:00:00Z', models: [] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', source: 'https://e.invalid', models: [{ id: 'a', announced: '2026-07-02', shutdown: '2026-07-01' }] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', source: 'https://e.invalid', models: [{ id: 'a', shutdown: '2026-07-01', date_precision: 'tentative', announced: '2026-06-01' }] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', models: [{ id: 'a', replacement: 'does-not-exist' }] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', models: [{ id: 'a', distributions: [{ via: 'PUBLISHER' }] }] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', models: [{ id: 'a', distributions: [{ via: kelvinFallback }] }] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', models: [{ id: 'a', distributions: [{ via: 'aws-bedrock', model_ids: [] }] }] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', models: [{ id: 'a', distributions: [{ via: 'aws-bedrock', model_ids: ['vendor.a-v1:0', 'vendor.a-v1:0'] }] }] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', models: [{ id: 'a', distributions: [{ via: 'aws-bedrock', model_ids: ['bad id'] }] }] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', models: [{ id: 'a', external_ids: {} }] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', models: [{ id: 'a', external_ids: { 'Publisher-Fallback': ['vendor/a'] } }] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', models: [{ id: 'a', external_ids: { [kelvinFallback]: ['vendor/a'] } }] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', models: [{ id: 'a', external_ids: { 'aws-bedrock': ['vendor.a-v1:0'] }, distributions: [{ via: 'aws-bedrock' }] }] },
    { spec: 'model-eol/0.1', publisher: 'x', generated: '2026-06-01T00:00:00Z', models: [{ id: 'a', external_ids: { openrouter: ['vendor/a', 'vendor/a'] } }] },
  ]
  for (const [idx, bad] of invalidFeeds.entries()) {
    assert(validateFeed(bad).length > 0, `JS validateFeed rejects invalid case ${idx}`)
    const badRes = spawnSync(nativeBin, ['eval-feed', '--allow-http-evidence'], { input: JSON.stringify(bad), encoding: 'utf8' })
    assert(badRes.status === 2, `Rust eval-feed rejects invalid case ${idx}`)
  }

  // Error-path parity for external_ids channel keys between JS validateFeed and Rust eval-feed.
  const externalIdPathCases = [
    ['identifier channel', { openrouter: ['vendor/a', 'vendor/a'] }],
    ['hyphenated channel', { 'together-ai': [] }],
    ['empty channel', { '': ['vendor/a'] }],
    ['NUL control char channel', { 'open\u0000router': ['vendor/a'] }],
    ['newline control char channel', { 'open\nrouter': ['vendor/a'] }],
    ['C1 control char channel', { 'open\u0085router': ['vendor/a'] }],
    ['Kelvin-sign reserved channel', { [kelvinFallback]: ['vendor/a'] }],
  ]
  for (const [label, externalIds] of externalIdPathCases) {
    const bad = {
      spec: 'model-eol/0.1',
      publisher: 'x',
      generated: '2026-06-01T00:00:00Z',
      models: [{ id: 'a', external_ids: externalIds }],
    }
    const jsErrors = validateFeed(bad)
    assert(jsErrors.length > 0, `JS validateFeed rejects ${label}`)
    const badRes = spawnSync(nativeBin, ['eval-feed', '--allow-http-evidence'], { input: JSON.stringify(bad), encoding: 'utf8' })
    assert(badRes.status === 2, `Rust eval-feed rejects ${label}`)
    const expectedLine = `model-eol-scan: ${jsErrors[0].path}: ${jsErrors[0].message}\n`
    assert(badRes.stderr === expectedLine, `Rust error path matches JS for ${label}: got ${JSON.stringify(badRes.stderr)} expected ${JSON.stringify(expectedLine)}`)
  }

  const validCrossChannelFeed = {
    spec: 'model-eol/0.1',
    publisher: 'anthropic',
    generated: '2026-06-01T00:00:00Z',
    source: 'https://example.invalid/deprecations',
    models: [{
      id: 'claude-sonnet-4-20250514',
      external_ids: { openrouter: ['anthropic/claude-sonnet-4', 'anthropic/claude-sonnet-4:beta'] },
      distributions: [
        { via: 'aws-bedrock', model_ids: ['anthropic.claude-sonnet-4-20250514-v1:0'], status: 'active' },
        { via: 'vertex-ai', model_ids: ['publishers/anthropic/models/claude-sonnet-4@20250514'] },
      ],
    }],
  }
  assert(validateFeed(validCrossChannelFeed).length === 0, 'JS validateFeed accepts distributions[].model_ids and external_ids')
  const validCrossRes = spawnSync(nativeBin, ['eval-feed', '--now', '2026-06-01T00:00:00Z'], {
    input: JSON.stringify(validCrossChannelFeed),
    encoding: 'utf8',
  })
  assert(validCrossRes.status === 0, 'Rust eval-feed accepts distributions[].model_ids and external_ids')
} finally {
  if (prevMode === undefined) delete process.env.MODEL_EOL_SCANNER
  else process.env.MODEL_EOL_SCANNER = prevMode
  if (prevBin === undefined) delete process.env.MODEL_EOL_SCANNER_BIN
  else process.env.MODEL_EOL_SCANNER_BIN = prevBin
  fs.rmSync(emptyDir, { recursive: true, force: true })
  fs.rmSync(syntheticFeedDir, { recursive: true, force: true })
}
