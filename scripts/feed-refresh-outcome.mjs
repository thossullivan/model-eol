#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'

import { parseCliArgs } from '../lib/cli.mjs'

const PARTIAL_EXIT_CODE = 4

const usage = 'Usage: node scripts/feed-refresh-outcome.mjs --stage check|write --provider-code N --provider-report FILE --distributor-code N --distributor-report FILE [--held-back-json FILE] [--held-back-markdown FILE] [--github-output FILE]'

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
  if (fatal.length) return { status: 'failed', changed: false, partial: false, heldBack, reasons: fatal.map(item => item.reason) }
  if (invocations.every(item => item.state === 'held')) {
    return { status: 'failed', changed: false, partial: false, heldBack, reasons: ['every source failed'] }
  }
  const partial = heldBack.length > 0
  return { status: partial ? 'partial' : 'healthy', changed: invocations.some(item => item.changed), partial, heldBack, reasons: [] }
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
    const fence = '~'.repeat(Math.max(4, ...[...error.matchAll(/~+/g)].map(match => match[0].length + 1)))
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
  for (const name of ['provider-report', 'distributor-report']) {
    if (!values[name]) throw usageError(`--${name} is required`)
  }
  const outcome = refreshOutcome([
    invocationOutcome('provider', values['provider-code'], readRefreshReport(values['provider-report']), values.stage),
    invocationOutcome('distributor', values['distributor-code'], readRefreshReport(values['distributor-report']), values.stage),
  ])
  if (values['held-back-json']) fs.writeFileSync(values['held-back-json'], `${JSON.stringify(outcome.heldBack, null, 2)}\n`)
  if (values['held-back-markdown']) fs.writeFileSync(values['held-back-markdown'], heldBackMarkdown(outcome.heldBack))
  if (values['github-output']) {
    fs.appendFileSync(values['github-output'], [
      `status=${outcome.status}`,
      `changed=${outcome.changed}`,
      `partial=${outcome.partial}`,
      `held_back=${outcome.heldBack.map(item => item.source).join(',')}`,
      '',
    ].join('\n'))
  }
  if (outcome.status === 'failed') {
    for (const reason of outcome.reasons) console.error(`${reason} - no feed written`)
    return 1
  }
  if (outcome.partial) console.error(`held back ${outcome.heldBack.map(item => item.source).join(', ')}; the other sources were refreshed`)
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
