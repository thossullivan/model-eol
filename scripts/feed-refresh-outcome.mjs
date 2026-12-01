#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'

import { parseCliArgs } from '../lib/cli.mjs'

const PARTIAL_EXIT_CODE = 4

const usage = 'Usage: node scripts/feed-refresh-outcome.mjs --stage check|write --provider-code N --provider-report FILE --distributor-code N --distributor-report FILE [--check-held-back FILE] [--held-back-json FILE] [--held-back-markdown FILE] [--github-output FILE]'

const usageError = message => Object.assign(new Error(`${message}\n${usage}`), { exitCode: 2 })

export function readRefreshReport(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const report = JSON.parse(text)
  const sourceList = value => Array.isArray(value) && value.every(item => typeof item === 'string' && item)
  if (!report || typeof report !== 'object' || !['ok', 'partial', 'failed'].includes(report.status) ||
    typeof report.changed !== 'boolean' || !sourceList(report.refreshed) || !Array.isArray(report.held_back) ||
    !report.held_back.every(item => item && typeof item.source === 'string' && item.source && typeof item.error === 'string')) {
    throw new Error(`refresh report ${file} is malformed`)
  }
  return report
}

export function invocationOutcome(name, code, report, stage) {
  const fatal = reason => ({ name, state: 'fatal', changed: false, refreshed: [], heldBack: [], reason })
  if (code === undefined || code === null || code === '') return fatal(`${name} refresh recorded no exit code`)
  const exit = Number(code)
  if (!Number.isInteger(exit)) return fatal(`${name} refresh recorded exit code ${code}`)
  if (!report) return fatal(`${name} refresh failed with exit code ${exit} and wrote no report`)
  const base = { name, refreshed: report.refreshed, heldBack: report.held_back }
  if ((exit === 0 || exit === 3) && report.status === 'ok' && !report.held_back.length) {
    return { ...base, state: 'ok', changed: stage === 'check' ? exit === 3 : report.changed }
  }
  if (exit === PARTIAL_EXIT_CODE && report.status === 'partial' && report.held_back.length && report.refreshed.length) {
    return { ...base, state: 'partial', changed: report.changed }
  }
  if (![0, 3, PARTIAL_EXIT_CODE].includes(exit) && report.status === 'failed' && report.held_back.length && !report.refreshed.length) {
    return { ...base, state: 'held', changed: false }
  }
  return fatal(`${name} refresh failed with exit code ${exit}`)
}

export function refreshOutcome(invocations) {
  const fatal = invocations.filter(item => item.state === 'fatal')
  const heldBack = invocations.flatMap(item => item.heldBack)
  const changedBy = Object.fromEntries(invocations.map(item => [item.name, item.changed]))
  if (fatal.length) return { status: 'failed', changed: false, changedBy, partial: false, heldBack, reasons: fatal.map(item => item.reason) }
  if (invocations.every(item => item.state === 'held')) {
    return { status: 'failed', changed: false, changedBy, partial: false, heldBack, reasons: ['every source failed'] }
  }
  const partial = heldBack.length > 0
  return { status: partial ? 'partial' : 'healthy', changed: invocations.some(item => item.changed), changedBy, partial, heldBack, reasons: [] }
}

export function heldBackDrift(checkHeldBack, writeHeldBack) {
  const atCheck = new Set(checkHeldBack.map(item => item.source))
  const atWrite = new Set(writeHeldBack.map(item => item.source))
  return {
    recovered: [...atCheck].filter(source => !atWrite.has(source)),
    newlyHeld: [...atWrite].filter(source => !atCheck.has(source)),
  }
}

export function fenceFor(text) {
  return '~'.repeat(Math.max(4, ...[...text.matchAll(/~+/g)].map(match => match[0].length + 1)))
}

export function driftMarkdown({ recovered, newlyHeld }) {
  if (!recovered.length && !newlyHeld.length) return ''
  const list = sources => sources.map(source => `\`${source}\``).join(', ')
  const lines = [
    '## Sources that changed state between the check and the regeneration',
    '',
    'The check and the regeneration read the live sources separately, and these sources gave a different result each time. The diff in the refresh PR comes from the regeneration, so it shows everything the PR changes, but a source that changes state is worth a second look before merging.',
    '',
  ]
  if (recovered.length) lines.push(`- Failed at the check but were read at the regeneration, so this PR refreshes them: ${list(recovered)}.`)
  if (newlyHeld.length) lines.push(`- Read at the check but failed at the regeneration, so this PR holds them back: ${list(newlyHeld)}.`)
  return `${lines.join('\n')}\n`
}

export function readHeldBackList(file) {
  let list
  try {
    list = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read held-back list ${file}: ${error.message}`)
  }
  if (!Array.isArray(list) || !list.every(item => item && typeof item.source === 'string' && item.source)) {
    throw new Error(`held-back list ${file} is malformed`)
  }
  return list
}

export function heldBackMarkdown(heldBack) {
  if (!heldBack.length) return ''
  const lines = [
    '## Held back sources',
    '',
    'These sources could not be read, so every entry they supply keeps its committed value. The other sources were refreshed.',
    '',
  ]
  for (const { source, error } of heldBack) {
    const fence = fenceFor(error)
    lines.push(`- \`${source}\``, '', `${fence}text`, error, fence, '')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

function main(argv) {
  const { values } = parseCliArgs({
    args: argv,
    options: {
      stage: { type: 'string' },
      'provider-code': { type: 'string' },
      'provider-report': { type: 'string' },
      'distributor-code': { type: 'string' },
      'distributor-report': { type: 'string' },
      'check-held-back': { type: 'string' },
      'held-back-json': { type: 'string' },
      'held-back-markdown': { type: 'string' },
      'github-output': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    help: usage,
  })
  if (values.help) {
    console.log(usage)
    return 0
  }
  if (!['check', 'write'].includes(values.stage)) throw usageError('--stage must be check or write')
  if (values['check-held-back'] && values.stage !== 'write') throw usageError('--check-held-back applies only to --stage write')
  const checkHeldBack = values['check-held-back'] ? readHeldBackList(values['check-held-back']) : null
  for (const name of ['provider-report', 'distributor-report']) {
    if (!values[name]) throw usageError(`--${name} is required`)
  }
  const outcome = refreshOutcome([
    invocationOutcome('provider', values['provider-code'], readRefreshReport(values['provider-report']), values.stage),
    invocationOutcome('distributor', values['distributor-code'], readRefreshReport(values['distributor-report']), values.stage),
  ])
  const drift = checkHeldBack && outcome.status !== 'failed' ? heldBackDrift(checkHeldBack, outcome.heldBack) : { recovered: [], newlyHeld: [] }
  const drifted = drift.recovered.length > 0 || drift.newlyHeld.length > 0
  if (values['held-back-json']) fs.writeFileSync(values['held-back-json'], `${JSON.stringify(outcome.heldBack, null, 2)}\n`)
  if (values['held-back-markdown']) {
    fs.writeFileSync(values['held-back-markdown'], [heldBackMarkdown(outcome.heldBack), driftMarkdown(drift)].filter(Boolean).join('\n'))
  }
  if (values['github-output']) {
    fs.appendFileSync(values['github-output'], [
      `status=${outcome.status}`,
      `changed=${outcome.changed}`,
      `provider_changed=${outcome.changedBy.provider}`,
      `distributor_changed=${outcome.changedBy.distributor}`,
      `partial=${outcome.partial}`,
      `held_back=${outcome.heldBack.map(item => item.source).join(',')}`,
      `drift=${drifted}`,
      `recovered=${drift.recovered.join(',')}`,
      `newly_held=${drift.newlyHeld.join(',')}`,
      '',
    ].join('\n'))
  }
  if (outcome.status === 'failed') {
    for (const reason of outcome.reasons) console.error(`${reason} - no feed written`)
    return 1
  }
  if (outcome.partial) console.error(`held back ${outcome.heldBack.map(item => item.source).join(', ')}; the other sources were refreshed`)
  if (drift.recovered.length) console.error(`failed at the check but read at the regeneration: ${drift.recovered.join(', ')}`)
  if (drift.newlyHeld.length) console.error(`read at the check but failed at the regeneration: ${drift.newlyHeld.join(', ')}`)
  return 0
}

if (path.resolve(process.argv[1] ?? '') === path.resolve(import.meta.filename)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`feed refresh outcome failed: ${error.message}`)
    process.exitCode = error.exitCode ?? 1
  }
}
