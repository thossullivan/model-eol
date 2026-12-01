// A page source read from its Markdown copy, with its HTML page as the fallback and the cross-check.
import { strictCrossChecks } from './cross-checks.mjs'

const COMPARED_FIELDS = [
  'section', 'publisher', 'id', 'vertexId', 'azureId', 'modelId', 'version', 'aliases',
  'announced', 'shutdown', 'date_precision', 'status', 'lifecycle', 'replacement', 'replacement_options',
]
const MAX_LISTED_DIFFERENCES = 5
const MAX_DETAIL_LINES = 20

const sortedIfList = value => Array.isArray(value) ? [...value].sort() : value

/** The fields both representations must agree on, one canonical JSON string per record; prose such as notes is left out. */
export function comparableRecords(records) {
  return records.map(record => JSON.stringify(Object.fromEntries(COMPARED_FIELDS
    .filter(field => record[field] !== undefined)
    .map(field => [field, sortedIfList(record[field])]))))
}

const recordLabel = record => {
  const parsed = JSON.parse(record)
  return [parsed.section, parsed.id ?? parsed.vertexId ?? parsed.azureId, parsed.version && `version ${parsed.version}`].filter(Boolean).join(' ')
}

/** Lines naming each record one representation has and the other lacks; empty when they agree. */
export function representationDifferences(markdownRecords, htmlRecords) {
  const count = list => list.reduce((counts, record) => counts.set(record, (counts.get(record) ?? 0) + 1), new Map())
  const markdown = count(comparableRecords(markdownRecords))
  const html = count(comparableRecords(htmlRecords))
  const differences = []
  for (const [record, times] of markdown) {
    if ((html.get(record) ?? 0) < times) differences.push(`Markdown only: ${record}`)
  }
  for (const [record, times] of html) {
    if ((markdown.get(record) ?? 0) < times) differences.push(`HTML only: ${record}`)
  }
  return differences
}

const differenceSummary = differences => {
  const labels = [...new Set(differences.map(line => recordLabel(line.slice(line.indexOf(':') + 2))))]
  const listed = labels.slice(0, MAX_LISTED_DIFFERENCES).join(', ')
  return `${labels.length} ${labels.length === 1 ? 'record differs' : 'records differ'} (${listed}${labels.length > MAX_LISTED_DIFFERENCES ? ', ...' : ''})`
}

/** One line for a representation conflict, as the semantic diff and the refresh notices print it. */
export function representationConflictSummary(conflict) {
  if (conflict.reason === 'fallback') {
    return `${conflict.via} Markdown copy failed (${conflict.markdownError}); the HTML page ${conflict.htmlUrl} was used instead`
  }
  if (conflict.reason === 'html-failed') {
    return `${conflict.via} HTML page failed (${conflict.htmlError}); the Markdown copy was used, and no fallback is available until the HTML page parses`
  }
  return `${conflict.via} Markdown copy and HTML page disagree: ${differenceSummary(conflict.differences)}; Markdown copy kept`
}

const errorText = error => String(error?.message ?? error).replace(/\s+/g, ' ').trim()

async function attempt(representation) {
  try {
    const body = await representation.load()
    return { result: representation.parse(body) }
  } catch (error) {
    return { error }
  }
}

/** Read one source from markdown and html ({ url, load, parse }, html optional); strict mode throws where warn mode reports a conflict. */
export async function readPageSource({ via, markdown, html, env = process.env, notice = console.error }) {
  const strict = strictCrossChecks(env)
  if (!html) {
    const primary = await attempt(markdown)
    if (primary.error) throw primary.error
    return { result: primary.result, representation: 'markdown', conflicts: [] }
  }
  const [primary, secondary] = await Promise.all([attempt(markdown), attempt(html)])
  if (primary.error && secondary.error) {
    const error = new Error(`${via} failed in both representations: Markdown copy ${markdown.url}: ${errorText(primary.error)}; HTML page ${html.url}: ${errorText(secondary.error)}`)
    error.exitCode = primary.error.exitCode ?? secondary.error.exitCode
    throw error
  }
  let conflict
  if (primary.error) {
    conflict = { via, source: 'representation', reason: 'fallback', markdownUrl: markdown.url, htmlUrl: html.url, markdownError: errorText(primary.error) }
  } else if (secondary.error) {
    conflict = { via, source: 'representation', reason: 'html-failed', markdownUrl: markdown.url, htmlUrl: html.url, htmlError: errorText(secondary.error) }
  } else {
    const differences = representationDifferences(primary.result.records, secondary.result.records)
    if (differences.length) conflict = { via, source: 'representation', reason: 'disagreement', markdownUrl: markdown.url, htmlUrl: html.url, differences }
  }
  const chosen = primary.error ? secondary : primary
  const representation = primary.error ? 'html' : 'markdown'
  if (!conflict) return { result: chosen.result, representation, conflicts: [] }
  const summary = representationConflictSummary(conflict)
  if (strict) {
    const shown = conflict.reason === 'disagreement' ? conflict.differences.slice(0, MAX_DETAIL_LINES) : []
    const more = conflict.reason === 'disagreement' && conflict.differences.length > shown.length ? [`... and ${conflict.differences.length - shown.length} more`] : []
    const detail = [...shown, ...more].map(line => `\n  ${line}`).join('')
    throw new Error(`${summary}; MODEL_EOL_CROSS_CHECKS=strict refuses it${detail}`)
  }
  notice(`warning: ${summary}`)
  return { result: chosen.result, representation, conflicts: [conflict] }
}
