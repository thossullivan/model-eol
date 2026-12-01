#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'

import { parseCliArgs } from '../lib/cli.mjs'
import { HELD_BACK_SOURCE_PATTERN, SHA_PATTERN, assertExactKeys, isPlainObject } from '../lib/receipts.mjs'
import { findDuplicateJsonKey } from '../lib/strict-json.mjs'

export const FEED_REFRESH_OUTCOME_SCHEMA = 'model-eol/feed-refresh-outcome@0.1'
export const MARKER_FILE = 'feed-refresh-outcome.json'
export const MARKER_MAX_BYTES = 16 * 1024
const RUN_ID_PATTERN = /^[1-9][0-9]{0,19}$/
const RUN_ATTEMPT_PATTERN = /^[1-9][0-9]{0,4}$/

const usage = 'Usage: node scripts/feed-refresh-marker.mjs create --run-id ID --run-attempt N --refresh-sha SHA --changed true|false --held-back-file FILE --out FILE'

export function assertValidMarker(marker) {
  if (!isPlainObject(marker)) throw new Error('feed refresh outcome must be a JSON object')
  assertExactKeys(marker, ['schema', 'run_id', 'run_attempt', 'refresh_commit', 'status', 'changed', 'held_back'], 'feed refresh outcome')
  if (marker.schema !== FEED_REFRESH_OUTCOME_SCHEMA) throw new Error(`unsupported feed refresh outcome schema ${JSON.stringify(marker.schema)}`)
  if (typeof marker.run_id !== 'string' || !RUN_ID_PATTERN.test(marker.run_id)) throw new Error('feed refresh outcome run_id must be a decimal run id')
  if (typeof marker.run_attempt !== 'string' || !RUN_ATTEMPT_PATTERN.test(marker.run_attempt)) throw new Error('feed refresh outcome run_attempt must be a decimal run attempt')
  if (typeof marker.refresh_commit !== 'string' || !SHA_PATTERN.test(marker.refresh_commit)) throw new Error('feed refresh outcome refresh_commit must be a lowercase hexadecimal commit')
  if (marker.status !== 'held-back') throw new Error('feed refresh outcome status must be held-back')
  if (typeof marker.changed !== 'boolean') throw new Error('feed refresh outcome changed must be boolean')
  if (!Array.isArray(marker.held_back) || !marker.held_back.length) throw new Error('feed refresh outcome held_back must be a non-empty array')
  for (const source of marker.held_back) {
    if (typeof source !== 'string' || !HELD_BACK_SOURCE_PATTERN.test(source)) throw new Error('feed refresh outcome held_back must list source names')
  }
  if (new Set(marker.held_back).size !== marker.held_back.length) throw new Error('feed refresh outcome held_back names a source more than once')
  return marker
}

export function parseMarker(bytes) {
  if (bytes.length > MARKER_MAX_BYTES) throw new Error(`feed refresh outcome is larger than ${MARKER_MAX_BYTES} bytes`)
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error('feed refresh outcome is not UTF-8')
  }
  let marker
  try {
    marker = JSON.parse(text)
  } catch (error) {
    throw new Error(`feed refresh outcome is not JSON: ${error.message}`)
  }
  const duplicate = findDuplicateJsonKey(text)
  if (duplicate !== null && duplicate !== undefined) throw new Error(`feed refresh outcome repeats the key ${duplicate}`)
  return assertValidMarker(marker)
}

export function readMarkerDirectory(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  if (entries.length !== 1 || entries[0].name !== MARKER_FILE || !entries[0].isFile()) {
    throw new Error(`feed refresh outcome artifact must hold exactly one regular file named ${MARKER_FILE}`)
  }
  const file = path.join(dir, MARKER_FILE)
  if (fs.statSync(file).size > MARKER_MAX_BYTES) throw new Error(`feed refresh outcome is larger than ${MARKER_MAX_BYTES} bytes`)
  return parseMarker(fs.readFileSync(file))
}

export function createMarker({ runId, runAttempt, refreshSha, changed, heldBack }) {
  return assertValidMarker({
    schema: FEED_REFRESH_OUTCOME_SCHEMA,
    run_id: String(runId),
    run_attempt: String(runAttempt),
    refresh_commit: refreshSha,
    status: 'held-back',
    changed,
    held_back: heldBack.map(item => item?.source),
  })
}

function main(argv) {
  const { values, positionals } = parseCliArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'run-id': { type: 'string' },
      'run-attempt': { type: 'string' },
      'refresh-sha': { type: 'string' },
      changed: { type: 'string' },
      'held-back-file': { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    help: usage,
  })
  if (values.help) {
    console.log(usage)
    return 0
  }
  if (positionals.length !== 1 || positionals[0] !== 'create') throw Object.assign(new Error(`command must be create\n${usage}`), { exitCode: 2 })
  for (const name of ['run-id', 'run-attempt', 'refresh-sha', 'changed', 'held-back-file', 'out']) {
    if (!values[name]) throw Object.assign(new Error(`--${name} is required\n${usage}`), { exitCode: 2 })
  }
  if (!['true', 'false'].includes(values.changed)) throw Object.assign(new Error(`--changed must be true or false\n${usage}`), { exitCode: 2 })
  const heldBack = JSON.parse(fs.readFileSync(values['held-back-file'], 'utf8'))
  if (!Array.isArray(heldBack)) throw new Error('held-back file must hold an array')
  const marker = createMarker({ runId: values['run-id'], runAttempt: values['run-attempt'], refreshSha: values['refresh-sha'], changed: values.changed === 'true', heldBack })
  fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true })
  fs.writeFileSync(values.out, `${JSON.stringify(marker, null, 2)}\n`)
  console.log(`recorded held-back outcome for run ${marker.run_id}: ${marker.held_back.join(', ')}${marker.changed ? ' (feeds changed)' : ' (no feed changes)'}`)
  return 0
}

if (path.resolve(process.argv[1] ?? '') === path.resolve(import.meta.filename)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`feed refresh marker failed: ${error.message}`)
    process.exitCode = error.exitCode ?? 1
  }
}
