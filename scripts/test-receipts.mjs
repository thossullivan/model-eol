#!/usr/bin/env node

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import path from 'node:path'

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'

import { createFeedRefreshReceipt, validateFeedRefreshReceipt } from './feed-refresh-receipt.mjs'
import { createReleaseReceipt, validateReleaseReceipt } from './release-receipt.mjs'
import { MARKER_MAX_BYTES, createMarker } from './feed-refresh-marker.mjs'
import { Refusal, resolveRefreshReceipt } from './resolve-refresh-receipt.mjs'
import { validateJsonSchema } from '../lib/json-schema.mjs'
import {
  EVAL_RESULTS_SCHEMA,
  FEED_REFRESH_RECEIPT_SCHEMA,
  RELEASE_RECEIPT_SCHEMA,
  assertSha512Integrity,
  assertValidEvalResults,
  assertValidFeedRefreshReceipt,
  assertValidReleaseReceipt,
  sha512Integrity,
} from '../lib/receipts.mjs'
import { loadDocumentSchemaCatalog, validateDocument } from '../lib/validate-document.mjs'

const root = path.resolve(import.meta.dirname, '..')
const catalog = loadDocumentSchemaCatalog()
const commit = 'a'.repeat(40)
const runUrl = 'https://github.com/thossullivan/model-eol/actions/runs/123456'
const integrity = sha512Integrity(Buffer.from('model-eol receipt fixture'))

const kinds = {
  'feed-refresh-receipt': { schema: FEED_REFRESH_RECEIPT_SCHEMA, validate: assertValidFeedRefreshReceipt },
  'npm-release-result': { schema: RELEASE_RECEIPT_SCHEMA, validate: assertValidReleaseReceipt },
  eval: { schema: EVAL_RESULTS_SCHEMA, validate: assertValidEvalResults },
}

const schemaErrors = (type, document) => validateJsonSchema(document, catalog.byType.get(type), { registry: catalog.registry })

const valid = {
  clean: ['feed-refresh-receipt', createFeedRefreshReceipt({ repoDir: root, state: 'clean', checkedAt: '2026-10-19T05:23:00Z', refreshRunUrl: runUrl, refreshSha: commit })],
  pending: ['feed-refresh-receipt', createFeedRefreshReceipt({ repoDir: root, state: 'pending', checkedAt: '2026-10-19T05:23:00.125Z', refreshRunUrl: runUrl, refreshSha: 'b'.repeat(64), pendingPrUrl: 'https://github.com/thossullivan/model-eol/pull/115' })],
  'pending held back': ['feed-refresh-receipt', createFeedRefreshReceipt({ repoDir: root, state: 'pending', checkedAt: '2026-10-19T05:23:00Z', refreshRunUrl: runUrl, refreshSha: commit, pendingPrUrl: 'https://github.com/thossullivan/model-eol/pull/116', heldBack: [{ source: 'azure-ai-foundry', error: 'azure-ai-foundry lifecycle page has no recognised lifecycle table' }, { source: 'mistral', error: 'line one\nline two ~~~~' }] })],
  released: ['npm-release-result', createReleaseReceipt({ sourceCommit: commit, version: '0.8.4', releaseCommit: 'c'.repeat(40), registryIntegrity: integrity })],
  'not released': ['npm-release-result', createReleaseReceipt({ sourceCommit: commit })],
  'configured eval': ['eval', {
    schema: EVAL_RESULTS_SCHEMA,
    generated: '2026-10-19T05:23:00.000Z',
    base_sha: commit,
    plan_digest: 'd'.repeat(64),
    eval_config_digest: 'e'.repeat(64),
    configured: true,
    results: [
      { publisher: 'openai', id: 'gpt-4', via: null, feed_digest: 'f'.repeat(64), status: 'pass', exit_code: 0, report: 'ok' },
      { publisher: 'openai', id: 'gpt-4', via: 'azure-ai-foundry', feed_digest: '1'.repeat(64), status: 'fail', exit_code: 1, report: null },
      { publisher: 'anthropic', id: 'claude-x', via: null, feed_digest: '2'.repeat(64), status: 'timeout', exit_code: null, report: null },
    ],
  }],
  'unconfigured eval': ['eval', {
    schema: EVAL_RESULTS_SCHEMA,
    generated: '2026-10-19T05:23:00.000Z',
    base_sha: commit,
    plan_digest: 'd'.repeat(64),
    eval_config_digest: 'e'.repeat(64),
    configured: false,
    results: [],
  }],
}

for (const [name, [type, document]] of Object.entries(valid)) {
  assert.doesNotThrow(() => kinds[type].validate(document), `${name} receipt passes its code validator`)
  assert.deepEqual(schemaErrors(type, document), [], `${name} receipt passes its public schema`)
  const result = validateDocument(document)
  assert.equal(result.type, type, `${name} receipt is detected by its schema value`)
  assert.deepEqual(result.errors, [], `${name} receipt passes model-eol validate`)
}
assert(valid.clean[1].feeds.length > 0 && valid.clean[1].feeds.every(feed => feed.path.startsWith('feeds/')), 'the clean fixture hashes the repository feeds')

const withFeeds = (receipt, feeds) => ({ ...structuredClone(receipt), feeds })
const clean = () => structuredClone(valid.clean[1])
const pending = () => structuredClone(valid.pending[1])
const heldBack = () => structuredClone(valid['pending held back'][1])
const released = () => structuredClone(valid.released[1])
const notReleased = () => structuredClone(valid['not released'][1])
const configured = () => structuredClone(valid['configured eval'][1])
const unconfigured = () => structuredClone(valid['unconfigured eval'][1])
const set = (factory, mutate) => () => {
  const document = factory()
  mutate(document)
  return document
}
const nonCanonicalIntegrity = `${integrity.slice(0, -3)}${integrity.at(-3) === 'B' ? 'C' : 'B'}==`
const shortIntegrity = `sha512-${crypto.randomBytes(63).toString('base64')}`
const sha384PrefixIntegrity = `sha384-${integrity.slice('sha512-'.length)}`

const invalid = [
  ['feed-refresh-receipt', 'non-object receipt', () => [], true],
  ['feed-refresh-receipt', 'unknown key', set(clean, receipt => { receipt.extra = true }), true],
  ['feed-refresh-receipt', 'wrong schema string', set(clean, receipt => { receipt.schema = 'model-eol/feed-refresh-receipt@0.2' }), true],
  ['feed-refresh-receipt', 'unknown state', set(clean, receipt => { receipt.state = 'dirty' }), true],
  ['feed-refresh-receipt', 'changed disagrees with state', set(clean, receipt => { receipt.changed = true }), true],
  ['feed-refresh-receipt', 'pending disagrees with state', set(pending, receipt => { receipt.pending = false }), true],
  ['feed-refresh-receipt', 'pending without pending_pr', set(pending, receipt => { delete receipt.pending_pr }), true],
  ['feed-refresh-receipt', 'clean with pending_pr', set(clean, receipt => { receipt.pending_pr = 'https://github.com/thossullivan/model-eol/pull/1' }), true],
  ['feed-refresh-receipt', 'uppercase commit hex', set(clean, receipt => { receipt.refresh_commit = 'A'.repeat(40) }), true],
  ['feed-refresh-receipt', 'short commit', set(clean, receipt => { receipt.refresh_commit = 'a'.repeat(39) }), true],
  ['feed-refresh-receipt', 'http refresh_run', set(clean, receipt => { receipt.refresh_run = 'http://github.com/thossullivan/model-eol/actions/runs/1' }), true],
  ['feed-refresh-receipt', 'refresh_run with userinfo', set(clean, receipt => { receipt.refresh_run = 'https://user@github.com/thossullivan/model-eol/actions/runs/1' }), true],
  ['feed-refresh-receipt', 'http pending_pr', set(pending, receipt => { receipt.pending_pr = 'http://github.com/thossullivan/model-eol/pull/1' }), true],
  ['feed-refresh-receipt', 'checked_at with an offset', set(clean, receipt => { receipt.checked_at = '2026-10-19T05:23:00+00:00' }), true],
  ['feed-refresh-receipt', 'checked_at on an impossible date', set(clean, receipt => { receipt.checked_at = '2026-02-30T05:23:00Z' }), true],
  ['feed-refresh-receipt', 'empty feeds', () => withFeeds(clean(), []), true],
  ['feed-refresh-receipt', 'feed outside feeds/', () => withFeeds(clean(), [{ path: 'schema/model-eol.schema.json', sha256: '0'.repeat(64) }]), true],
  ['feed-refresh-receipt', 'nested feed path', () => withFeeds(clean(), [{ path: 'feeds/sub/openai.json', sha256: '0'.repeat(64) }]), true],
  ['feed-refresh-receipt', 'bad feed digest', set(clean, receipt => { receipt.feeds[0].sha256 = '0'.repeat(63) }), true],
  ['feed-refresh-receipt', 'unknown feed key', set(clean, receipt => { receipt.feeds[0].size = 1 }), true],
  ['feed-refresh-receipt', 'pending with changed false', set(pending, receipt => { receipt.changed = false }), true],
  ['feed-refresh-receipt', 'refresh_run with only a password', set(clean, receipt => { receipt.refresh_run = 'https://:p@github.com/thossullivan/model-eol/actions/runs/1' }), true],
  ['feed-refresh-receipt', 'uppercase feed name', () => withFeeds(clean(), [{ path: 'feeds/OpenAI.json', sha256: '0'.repeat(64) }]), true],
  ['feed-refresh-receipt', 'underscore feed name', () => withFeeds(clean(), [{ path: 'feeds/open_ai.json', sha256: '0'.repeat(64) }]), true],
  ['feed-refresh-receipt', 'exact duplicate feed item', () => withFeeds(clean(), [clean().feeds[0], clean().feeds[0]]), true],
  ['feed-refresh-receipt', 'unsorted feeds', () => withFeeds(clean(), [...clean().feeds].reverse()), false],
  ['feed-refresh-receipt', 'duplicate feed path', () => withFeeds(clean(), [
    { path: 'feeds/openai.json', sha256: '0'.repeat(64) },
    { path: 'feeds/openai.json', sha256: '1'.repeat(64) },
  ]), false],
  ['feed-refresh-receipt', 'clean with held_back', set(clean, receipt => { receipt.held_back = heldBack().held_back }), true],
  ['feed-refresh-receipt', 'empty held_back', set(heldBack, receipt => { receipt.held_back = [] }), true],
  ['feed-refresh-receipt', 'held_back is not an array', set(heldBack, receipt => { receipt.held_back = { source: 'mistral', error: 'x' } }), true],
  ['feed-refresh-receipt', 'held_back entry with an extra key', set(heldBack, receipt => { receipt.held_back[0].exit_code = 1 }), true],
  ['feed-refresh-receipt', 'held_back entry without error', set(heldBack, receipt => { delete receipt.held_back[0].error }), true],
  ['feed-refresh-receipt', 'held_back entry with an empty error', set(heldBack, receipt => { receipt.held_back[0].error = '' }), true],
  ['feed-refresh-receipt', 'held_back source with uppercase', set(heldBack, receipt => { receipt.held_back[0].source = 'Mistral' }), true],
  ['feed-refresh-receipt', 'held_back source with a space', set(heldBack, receipt => { receipt.held_back[0].source = 'aws bedrock' }), true],
  ['feed-refresh-receipt', 'held_back naming one source twice', set(heldBack, receipt => { receipt.held_back[1].source = receipt.held_back[0].source }), false],

  ['npm-release-result', 'non-object result', () => null, true],
  ['npm-release-result', 'unknown key', set(released, receipt => { receipt.extra = true }), true],
  ['npm-release-result', 'wrong schema string', set(released, receipt => { receipt.schema = 'model-eol/npm-release-result@0.1' }), true],
  ['npm-release-result', 'released is not boolean', set(notReleased, receipt => { receipt.released = 'false' }), true],
  ['npm-release-result', 'released true without version', set(released, receipt => { delete receipt.version }), true],
  ['npm-release-result', 'released false with version', set(notReleased, receipt => { receipt.version = '0.8.4' }), true],
  ['npm-release-result', 'numeric released with every release field', set(released, receipt => { receipt.released = 1 }), true],
  ['npm-release-result', 'tag outside the release tag pattern', set(released, receipt => { receipt.tag = 'release-0.8.4' }), true],
  ['npm-release-result', 'canonical 63-byte sha512 integrity', set(released, receipt => { receipt.registry_integrity = shortIntegrity }), true],
  ['npm-release-result', 'sha384 prefix on a 64-byte digest', set(released, receipt => { receipt.registry_integrity = sha384PrefixIntegrity }), true],
  ['npm-release-result', 'tag mismatch', set(released, receipt => { receipt.tag = 'v0.8.3' }), false],
  ['npm-release-result', 'non-0.x version', set(released, receipt => { receipt.version = '1.0.0'; receipt.tag = 'v1.0.0' }), true],
  ['npm-release-result', 'leading-zero version', set(released, receipt => { receipt.version = '0.08.4'; receipt.tag = 'v0.08.4' }), true],
  ['npm-release-result', 'bad source commit', set(notReleased, receipt => { receipt.source_commit = 'g'.repeat(40) }), true],
  ['npm-release-result', 'bad release commit', set(released, receipt => { receipt.release_commit = 'a'.repeat(65) }), true],
  ['npm-release-result', 'sha256 integrity', set(released, receipt => { receipt.registry_integrity = `sha256-${crypto.createHash('sha256').update('x').digest('base64')}` }), true],
  ['npm-release-result', 'non-canonical sha512 integrity', set(released, receipt => { receipt.registry_integrity = nonCanonicalIntegrity }), true],
  ['npm-release-result', 'unpadded sha512 integrity', set(released, receipt => { receipt.registry_integrity = integrity.replace(/=+$/, '') }), true],

  ['eval', 'non-object manifest', () => 'eval', true],
  ['eval', 'unknown top-level key', set(configured, manifest => { manifest.extra = true }), true],
  ['eval', 'unknown result key', set(configured, manifest => { manifest.results[0].extra = true }), true],
  ['eval', 'missing result key', set(configured, manifest => { delete manifest.results[1].report }), true],
  ['eval', 'wrong schema string', set(configured, manifest => { manifest.schema = 'model-eol.eval/0.2' }), true],
  ['eval', 'generated with an offset', set(configured, manifest => { manifest.generated = '2026-10-19T05:23:00+02:00' }), true],
  ['eval', 'generated on an impossible date', set(configured, manifest => { manifest.generated = '2026-02-30T00:00:00Z' }), true],
  ['eval', 'empty result id', set(configured, manifest => { manifest.results[0].id = '' }), true],
  ['eval', 'numeric result id', set(configured, manifest => { manifest.results[0].id = 4 }), true],
  ['eval', 'missing result id', set(configured, manifest => { delete manifest.results[0].id }), true],
  ['eval', 'bad base_sha', set(configured, manifest => { manifest.base_sha = 'a'.repeat(39) }), true],
  ['eval', 'bad plan digest', set(configured, manifest => { manifest.plan_digest = 'D'.repeat(64) }), true],
  ['eval', 'bad config digest', set(configured, manifest => { manifest.eval_config_digest = '0'.repeat(40) }), true],
  ['eval', 'configured is not boolean', set(configured, manifest => { manifest.configured = 1 }), true],
  ['eval', 'results is not an array', set(unconfigured, manifest => { manifest.results = {} }), true],
  ['eval', 'unconfigured with results', set(unconfigured, manifest => { manifest.results = configured().results }), true],
  ['eval', 'bad status enum', set(configured, manifest => { manifest.results[1].status = 'skipped' }), true],
  ['eval', 'pass with a non-zero exit code', set(configured, manifest => { manifest.results[0].exit_code = 1 }), true],
  ['eval', 'pass without an exit code', set(configured, manifest => { manifest.results[0].exit_code = null }), true],
  ['eval', 'fractional exit code', set(configured, manifest => { manifest.results[1].exit_code = 1.5 }), true],
  ['eval', 'unsafe exit code', set(configured, manifest => { manifest.results[1].exit_code = 2 ** 53 }), true],
  ['eval', 'empty publisher', set(configured, manifest => { manifest.results[0].publisher = '' }), true],
  ['eval', 'numeric via', set(configured, manifest => { manifest.results[0].via = 7 }), true],
  ['eval', 'bad feed digest', set(configured, manifest => { manifest.results[0].feed_digest = 'f'.repeat(65) }), true],
  ['eval', 'numeric report', set(configured, manifest => { manifest.results[0].report = 0 }), true],
]

for (const [type, name, build, schemaExpresses] of invalid) {
  const document = build()
  assert.throws(() => kinds[type].validate(document), Error, `${type} ${name} is rejected by the code validator`)
  const errors = schemaErrors(type, document)
  if (schemaExpresses) assert(errors.length > 0, `${type} ${name} is rejected by the public schema`)
  else assert.deepEqual(errors, [], `${type} ${name} is a code-only rule the schema leaves to the validator`)
  const result = validateDocument(document, { type })
  assert(result.errors.length > 0, `${type} ${name} is rejected by model-eol validate`)
  if (!schemaExpresses) assert(result.errors.every(error => error.keyword === 'model-eol-receipt'), `${type} ${name} is rejected through the shared receipt validator`)
}

assert.throws(() => assertSha512Integrity(nonCanonicalIntegrity), /canonical 64-byte/, 'the fixture integrity is non-canonical for the code validator too')
assert.equal(Buffer.from(shortIntegrity.slice('sha512-'.length), 'base64').toString('base64'), shortIntegrity.slice('sha512-'.length), 'the 63-byte fixture is canonical base64')
assert.throws(() => assertSha512Integrity(shortIntegrity), /canonical 64-byte/, 'a canonical 63-byte digest fails only the length rule')
assert.throws(() => assertSha512Integrity(sha384PrefixIntegrity), /npm sha512 Subresource Integrity/, 'a 64-byte digest under another algorithm prefix fails the prefix rule')

const impossibleGenerated = set(configured, manifest => { manifest.generated = '2026-02-30T00:00:00Z' })()
assert.throws(() => assertValidEvalResults(impossibleGenerated), /generated must be a valid UTC ISO 8601 instant/, 'the code validator rejects an impossible generated date')
assert(schemaErrors('eval', impossibleGenerated).some(error => error.path === '$.generated' && error.keyword === 'format'), 'the eval schema rejects an impossible generated date through format date-time')
const duplicateItem = withFeeds(clean(), [clean().feeds[0], clean().feeds[0]])
assert(schemaErrors('feed-refresh-receipt', duplicateItem).some(error => error.keyword === 'uniqueItems'), 'the refresh schema rejects an exact duplicate feed item through uniqueItems')
assert(schemaErrors('npm-release-result', set(released, receipt => { receipt.tag = 'release-0.8.4' })()).some(error => error.path === '$.tag' && error.keyword === 'pattern'), 'the release schema pins the tag pattern')

for (const [type, document, label] of [
  ['eval', set(unconfigured, manifest => { delete manifest.configured })(), 'eval without configured'],
  ['eval', set(configured, manifest => { delete manifest.results[0].status })(), 'eval result without status'],
  ['feed-refresh-receipt', set(clean, receipt => { delete receipt.state })(), 'refresh receipt without state'],
  ['npm-release-result', set(notReleased, receipt => { delete receipt.released })(), 'release result without released'],
]) {
  const errors = schemaErrors(type, document)
  assert(errors.some(error => error.keyword === 'required'), `${label} reports the missing discriminator`)
  assert(!errors.some(error => error.message.includes('matched 2')), `${label} does not report an ambiguous oneOf match`)
}

const schemeUrls = [
  ['HTTPS://github.com/thossullivan/model-eol/actions/runs/1', false],
  ['https://@github.com/thossullivan/model-eol/actions/runs/1', false],
  ['https:github.com/thossullivan/model-eol/actions/runs/1', false],
  [' https://github.com/thossullivan/model-eol/actions/runs/1', false],
  ['https://GitHub.com/thossullivan/model-eol/actions/runs/1', true],
  ['https://github.com:443/thossullivan/model-eol/actions/runs/1', true],
]
for (const [url, schemaAccepts] of schemeUrls) {
  const receipt = set(clean, document => { document.refresh_run = url })()
  assert.doesNotThrow(() => assertValidFeedRefreshReceipt(receipt), `the code validator accepts WHATWG-parseable ${JSON.stringify(url)}`)
  assert.equal(schemaErrors('feed-refresh-receipt', receipt).length === 0, schemaAccepts, `the refresh schema ${schemaAccepts ? 'accepts' : 'refuses'} ${JSON.stringify(url)}`)
}

const unnormalized = set(clean, receipt => { receipt.refresh_run = 'https://GitHub.com:443/thossullivan/model-eol/actions/runs/123456' })()
assert.equal(validateFeedRefreshReceipt(unnormalized, { repoDir: root, expectedRunUrl: runUrl }).matches, true, '--expected-run-url compares the normalized receipt URL')
assert.equal(validateFeedRefreshReceipt(clean(), { repoDir: root, expectedRunUrl: 'https://GITHUB.COM/thossullivan/model-eol/actions/runs/123456' }).matches, true, '--expected-run-url normalizes the expected URL')
assert.throws(() => validateFeedRefreshReceipt(clean(), { repoDir: root, expectedRunUrl: `${runUrl}7` }), /does not match/, '--expected-run-url still rejects a different run')

for (const [label, receipt] of [
  ['unsorted feeds', withFeeds(clean(), [...clean().feeds].reverse())],
  ['state dirty', set(clean, document => { document.state = 'dirty' })()],
]) {
  assert.throws(() => validateFeedRefreshReceipt(receipt, { repoDir: root }), Error, `the feed-refresh script validator rejects ${label}`)
}
assert.throws(() => validateReleaseReceipt(set(released, receipt => { receipt.tag = 'v0.8.3' })()), /does not match version/, 'the release script validator rejects a tag mismatch')

const cliTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'model-eol-receipts-'))
try {
  for (const [label, receipt] of [
    ['unsorted feeds', withFeeds(clean(), [...clean().feeds].reverse())],
    ['state dirty', set(clean, document => { document.state = 'dirty' })()],
  ]) {
    const file = path.join(cliTemp, `${label.replaceAll(' ', '-')}.json`)
    fs.writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`)
    const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'feed-refresh-receipt.mjs'), 'verify', '--repo-dir', root, '--receipt', file, '--require-match'], { encoding: 'utf8' })
    assert.equal(result.status, 1, `feed-refresh verify exits 1 for ${label}: ${result.stderr}`)
    assert.match(result.stderr, /feed refresh receipt failed/, `feed-refresh verify names the failure for ${label}`)
  }
  const script = path.join(root, 'scripts', 'feed-refresh-receipt.mjs')
  const create = (name, extra) => {
    const out = path.join(cliTemp, `${name}.json`)
    const result = spawnSync(process.execPath, [script, 'create', '--repo-dir', root, '--out', out, '--checked-at', '2026-10-19T05:23:00Z', '--refresh-run-url', runUrl, '--refresh-sha', commit, ...extra], { encoding: 'utf8' })
    return { result, out }
  }
  const heldBackFile = path.join(cliTemp, 'held-back.json')
  const emptyHeldBackFile = path.join(cliTemp, 'held-back-empty.json')
  fs.writeFileSync(heldBackFile, `${JSON.stringify(heldBack().held_back, null, 2)}\n`)
  fs.writeFileSync(emptyHeldBackFile, '[]\n')
  const prUrl = ['--state', 'pending', '--pending-pr-url', 'https://github.com/thossullivan/model-eol/pull/116']
  const withField = create('with-held-back', [...prUrl, '--held-back-file', heldBackFile])
  assert.equal(withField.result.status, 0, withField.result.stderr)
  assert.deepEqual(JSON.parse(fs.readFileSync(withField.out, 'utf8')).held_back, heldBack().held_back, 'create --held-back-file copies every held-back source and its error into a pending receipt')
  assert.match(withField.result.stdout, /holding back azure-ai-foundry, mistral/, 'create names the held-back sources')
  const emptyField = create('empty-held-back', [...prUrl, '--held-back-file', emptyHeldBackFile])
  assert.equal(emptyField.result.status, 0, emptyField.result.stderr)
  assert(!Object.hasOwn(JSON.parse(fs.readFileSync(emptyField.out, 'utf8')), 'held_back'), 'an empty held-back list leaves held_back out of the receipt')
  const cleanField = create('clean-held-back', ['--state', 'clean', '--held-back-file', heldBackFile])
  assert.equal(cleanField.result.status, 1, 'create refuses held-back sources on a clean receipt')
  assert.match(cleanField.result.stderr, /a clean receipt cannot include held_back/)
  assert(!fs.existsSync(cleanField.out), 'a refused held-back receipt writes no file')
  for (const [label, file] of [['with held_back', withField.out], ['without held_back', emptyField.out]]) {
    const verified = spawnSync(process.execPath, [script, 'verify', '--repo-dir', root, '--receipt', file, '--expected-run-url', runUrl, '--expected-refresh-sha', commit, '--require-match'], { encoding: 'utf8' })
    assert.equal(verified.status, 0, `the Pages receipt check accepts a pending receipt ${label}: ${verified.stderr}`)
  }
} finally {
  fs.rmSync(cliTemp, { recursive: true, force: true })
}
assert.throws(() => createFeedRefreshReceipt({ repoDir: root, state: 'clean', checkedAt: '2026-10-19T05:23:00Z', refreshRunUrl: runUrl, refreshSha: commit, heldBack: heldBack().held_back }), /clean receipt cannot include held_back/, 'createFeedRefreshReceipt refuses held_back on a clean receipt')
assert.equal(validateFeedRefreshReceipt(heldBack(), { repoDir: root, expectedRunUrl: runUrl, expectedRefreshSha: commit }).matches, true, 'a pending receipt with held_back verifies against the feeds it hashes')
for (const [type, { schema }] of Object.entries(kinds)) {
  assert.equal(catalog.byType.get(type).properties.schema.const, schema, `${type} schema pins the exact receipt schema string`)
  const unknownVersion = validateDocument({ schema: `${schema}.9` })
  assert.equal(unknownVersion.type, null, `an unknown ${type} version is not auto-detected as ${type}`)
}

const fallbackTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'model-eol-receipt-fallback-'))
try {
  const shaFor = id => String(id).padStart(40, 'c')
  const runUrlFor = id => `https://github.com/thossullivan/model-eol/actions/runs/${id}`
  const run = (id, conclusion, status = 'completed', attempt = 1) => ({ databaseId: id, headSha: shaFor(id), url: runUrlFor(id), status, conclusion, attempt })
  const otherRepo = path.join(fallbackTemp, 'other-repo')
  fs.cpSync(path.join(root, 'feeds'), path.join(otherRepo, 'feeds'), { recursive: true })
  const firstFeed = fs.readdirSync(path.join(otherRepo, 'feeds')).find(name => name.endsWith('.json'))
  fs.appendFileSync(path.join(otherRepo, 'feeds', firstFeed), ' ')
  const receiptFor = (id, { state = 'clean', heldBack = [], repoDir = root } = {}) => JSON.stringify(createFeedRefreshReceipt({
    repoDir,
    state,
    checkedAt: '2026-11-23T05:23:00Z',
    refreshRunUrl: runUrlFor(id),
    refreshSha: shaFor(id),
    pendingPrUrl: state === 'pending' ? 'https://github.com/thossullivan/model-eol/pull/160' : null,
    heldBack: heldBack.map(source => ({ source, error: `${source} page changed` })),
  }))
  const markerFor = (id, changed, heldBack = ['mistral'], extra = {}) => JSON.stringify({ ...createMarker({ runId: id, runAttempt: 1, refreshSha: shaFor(id), changed, heldBack: heldBack.map(source => ({ source, error: 'x' })) }), ...extra })
  let scenario = 0
  const resolve = (runs, artifacts, { preReceipt = [], missingCommits = [] } = {}) => {
    const workDir = path.join(fallbackTemp, `work-${scenario++}`)
    const io = {
      commitExists: sha => !missingCommits.includes(sha),
      hasReceiptScript: sha => !preReceipt.includes(sha),
      listArtifacts: id => Object.keys(artifacts[id] ?? {}),
      download: (id, name, dir) => {
        const files = artifacts[id]?.[name]
        if (!files) return false
        for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), content)
        return true
      },
    }
    const logs = []
    try {
      return { ...resolveRefreshReceipt({ runs, repoDir: root, workDir, io, log: message => logs.push(message) }), logs }
    } catch (error) {
      return { error, logs }
    }
  }
  const receiptArtifact = content => ({ 'feed-refresh-receipt.json': content })
  const markerArtifact = content => ({ 'feed-refresh-outcome.json': content })

  const clean = resolve([run(10, 'success')], { 10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10)) } })
  assert.equal(clean.run?.databaseId, 10, `a successful run with a clean matching receipt is used: ${clean.error?.message}`)

  const partial = resolve([run(20, 'failure'), run(10, 'success')], {
    20: { 'feed-refresh-outcome': markerArtifact(markerFor(20, true, ['mistral', 'azure-ai-foundry'])), 'feed-refresh-receipt': receiptArtifact(receiptFor(20, { state: 'pending', heldBack: ['mistral', 'azure-ai-foundry'] })) },
    10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10)) },
  })
  assert.equal(partial.run?.databaseId, 20, `a failed run with a held-back marker and a held_back receipt matching main is used: ${partial.error?.message}`)
  assert.deepEqual(partial.receipt.held_back.map(item => item.source), ['mistral', 'azure-ai-foundry'])

  const stepped = resolve([run(30, 'failure'), run(20, 'failure'), run(10, 'success')], {
    30: { 'feed-refresh-outcome': markerArtifact(markerFor(30, false, ['mistral'])) },
    20: { 'feed-refresh-outcome': markerArtifact(markerFor(20, true)), 'feed-refresh-receipt': receiptArtifact(receiptFor(20, { state: 'pending', heldBack: ['mistral'] })) },
  })
  assert.equal(stepped.run?.databaseId, 20, `a marked held-back run that changed nothing is stepped over: ${stepped.error?.message}`)
  assert.match(stepped.logs.join('\n'), /refresh run 30 held back mistral and changed no feeds; looking at older runs/)
  const steppedToClean = resolve([run(31, 'failure'), run(30, 'failure'), run(10, 'success')], {
    31: { 'feed-refresh-outcome': markerArtifact(markerFor(31, false, ['aws-bedrock'])) },
    30: { 'feed-refresh-outcome': markerArtifact(markerFor(30, false, ['mistral'])) },
    10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10)) },
  })
  assert.equal(steppedToClean.run?.databaseId, 10, `several marked no-change runs are stepped over down to a clean receipt: ${steppedToClean.error?.message}`)

  const refusals = [
    ['a failed run without a marker', [run(20, 'failure'), run(10, 'success')], { 20: { 'feed-refresh-receipt': receiptArtifact(receiptFor(20, { state: 'pending', heldBack: ['mistral'] })) }, 10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10)) } }, /failed without a held-back outcome marker/],
    ['an unmarked failed run that changed nothing', [run(30, 'failure'), run(10, 'success')], { 10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10)) } }, /failed without a held-back outcome marker/],
    ['a marked run whose receipt has no held_back', [run(20, 'failure')], { 20: { 'feed-refresh-outcome': markerArtifact(markerFor(20, true)), 'feed-refresh-receipt': receiptArtifact(receiptFor(20, { state: 'pending' })) } }, /receipt holds back nothing/],
    ['a marked run whose receipt holds back other sources', [run(20, 'failure')], { 20: { 'feed-refresh-outcome': markerArtifact(markerFor(20, true, ['mistral'])), 'feed-refresh-receipt': receiptArtifact(receiptFor(20, { state: 'pending', heldBack: ['aws-bedrock'] })) } }, /receipt holds back aws-bedrock/],
    ['a marked run with changes but no receipt', [run(20, 'failure')], { 20: { 'feed-refresh-outcome': markerArtifact(markerFor(20, true)) } }, /changed feeds but has no receipt/],
    ['a no-change marker beside a receipt', [run(30, 'failure'), run(10, 'success')], { 30: { 'feed-refresh-outcome': markerArtifact(markerFor(30, false)), 'feed-refresh-receipt': receiptArtifact(receiptFor(30, { state: 'pending', heldBack: ['mistral'] })) }, 10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10)) } }, /changed no feeds but uploaded a receipt/],
    ['a held-back receipt that does not match main', [run(20, 'failure')], { 20: { 'feed-refresh-outcome': markerArtifact(markerFor(20, true)), 'feed-refresh-receipt': receiptArtifact(receiptFor(20, { state: 'pending', heldBack: ['mistral'], repoDir: otherRepo })) } }, /pending feed changes that are not on main/],
    ['a cancelled run, even with a marker', [run(20, 'cancelled'), run(10, 'success')], { 20: { 'feed-refresh-outcome': markerArtifact(markerFor(20, false)) }, 10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10)) } }, /is completed\/cancelled; refusing fallback/],
    ['a run still in progress', [run(20, null, 'in_progress'), run(10, 'success')], { 10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10)) } }, /is in_progress\/null/],
    ['a timed-out run', [run(20, 'timed_out')], {}, /is completed\/timed_out/],
    ['a successful run without a receipt', [run(10, 'success')], {}, /has no downloadable receipt/],
    ['a successful run whose clean receipt does not match main', [run(10, 'success')], { 10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10, { repoDir: otherRepo })) } }, /verified different feeds/],
    ['no runs at all', [], {}, /no successful or held-back feed-refresh receipt matches/],
  ]
  for (const [label, runs, artifacts, pattern] of refusals) {
    const result = resolve(runs, artifacts)
    assert(result.error instanceof Refusal, `the fallback refuses ${label}: ${result.error?.message ?? `used run ${result.run?.databaseId}`}`)
    assert.match(result.error.message, pattern, label)
  }
  assert.match(resolve([run(20, 'success')], {}, { missingCommits: [shaFor(20)] }).error.message, /names unavailable commit/)
  assert.equal(resolve([run(20, 'failure'), run(10, 'success')], { 10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10)) } }, { preReceipt: [shaFor(20)] }).run?.databaseId, 10, 'a run from before receipts existed is skipped as before')
  const wrongRunReceipt = resolve([run(20, 'failure')], { 20: { 'feed-refresh-outcome': markerArtifact(markerFor(20, true)), 'feed-refresh-receipt': receiptArtifact(receiptFor(21, { state: 'pending', heldBack: ['mistral'] })) } })
  assert(wrongRunReceipt.error && !(wrongRunReceipt.error instanceof Refusal) && /invalid feed refresh receipt from run 20/.test(wrongRunReceipt.error.message), 'a receipt from another run is invalid, as before')

  const marker = JSON.parse(markerFor(20, false))
  const malformed = [
    ['a wrong schema', JSON.stringify({ ...marker, schema: 'model-eol/feed-refresh-outcome@0.2' })],
    ['an extra key', JSON.stringify({ ...marker, receipt: false })],
    ['a missing key', JSON.stringify({ ...marker, changed: undefined })],
    ['a string changed flag', JSON.stringify({ ...marker, changed: 'false' })],
    ['a numeric run id', JSON.stringify({ ...marker, run_id: 20 })],
    ['another run id', JSON.stringify({ ...marker, run_id: '21' })],
    ['a numeric run attempt', JSON.stringify({ ...marker, run_attempt: 1 })],
    ['a zero run attempt', JSON.stringify({ ...marker, run_attempt: '0' })],
    ['a missing run attempt', JSON.stringify({ ...marker, run_attempt: undefined })],
    ['another commit', JSON.stringify({ ...marker, refresh_commit: shaFor(21) })],
    ['an uppercase commit', JSON.stringify({ ...marker, refresh_commit: shaFor(20).toUpperCase() })],
    ['another status', JSON.stringify({ ...marker, status: 'clean' })],
    ['an empty held_back', JSON.stringify({ ...marker, held_back: [] })],
    ['held_back objects', JSON.stringify({ ...marker, held_back: [{ source: 'mistral' }] })],
    ['an uppercase source', JSON.stringify({ ...marker, held_back: ['Mistral'] })],
    ['a repeated source', JSON.stringify({ ...marker, held_back: ['mistral', 'mistral'] })],
    ['a repeated key', JSON.stringify(marker).replace('"status":"held-back"', '"status":"held-back","status":"held-back"')],
    ['a JSON array', '[]'],
    ['text that is not JSON', 'held back'],
    ['bytes that are not UTF-8', Buffer.from([0x7b, 0xff, 0x7d])],
    ['an oversized file', `${JSON.stringify(marker)}${' '.repeat(MARKER_MAX_BYTES)}`],
  ]
  for (const [label, content] of malformed) {
    const result = resolve([run(20, 'failure'), run(10, 'success')], { 20: { 'feed-refresh-outcome': markerArtifact(content) }, 10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10)) } })
    assert(result.error instanceof Refusal, `the fallback refuses a marker with ${label}: ${result.error?.message ?? `used run ${result.run?.databaseId}`}`)
  }
  const twoFiles = resolve([run(20, 'failure'), run(10, 'success')], { 20: { 'feed-refresh-outcome': { 'feed-refresh-outcome.json': JSON.stringify(marker), 'extra.json': '{}' } }, 10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10)) } })
  assert.match(twoFiles.error?.message ?? '', /exactly one regular file/, 'a marker artifact with another file is refused')
  const renamed = resolve([run(20, 'failure'), run(10, 'success')], { 20: { 'feed-refresh-outcome': { 'outcome.json': JSON.stringify(marker) } }, 10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10)) } })
  assert.match(renamed.error?.message ?? '', /exactly one regular file/, 'a marker artifact under another file name is refused')
  assert.throws(() => createMarker({ runId: 20, runAttempt: 1, refreshSha: shaFor(20), changed: false, heldBack: [] }), /non-empty/, 'createMarker refuses an empty held-back list')
  const rerunStepOver = resolve([run(20, 'failure', 'completed', 2), run(10, 'success')], { 20: { 'feed-refresh-outcome': markerArtifact(markerFor(20, false)) }, 10: { 'feed-refresh-receipt': receiptArtifact(receiptFor(10)) } })
  assert.match(rerunStepOver.error?.message ?? '', /attempt 2 failed, but its held-back outcome marker is from attempt 1/, 'a no-change marker left by an earlier attempt does not let a failed re-run be stepped over')
  const rerunAccept = resolve([run(20, 'failure', 'completed', 2)], { 20: { 'feed-refresh-outcome': markerArtifact(markerFor(20, true)), 'feed-refresh-receipt': receiptArtifact(receiptFor(20, { state: 'pending', heldBack: ['mistral'] })) } })
  assert.match(rerunAccept.error?.message ?? '', /attempt 2 failed, but its held-back outcome marker is from attempt 1/, 'a held-back receipt left by an earlier attempt is not accepted for a failed re-run')
  const sameAttempt = resolve([run(20, 'failure', 'completed', 2)], { 20: { 'feed-refresh-outcome': markerArtifact(JSON.stringify({ ...JSON.parse(markerFor(20, true)), run_attempt: '2' })), 'feed-refresh-receipt': receiptArtifact(receiptFor(20, { state: 'pending', heldBack: ['mistral'] })) } })
  assert.equal(sameAttempt.error, undefined, `a held-back marker from the run's latest attempt is accepted: ${sameAttempt.error?.message}`)
  const noAttempt = resolve([{ ...run(20, 'failure'), attempt: undefined }], { 20: { 'feed-refresh-outcome': markerArtifact(markerFor(20, true)), 'feed-refresh-receipt': receiptArtifact(receiptFor(20, { state: 'pending', heldBack: ['mistral'] })) } })
  assert(noAttempt.error instanceof Refusal, 'a failed run listed without its attempt is refused')
  for (const url of [undefined, null, '']) {
    const noUrl = resolve([{ ...run(20, 'success'), url }], { 20: { 'feed-refresh-receipt': receiptArtifact(receiptFor(20)) } })
    assert.match(noUrl.error?.message ?? '', /has no run URL/, `a run listed with url ${JSON.stringify(url)} is refused`)
  }

  const stubRoot = path.join(fallbackTemp, 'stub')
  const stubBin = path.join(fallbackTemp, 'bin')
  fs.mkdirSync(stubBin)
  fs.writeFileSync(path.join(stubBin, 'gh'), [
    '#!/bin/sh',
    'if [ "$1" = run ] && [ "$2" = download ]; then',
    '  id=$3; name=""; dir=""',
    '  shift 3',
    '  while [ $# -gt 0 ]; do case "$1" in --name) name=$2; shift 2;; --dir) dir=$2; shift 2;; *) shift;; esac; done',
    '  [ -d "$STUB_ROOT/$id/$name" ] || exit 1',
    '  cp "$STUB_ROOT/$id/$name"/* "$dir"/',
    '  exit 0',
    'fi',
    'if [ "$1" = api ]; then',
    '  id=$(printf %s "$3" | sed -E "s#.*/runs/([0-9]+)/artifacts#\\1#")',
    '  [ -d "$STUB_ROOT/$id" ] && ls "$STUB_ROOT/$id"',
    '  exit 0',
    'fi',
    'exit 9',
  ].join('\n'), { mode: 0o755 })
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim()
  const cliRun = (id, conclusion) => ({ databaseId: id, headSha: head, url: runUrlFor(id), status: 'completed', conclusion, attempt: 1 })
  const stage = (id, name, file, content) => {
    fs.mkdirSync(path.join(stubRoot, String(id), name), { recursive: true })
    fs.writeFileSync(path.join(stubRoot, String(id), name, file), content)
  }
  const cliReceipt = (id, options) => JSON.stringify(createFeedRefreshReceipt({ repoDir: root, state: options.state, checkedAt: '2026-11-23T05:23:00Z', refreshRunUrl: runUrlFor(id), refreshSha: head, pendingPrUrl: options.state === 'pending' ? 'https://github.com/thossullivan/model-eol/pull/160' : null, heldBack: (options.heldBack ?? []).map(source => ({ source, error: 'x' })) }))
  stage(42, 'feed-refresh-outcome', 'feed-refresh-outcome.json', JSON.stringify(createMarker({ runId: 42, runAttempt: 1, refreshSha: head, changed: false, heldBack: [{ source: 'mistral' }] })))
  stage(41, 'feed-refresh-outcome', 'feed-refresh-outcome.json', JSON.stringify(createMarker({ runId: 41, runAttempt: 1, refreshSha: head, changed: true, heldBack: [{ source: 'azure-ai-foundry' }] })))
  stage(41, 'feed-refresh-receipt', 'feed-refresh-receipt.json', cliReceipt(41, { state: 'pending', heldBack: ['azure-ai-foundry'] }))
  const runsFile = path.join(fallbackTemp, 'runs.json')
  const cli = runs => {
    fs.writeFileSync(runsFile, JSON.stringify(runs))
    const out = path.join(fallbackTemp, `cli-${scenario++}`, 'feed-refresh-receipt.json')
    const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'resolve-refresh-receipt.mjs'), '--runs-file', runsFile, '--repo-dir', root, '--work-dir', path.join(fallbackTemp, `cli-work-${scenario}`), '--out', out], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${stubBin}:${process.env.PATH}`, STUB_ROOT: stubRoot, GITHUB_REPOSITORY: 'thossullivan/model-eol' },
    })
    return { ...result, out }
  }
  const accepted = cli([cliRun(42, 'failure'), cliRun(41, 'failure')])
  assert.equal(accepted.status, 0, `the fallback CLI steps over a marked no-change run and uses a held-back receipt: ${accepted.stderr}`)
  assert.match(accepted.stderr, /refresh run 42 held back mistral and changed no feeds/)
  assert.match(accepted.stdout, /using the pending receipt of refresh run 41, holding back azure-ai-foundry/)
  assert.deepEqual(JSON.parse(fs.readFileSync(accepted.out, 'utf8')).held_back.map(item => item.source), ['azure-ai-foundry'])
  const unmarked = cli([cliRun(43, 'failure'), cliRun(41, 'failure')])
  assert.equal(unmarked.status, 1, 'the fallback CLI refuses an unmarked failed run')
  assert.match(unmarked.stderr, /refresh run 43 failed without a held-back outcome marker/)
  assert(!fs.existsSync(unmarked.out), 'a refused fallback writes no receipt')
} finally {
  fs.rmSync(fallbackTemp, { recursive: true, force: true })
}

console.log('receipt schema and validator assertions passed')
