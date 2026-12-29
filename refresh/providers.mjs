import fs from 'node:fs'
import path from 'node:path'
import { strictCrossChecks } from './cross-checks.mjs'
import { fetchBoundedBody } from './fetch.mjs'
import { readPageSource } from './representations.mjs'
import {
  MARKDOWN_ATX_HEADING,
  MARKDOWN_ESCAPABLE,
  MARKDOWN_THEMATIC_BREAK,
  escapeHtml,
  headingHtml,
  htmlHeadingLineIndex,
  htmlTableLineIndex,
  isHtmlBody,
  isListItemHeading,
  isSetextUnderline,
  markdownCellHtml,
  markdownHeading,
  markdownInlineText,
  markdownPage,
  markdownPipeTableToHtml,
  markdownPipeTables,
  stripFencedCodeBlocks,
} from './markdown.mjs'

export { markdownInlineText as googleInlineText, stripFencedCodeBlocks }

export const PROVIDERS = {
  openai: {
    publisher: 'openai',
    feedFile: 'openai.json',
    modelsUrl: 'https://api.openai.com/v1/models',
    deprecationsUrl: 'https://developers.openai.com/api/docs/deprecations',
    deprecationsPageUrl: 'https://developers.openai.com/api/docs/deprecations',
    deprecationsFetchUrl: 'https://developers.openai.com/api/docs/deprecations.md',
    keyEnv: 'OPENAI_API_KEY',
    headers: {},
  },
  anthropic: {
    publisher: 'anthropic',
    feedFile: 'anthropic.json',
    modelsUrl: 'https://api.anthropic.com/v1/models',
    deprecationsUrl: 'https://platform.claude.com/docs/en/about-claude/model-deprecations',
    deprecationsPageUrl: 'https://platform.claude.com/docs/en/about-claude/model-deprecations',
    deprecationsFetchUrl: 'https://platform.claude.com/docs/en/about-claude/model-deprecations.md',
    aliasesUrl: 'https://platform.claude.com/docs/llms.txt',
    keyEnv: 'ANTHROPIC_API_KEY',
    headers: {
      'anthropic-version': '2023-06-01',
    },
  },
  google: {
    publisher: 'google',
    feedFile: 'google.json',
    modelsUrl: 'https://generativelanguage.googleapis.com/v1beta/models',
    deprecationsUrl: 'https://aistudio.google.com/docs/deprecations',
    deprecationsFetchUrl: 'https://aistudio.google.com/docs/deprecations.md',
    keyEnv: 'GEMINI_API_KEY',
    keyEnvs: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    keyHeader: 'x-goog-api-key',
    headers: {},
  },
  mistral: {
    publisher: 'mistral',
    feedFile: 'mistral.json',
    modelsUrl: 'https://api.mistral.ai/v1/models',
    deprecationsUrl: 'https://docs.mistral.ai/models',
    deprecationsPageUrl: 'https://docs.mistral.ai/models',
    deprecationsFetchUrl: 'https://docs.mistral.ai/models.md',
    keyEnv: 'MISTRAL_API_KEY',
    headers: {},
  },
  cohere: {
    publisher: 'cohere',
    feedFile: 'cohere.json',
    modelsUrl: 'https://api.cohere.com/v1/models?page_size=1000',
    deprecationsUrl: 'https://docs.cohere.com/docs/deprecations',
    deprecationsPageUrl: 'https://docs.cohere.com/docs/deprecations',
    deprecationsFetchUrl: 'https://docs.cohere.com/docs/deprecations.md',
    keyEnv: 'COHERE_API_KEY',
    headers: {},
  },
}

const DATE_PATTERN = /\b((?:19|20)\d{2})[-‐‑‒–\u2014−](\d{1,2})[-‐‑‒–\u2014−](\d{1,2})\b/
const HUMAN_DATE_PATTERN = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,)?\s+((?:19|20)\d{2})\b/i
const MONTHS = new Map([
  ['jan', 1], ['feb', 2], ['mar', 3], ['apr', 4], ['may', 5], ['jun', 6],
  ['jul', 7], ['aug', 8], ['sep', 9], ['sept', 9], ['oct', 10], ['nov', 11], ['dec', 12],
])
export const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const MAX_ANTHROPIC_MODEL_PAGES = 100
const ANTHROPIC_MODEL_PAGE_PATTERN = /^https:\/\/platform\.claude\.com\/docs\/en\/models\/[a-z0-9-]+\/overview\.md$/
const REPLACEMENT_TOKEN_PATTERN = /[A-Za-z0-9][A-Za-z0-9._-]*(?:\*)?/g

function pad(number) {
  return String(number).padStart(2, '0')
}

export function assertIsoDate(value, label = 'date') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`${label} must be YYYY-MM-DD`)
  }
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  if (year >= 0 && year <= 99) date.setUTCFullYear(year)
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) {
    throw new Error(`${label} must be a real calendar date`)
  }
  return value
}

function validDate(year, month, day) {
  const candidate = `${year}-${pad(month)}-${pad(day)}`
  try {
    return assertIsoDate(candidate)
  } catch {
    return undefined
  }
}

// Loop so a nested marker such as <!<!---->-- cannot survive a single pass.
export function stripComments(html) {
  let text = String(html)
  const pattern = /<!--[\s\S]*?--!?>/g
  while (pattern.test(text)) text = text.replace(pattern, '')
  return text
}

function decodeEntities(text) {
  const named = new Map([
    ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"],
    ['nbsp', ' '], ['ndash', '-'], ['mdash', '-'], ['minus', '-'],
  ])
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal) => String.fromCodePoint(Number(decimal)))
    .replace(/&([a-z]+);/gi, (match, name) => named.get(name.toLowerCase()) ?? match)
}

export function plainText(fragment) {
  return decodeEntities(stripComments(fragment)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ' '))
    .replace(/[\u00a0\u2007\u202f]/g, ' ')
    .replace(/[‐‑‒–\u2014−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
}

const blankOut = match => ' '.repeat(match.length)

function outermostTableSpans(html) {
  const spans = []
  let depth = 0
  let start = 0
  for (const tag of html.matchAll(/<(\/?)table\b[^>]*>/gi)) {
    if (!tag[1]) {
      if (!depth++) start = tag.index
    } else if (depth && !--depth) spans.push([start, tag.index + tag[0].length])
  }
  if (depth) spans.push([start, html.length])
  return spans
}

const isArchiveHeading = heading => /\bid\s*=\s*["']retired-models["']/i.test(heading.attrs) ||
  /^(?:retired models|the following table lists the retired models\b.*)$/i.test(heading.text)

// Maps a table offset to { text, archived }: the prose of its section and each enclosing section, without table text
export function sectionProse(html, qualifier) {
  const visible = String(html)
    .replace(/<!--[\s\S]*?--!?>/g, blankOut)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, blankOut)
  const spans = outermostTableSpans(visible)
  let outside = ''
  let cursor = 0
  for (const [start, end] of spans) {
    outside += visible.slice(cursor, start) + ' '.repeat(end - start)
    cursor = end
  }
  outside += visible.slice(cursor)
  // Headings are matched with tables blanked, so an unclosed heading in a table can't swallow the next one.
  const headings = [...outside.matchAll(/<h([1-6])\b([^>]*)>([\s\S]*?)<\/h\1>/gi)]
    .map(match => ({ start: match.index, end: match.index + match[0].length, level: Number(match[1]), attrs: match[2], text: plainText(match[3]) }))
  const own = headings.map((heading, index) => plainText(outside.slice(heading.end, headings[index + 1]?.start ?? outside.length)))
  const root = plainText(outside.slice(0, headings[0]?.start ?? outside.length))
  const open = []
  const parents = headings.map((heading, index) => {
    while (open.length && headings[open.at(-1)].level >= heading.level) open.pop()
    const parent = open.at(-1) ?? -1
    open.push(index)
    return parent
  })
  return tableStart => {
    const nearest = headings.findLastIndex(heading => heading.end <= tableStart)
    if (nearest < 0) return { text: root, archived: false }
    const chain = []
    let archived = false
    for (let index = nearest; index >= 0; index = parents[index]) {
      chain.push(index)
      // Dates under the retired-models archive are history; qualifiers above it describe available models.
      if (isArchiveHeading(headings[index])) {
        archived = true
        break
      }
    }
    for (const [position, index] of chain.slice(0, -1).entries()) {
      if (!/retir/i.test(headings[index].text)) continue
      const inherited = chain.slice(position + 1).find(ancestor => qualifier?.test(own[ancestor]))
      if (inherited !== undefined) {
        throw new Error(`section "${headings[index].text}" mentions retirement beneath the date qualifier of "${headings[inherited].text}"`)
      }
    }
    return { text: chain.map(index => own[index]).join(' '), archived }
  }
}

export function dateCandidates(text) {
  const normalised = plainText(text)
  const candidates = []
  for (const match of normalised.matchAll(new RegExp(DATE_PATTERN.source, 'g'))) {
    const date = validDate(match[1], match[2], match[3])
    if (!date) throw new Error(`invalid date "${match[0]}"`)
    candidates.push({ date, index: match.index })
  }
  for (const match of normalised.matchAll(new RegExp(HUMAN_DATE_PATTERN.source, 'gi'))) {
    const month = MONTHS.get(match[1].toLowerCase().slice(0, 4)) ?? MONTHS.get(match[1].toLowerCase().slice(0, 3))
    const date = validDate(match[3], month, match[2])
    if (!date) throw new Error(`invalid date "${match[0]}"`)
    candidates.push({ date, index: match.index })
  }
  return candidates.sort((left, right) => left.index - right.index)
}

export function dateFromText(text) {
  return dateCandidates(text)[0]?.date
}

function codeText(fragment) {
  return [...String(fragment).matchAll(/<code\b[^>]*>([\s\S]*?)<\/code>/gi)]
    .map(match => plainText(match[1]))
    .filter(Boolean)
}

function modelId(fragment) {
  const fromCode = codeText(fragment)[0]
  if (fromCode) return fromCode.replace(/^`|`$/g, '').trim()
  const text = plainText(fragment).replace(/^`|`$/g, '').trim()
  if (!text) return undefined
  const fromBackticks = text.match(/`([^`]+)`/)
  if (fromBackticks) return fromBackticks[1].trim()
  return text.replace(/\s+\(including\b[\s\S]*$/i, '').trim()
}

function anthropicAnnouncementAliases(fragment, id) {
  const tokens = codeText(fragment)
    .map(token => token.replace(/^`|`$/g, '').trim())
    .filter(token => MODEL_ID_PATTERN.test(token))
  if (tokens.length < 2) return []
  return [...new Set(tokens)].filter(token => token !== id)
}

const likelyReplacementToken = token => /[-_]/.test(token) || /\d/.test(token)

const addUnique = (values, value) => {
  if (value && !values.includes(value)) values.push(value)
}

function replacementCodeTokens(codes) {
  const valid = []
  for (const code of codes) {
    const exact = code.trim()
    if (MODEL_ID_PATTERN.test(exact)) {
      addUnique(valid, exact)
      continue
    }
    const parts = exact
      .split(/\s*(?:,|;|\||\bor\b|\band\b)\s*/i)
      .map(part => part.replace(/^[()[\]{}]+|[()[\]{}]+$/g, '').trim())
      .filter(Boolean)
    if (parts.length > 1) {
      for (const part of parts) {
        if (MODEL_ID_PATTERN.test(part)) addUnique(valid, part)
      }
    }
  }
  return valid
}

function replacementTextTokens(text) {
  if (MODEL_ID_PATTERN.test(text)) return [text]
  const parts = text
    .split(/\s*(?:,|;|\||\bor\b|\band\b)\s*/i)
    .map(part => part.replace(/^[()[\]{}]+|[()[\]{}]+$/g, '').trim())
    .filter(Boolean)
  if (parts.length > 1 && parts.every(part => MODEL_ID_PATTERN.test(part))) return [...new Set(parts)]
  const valid = []
  for (const match of text.matchAll(REPLACEMENT_TOKEN_PATTERN)) {
    const token = match[0]
    if (likelyReplacementToken(token) && MODEL_ID_PATTERN.test(token)) addUnique(valid, token)
  }
  return valid
}

function unwrapOuterBrackets(text) {
  const closing = { '(': ')', '[': ']', '{': '}' }[text[0]]
  if (!closing || text.at(-1) !== closing) return text
  let depth = 0
  for (let index = 0; index < text.length; index++) {
    if (text[index] === text[0]) depth++
    if (text[index] === closing) depth--
    if (depth === 0 && index < text.length - 1) return text
  }
  return depth === 0 ? text.slice(1, -1) : text
}

function replacementNote(text, tokens) {
  const alternatives = [...tokens]
    .sort((a, b) => b.length - a.length)
    .map(token => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
  const token = `(?<![A-Za-z0-9._-])(?:${alternatives})(?![A-Za-z0-9._-])`
  const unit = `(?:${token}|[,;|/]|\\b(?:[Oo][Rr]|[Aa][Nn][Dd])\\b|\\s)`
  const containsToken = new RegExp(token)
  let residual = text
  if (tokens.length) {
    const leading = residual.match(new RegExp(`^(?:${unit})+`))?.[0]
    if (leading && containsToken.test(leading)) residual = residual.slice(leading.length)
    const trailing = residual.match(new RegExp(`(?:${unit})+[.,;:]?\\s*$`))?.[0]
    if (trailing && containsToken.test(trailing)) residual = residual.slice(0, -trailing.length)
  }
  residual = unwrapOuterBrackets(residual.trim())
  if (tokens.length && new RegExp(`^(?:${unit}|[()[\\]{}])+[.,;:]?$`).test(residual) && containsToken.test(residual)) return undefined
  residual = residual.replace(/\s+/g, ' ').replace(/ ([,;:.)\]}])(?![A-Za-z0-9])/g, '$1').replace(/([([{]) /g, '$1').trim()
  return /[\p{L}\p{N}]/u.test(residual) ? residual : undefined
}

export function extractReplacementFields(fragment) {
  const text = plainText(fragment)
  if (!text || /^[-]+$/.test(text) || /^(?:n\/?a|none)$/i.test(text)) return {}
  const codes = codeText(fragment)
  const tokens = codes.length ? replacementCodeTokens(codes) : replacementTextTokens(text)
  const canPromote = codes.length > 0 || MODEL_ID_PATTERN.test(text)
  const fields = {}
  if (tokens.length === 1) {
    if (canPromote) fields.replacement = tokens[0]
    else fields.replacement_options = tokens
  }
  if (tokens.length > 1) fields.replacement_options = tokens
  const note = replacementNote(text, tokens)
  if (note) fields.replacement_note = note
  return fields
}

const replacementPayload = record => ({
  replacement: record.replacement,
  replacement_options: record.replacement_options,
  replacement_note: record.replacement_note,
})

const hasReplacementPayload = record => Object.keys(replacementPayload(record)).some(key => record[key] !== undefined)

const sameReplacementPayload = (left, right) =>
  JSON.stringify(replacementPayload(left)) === JSON.stringify(replacementPayload(right))

const copyReplacementPayload = (target, source) => {
  for (const key of ['replacement', 'replacement_options', 'replacement_note']) {
    if (source[key] !== undefined) target[key] = source[key]
  }
}

// Same model, same dates, different guidance (base vs fine-tuned tables): keep the union, not the first row.
const mergeReplacementPayloads = (target, source) => {
  const tokens = []
  for (const record of [target, source]) {
    if (record.replacement) tokens.push(record.replacement)
    for (const option of record.replacement_options ?? []) tokens.push(option)
  }
  const union = [...new Set(tokens)]
  const notes = [...new Set([target.replacement_note, source.replacement_note].filter(Boolean))]
  for (const key of ['replacement', 'replacement_options', 'replacement_note']) delete target[key]
  if (union.length === 1) target.replacement = union[0]
  else if (union.length) target.replacement_options = union
  if (notes.length) target.replacement_note = notes.join('; ')
}

const endpointLikeLabel = label =>
  /\b(?:endpoint|product|service|operation|capability)\b/i.test(label) ||
  (/\bapi\b/i.test(label) && !/\bmodel\b/i.test(label))

const endpointLikeLabels = labels => labels.some(endpointLikeLabel)

function tableRows(table) {
  return [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(row => {
    const cells = [...row[1].matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi)]
    return {
      html: row[1],
      cells: cells.map(cell => ({
        kind: cell[1].toLowerCase(),
        html: cell[2],
        text: plainText(cell[2]),
      })),
    }
  })
}

const normaliseHeaderLabel = cell => plainText(cell?.text)
  .toLowerCase()
  .replace(/\[\s*\d+\s*\]|\(\s*\d+\s*\)/gu, ' ')
  .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹*†‡]+/gu, ' ')
  .replace(/[\p{P}\p{S}]+$/gu, ' ')
  .replace(/\s+/g, ' ')
  .trim()

const hasAnthropicStatusSignature = label => label.includes('tentative retirement')

const isAnthropicStatusHeader = labels => labels.some(label => hasAnthropicStatusSignature(label) || label.includes('current state'))

function anthropicStatusHeaderRow(rows) {
  const tableHasHeaders = rows.some(row => row.cells.some(cell => cell.kind === 'th'))
  const firstDataRow = tableHasHeaders
    ? rows.findIndex(row => !row.cells.length || row.cells.some(cell => cell.kind !== 'th'))
    : Math.min(1, rows.length)
  const dataRow = firstDataRow < 0 ? rows.length : firstDataRow
  const headerRows = rows.slice(0, dataRow)
  const signatures = headerRows
    .map((row, index) => ({ row: index, labels: row.cells.map(normaliseHeaderLabel) }))
    .filter(header => isAnthropicStatusHeader(header.labels))
  if (signatures.length > 1) {
    throw new Error('anthropic model status table has ambiguous signature rows')
  }
  if (!signatures.length) return undefined
  return { ...signatures[0], dataRow }
}

function headerIndexes(rows, provider) {
  if (provider === 'anthropic' && anthropicStatusHeaderRow(rows)) {
    return { rejectedReason: 'anthropic-model-status-table' }
  }
  for (const [index, row] of rows.entries()) {
    const labels = row.cells.map(cell => cell.text.toLowerCase())
    const date = labels.findIndex(label => /(shutdown|retirement|sunset|removal).*date|date.*(shutdown|retirement|sunset|removal)/i.test(label))
    const model = labels.findIndex(label => /\bmodel\b|\bsystem\b/i.test(label))
    const endpointLike = endpointLikeLabels(labels)
    const recommended = labels.findIndex(label => /recommended\s+replacement|replacement|successor/i.test(label))
    if (date >= 0 && endpointLike) {
      return { rejectedReason: 'endpoint-or-product-deprecation-table' }
    }
    if (date >= 0 && model >= 0 && recommended >= 0) {
      return { row: index, date, model, recommended }
    }
  }
  return undefined
}

function announcementDate(html, tableStart, provider) {
  const before = html.slice(0, tableStart)
  const headings = [...before.matchAll(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi)]
  const heading = headings.at(-1)
  const headingDates = heading ? dateCandidates(heading[1]) : []
  if (headingDates.length > 1) {
    throw new Error(`${provider} deprecations table has ambiguous-announcement-date context`)
  }
  if (headingDates.length === 1) return headingDates[0].date
  const segmentStart = heading ? heading.index + heading[0].length : Math.max(0, before.length - 6000)
  const contextDates = dateCandidates(before.slice(segmentStart))
  if (contextDates.length > 1) {
    throw new Error(`${provider} deprecations table has ambiguous-announcement-date context`)
  }
  return contextDates[0]?.date
}

/** Parse an HTML deprecations page into lifecycle records. */
const ANTHROPIC_NO_RETIREMENT_PATTERN = /^(?:n\/a|to be announced)$/i

export function parseDeprecationsHtml(html, sourceUrl, provider = 'provider') {
  if (typeof html !== 'string' || !html.trim()) throw new Error(`${provider} deprecations page is empty`)
  try {
    new URL(sourceUrl)
  } catch {
    throw new Error(`${provider} deprecations source is not a URL: ${sourceUrl}`)
  }

  const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
  const records = []
  const skippedReasons = new Set()
  let recognisedTables = 0
  for (const table of tables) {
    const rows = tableRows(table[1])
    const headers = headerIndexes(rows, provider)
    if (!headers) continue
    if (headers.rejectedReason) {
      skippedReasons.add(headers.rejectedReason)
      continue
    }
    recognisedTables++
    const tableAnnounced = announcementDate(html, table.index, provider)
    if (!tableAnnounced) {
      throw new Error(`${provider} deprecations table has no announcement date`)
    }
    for (const row of rows.slice(headers.row + 1)) {
      const modelCell = row.cells[headers.model]
      if (!modelCell || !modelCell.text) continue
      const id = modelId(modelCell.html)
      if (!id) throw new Error(`${provider} deprecations table contains a row without a model id`)
      if (!MODEL_ID_PATTERN.test(id)) {
        const reason = /[\s/]/.test(id) ? 'endpoint-or-product-row' : 'invalid-model-id'
        throw new Error(`${provider} deprecations table refused row: ${reason}: ${id}`)
      }
      const shutdownCell = row.cells[headers.date]
      const shutdownText = plainText(shutdownCell?.text)
      const noShutdown = provider === 'anthropic' && ANTHROPIC_NO_RETIREMENT_PATTERN.test(shutdownText)
      const shutdown = noShutdown ? undefined : dateFromText(shutdownText)
      if (!shutdown && !noShutdown) throw new Error(`${provider} deprecations entry ${id} has no valid shutdown date`)
      const replacementCell = headers.recommended >= 0 ? row.cells[headers.recommended] : undefined
      const item = { id, announced: tableAnnounced, source: sourceUrl }
      if (shutdown) item.shutdown = shutdown
      if (provider === 'anthropic') {
        const aliases = anthropicAnnouncementAliases(modelCell.html, id)
        if (aliases.length) item.aliases = aliases
      }
      if (replacementCell) Object.assign(item, extractReplacementFields(replacementCell.html))
      if (item.shutdown && item.shutdown < item.announced) {
        throw new Error(`${provider} deprecations entry ${id} has shutdown before announcement`)
      }
      records.push(item)
    }
  }

  if (!recognisedTables) {
    const reason = skippedReasons.size ? `: ${[...skippedReasons].join(', ')}` : ''
    throw new Error(`${provider} deprecations page has no recognised model tables${reason}`)
  }
  if (!records.length) throw new Error(`${provider} deprecations page has no model entries`)

  const unique = new Map()
  for (const record of records) {
    const previous = unique.get(record.id)
    if (!previous) {
      unique.set(record.id, record)
      continue
    }
    const sameLifecycle = previous.announced === record.announced && previous.shutdown === record.shutdown
    if (!sameLifecycle || (hasReplacementPayload(previous) && hasReplacementPayload(record) && !sameReplacementPayload(previous, record))) {
      throw new Error(`${provider} deprecations page has conflicting rows for ${record.id}`)
    }
    if (!hasReplacementPayload(previous) && hasReplacementPayload(record)) copyReplacementPayload(previous, record)
    if (provider === 'anthropic') {
      const aliases = [...new Set([...(previous.aliases ?? []), ...(record.aliases ?? [])])]
        .filter(alias => alias !== previous.id)
      if (aliases.length) previous.aliases = aliases
      else delete previous.aliases
    }
  }
  return [...unique.values()]
}

const OPENAI_NOTICE_HEADER = /^(?:notice|announcement) date$/

function openAIHeaderIndexes(rows) {
  for (const [index, row] of rows.entries()) {
    const labels = row.cells.map(cell => cell.text.toLowerCase())
    const date = labels.findIndex(label => /(shutdown|retirement|sunset|removal).*date|date.*(shutdown|retirement|sunset|removal)/i.test(label))
    const model = labels.findIndex(label => /\b(model|system)\b/i.test(label) && !/replacement|substitute/i.test(label))
    const replacement = labels.findIndex(label => /recommended\s+replacement|replacement|substitute\s+model|successor/i.test(label))
    if (date >= 0 && endpointLikeLabels(labels)) return { rejectedReason: 'endpoint-or-product-deprecation-table' }
    if (date >= 0 && model >= 0 && replacement >= 0) {
      const notice = labels.findIndex(label => OPENAI_NOTICE_HEADER.test(label.trim()))
      const unrecognised = labels.find((label, column) => column !== notice && /notice|announc/i.test(label))
      if (unrecognised !== undefined) throw new Error(`openai deprecations table has an unrecognised notice header: ${unrecognised.trim()}`)
      const statuses = labels.flatMap((label, column) => /\bstatus\b/i.test(label) ? [column] : [])
      if (statuses.length > 1) throw new Error('openai deprecations table has more than one status column')
      const status = statuses[0] ?? -1
      if (status >= 0 && notice < 0) throw new Error('openai deprecations table has a status column but no notice date column')
      return { row: index, date, model, replacement, notice, status }
    }
  }
  return undefined
}

function stripOpenAIChrome(html) {
  return html.replace(/<(script|style|nav|header|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
}

function openAIHeadings(html) {
  return [...html.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)].map(match => ({
    index: match.index,
    level: Number(match[1]),
    date: dateFromText(match[2]),
  }))
}

function openAIAnnouncementDate(headings, tableStart) {
  const preceding = headings.filter(heading => heading.index < tableStart)
  let heading = preceding.at(-1)
  while (heading && !heading.date) {
    const position = preceding.indexOf(heading)
    heading = preceding.slice(0, position).reverse().find(candidate => candidate.level < heading.level)
  }
  return heading?.date
}

function openAINoticeDate(cell, id) {
  let dates
  try {
    dates = cell ? dateCandidates(cell.text) : []
  } catch (error) {
    throw new Error(`openai deprecations entry ${id} has no valid notice date: ${error.message}`)
  }
  if (dates.length !== 1) throw new Error(`openai deprecations entry ${id} has no valid notice date`)
  return dates[0].date
}

function openAIAssertRowShape(row, header) {
  const span = /<t[hd]\b[^>]*\b(?:col|row)span\b/i.test(row.html)
  if (span || row.cells.length !== header.cells.length) {
    const text = plainText(row.html).replace(/\s+/g, ' ').trim().slice(0, 200)
    throw new Error(`openai deprecations table row "${text}" has ${span ? 'a spanning cell' : `${row.cells.length} cells`}, but its header has ${header.cells.length} columns`)
  }
}

function openAIStatusAccepted(status, shutdown, today) {
  if (/^deprecated$/i.test(status)) return true
  return /^shut ?down$/i.test(status) && shutdown <= today
}

const OPENAI_MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

function openAIMonthDaySnapshot(token) {
  const match = token.match(/-(\d{2})(\d{2})(?:-preview)?$/)
  const month = Number(match?.[1])
  return Boolean(match) && month >= 1 && month <= 12 && Number(match[2]) >= 1 && Number(match[2]) <= OPENAI_MONTH_DAYS[month - 1]
}

function openAIModelIds(fragment) {
  const codes = codeText(fragment)
  const tokens = [...new Set((codes.length ? codes : [modelId(fragment)]).filter(Boolean).map(token => token.trim()))]
  if (!tokens.length) return undefined
  const dated = tokens.filter(token => /\b(?:19|20)\d{2}[-_]\d{2}[-_]\d{2}\b/.test(token))
  const candidates = tokens.filter(token => dated.includes(token) || openAIMonthDaySnapshot(token))
  const snapshots = candidates.filter(token => !candidates.some(snapshot => token === `${snapshot}-completions`))
  if (snapshots.length > 1) {
    const undated = tokens.filter(token => !snapshots.includes(token))
    const family = undated.length === 1 && snapshots.every(snapshot => /-(?:19|20)\d{2}-\d{2}-\d{2}$/.test(snapshot) && snapshot.slice(0, -11) === undated[0])
    if (family) return snapshots.map(id => ({ id, aliases: [undated[0]] }))
    const completionsOf = token => snapshots.find(snapshot => token === `${snapshot}-completions`)
    const ambiguous = undated.find(token => MODEL_ID_PATTERN.test(token) && !completionsOf(token))
    if (ambiguous) throw new Error(`openai deprecations row lists snapshots ${snapshots.join(', ')} with ambiguous alias ${ambiguous}`)
    // Non-model tokens stay attached so the caller refuses the row rather than keeping part of it.
    return snapshots.map((id, index) => ({ id, aliases: undated.filter(token => completionsOf(token) ? completionsOf(token) === id : !index) }))
  }
  const canonical = snapshots[0] ?? tokens[0]
  return [{
    id: canonical,
    aliases: tokens.filter(token => token !== canonical),
  }]
}

// Without code elements, IDs come only from a cell that is a plain list of IDs, never from prose.
function openAIReplacement(fragment) {
  const text = plainText(fragment).trim()
  if (codeText(fragment).length) return extractReplacementFields(fragment)
  if (!Object.keys(extractReplacementFields(fragment)).length) return {}
  const parts = [...new Set(text.split(/\s*(?:[,/]|\bor\b|\band\b)\s*/i).filter(Boolean))]
  if (parts.length && parts.every(part => /^[a-z0-9][a-z0-9._-]*$/.test(part) && /[\d-]/.test(part))) {
    return parts.length === 1 ? { replacement: parts[0] } : { replacement_options: parts }
  }
  const note = replacementNote(text, [])
  return note ? { replacement_note: note } : {}
}

const OPENAI_NON_MODEL_TOKEN = /^\/v\d+\/[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$|^[A-Z][A-Za-z-]*(?: [A-Z][A-Za-z-]*)* API$|^OpenAI-Beta: [a-z_]+=v\d+$/
const OPENAI_NON_MODEL_PRODUCTS = new Set([
  'Agent Builder',
  'Evals API and dashboard, Datasets, prompt optimizer, and graders for eval workflows',
  'Self-serve fine-tuning API and dashboard',
])
const isOpenAINonModelToken = token => OPENAI_NON_MODEL_TOKEN.test(token) || OPENAI_NON_MODEL_PRODUCTS.has(token)

/** Parse the OpenAI docs page, whose announcement date is a per-row notice date or a section heading. */
const OPENAI_EARLIEST_ESTIMATE = /\s+earliest estimate$/i

// The shutdown cell holds one date and nothing else, except the page's own "Earliest estimate" label.
function openAIShutdownDate(text, id) {
  const value = plainText(text)
  const dateText = value.replace(OPENAI_EARLIEST_ESTIMATE, '')
  let candidates = []
  try {
    candidates = dateCandidates(dateText)
  } catch {}
  const residual = dateText.replace(new RegExp(DATE_PATTERN.source, 'g'), '').replace(new RegExp(HUMAN_DATE_PATTERN.source, 'gi'), '').trim()
  if (candidates.length !== 1 || residual) throw new Error(`openai deprecations entry ${id} has an unrecognised shutdown date: ${value}`)
  return { shutdown: candidates[0].date, date_precision: dateText === value ? undefined : 'earliest' }
}

export function parseOpenAIDeprecations(html, sourceUrl = PROVIDERS.openai.deprecationsUrl, { now = new Date() } = {}) {
  if (typeof html !== 'string' || !html.trim()) throw new Error('openai deprecations page is empty')
  try {
    new URL(sourceUrl)
  } catch {
    throw new Error(`openai deprecations source is not a URL: ${sourceUrl}`)
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('openai deprecations refresh clock is not a valid date')
  const today = now.toISOString().slice(0, 10)

  const content = stripOpenAIChrome(html)
  const headings = openAIHeadings(content)
  const tables = [...content.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
  const records = []
  const skippedReasons = new Set()
  const errors = []
  let recognisedTables = 0

  for (const table of tables) {
    const rows = tableRows(table[1])
    const headers = openAIHeaderIndexes(rows)
    if (!headers) continue
    if (headers.rejectedReason) {
      skippedReasons.add(headers.rejectedReason)
      continue
    }
    recognisedTables++

    const tableAnnounced = headers.notice >= 0 ? undefined : openAIAnnouncementDate(headings, table.index)
    if (headers.notice < 0 && !tableAnnounced) throw new Error('openai deprecations table has no announcement date')
    if (headers.notice >= 0) openAIAssertRowShape(rows[headers.row], rows[headers.row])

    for (const row of rows.slice(headers.row + 1)) {
      try {
        if (headers.notice >= 0) openAIAssertRowShape(row, rows[headers.row])
        const modelCell = row.cells[headers.model]
        if (!modelCell || !modelCell.text) continue
        const parsedModels = openAIModelIds(modelCell.html)
        if (!parsedModels) throw new Error('openai deprecations table contains a row without a model id')
        const modelTokens = parsedModels.flatMap(parsedModel => [parsedModel.id, ...parsedModel.aliases])
        const invalidTokens = modelTokens.filter(token => !MODEL_ID_PATTERN.test(token))
        if (invalidTokens.length) {
          const unclassified = invalidTokens.find(token => !isOpenAINonModelToken(token))
          if (unclassified) throw new Error(`openai deprecations table refused row: invalid-model-id: ${unclassified}`)
          if (invalidTokens.length < modelTokens.length) {
            throw new Error(`openai deprecations table refused row: model ids beside endpoint-or-product tokens: ${modelTokens.join(', ')}`)
          }
          skippedReasons.add('endpoint-or-product-row')
          continue
        }

        const announced = headers.notice >= 0 ? openAINoticeDate(row.cells[headers.notice], parsedModels[0].id) : tableAnnounced
        const shutdownCell = row.cells[headers.date]
        if (!shutdownCell || !dateFromText(shutdownCell.text)) throw new Error(`openai deprecations entry ${parsedModels[0].id} has no valid shutdown date`)
        const { shutdown, date_precision } = openAIShutdownDate(shutdownCell.text, parsedModels[0].id)
        if (headers.status >= 0) {
          const status = row.cells[headers.status]?.text.trim() ?? ''
          if (!openAIStatusAccepted(status, shutdown, today)) {
            throw new Error(`openai deprecations entry ${parsedModels[0].id} has an unrecognised status for shutdown ${shutdown} on ${today}: ${status || '(empty)'}`)
          }
        }
        if (shutdown < announced) {
          throw new Error(`openai deprecations entry ${parsedModels[0].id} has shutdown before announcement`)
        }

        const replacementCell = row.cells[headers.replacement]
        for (const parsedModel of parsedModels) {
          const item = { id: parsedModel.id, announced, shutdown, source: sourceUrl }
          if (date_precision) item.date_precision = date_precision
          if (parsedModel.aliases.length) item.aliases = parsedModel.aliases
          if (replacementCell) Object.assign(item, openAIReplacement(replacementCell.html))
          records.push(item)
        }
      } catch (error) {
        errors.push(error)
      }
    }
  }

  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) {
    throw new Error(`openai deprecations table failed for ${errors.length} rows:\n${errors.map(error => `  - ${error.message}`).join('\n')}`)
  }

  if (!recognisedTables) {
    const reason = skippedReasons.size ? `: ${[...skippedReasons].join(', ')}` : ''
    throw new Error(`openai deprecations page has no recognisable deprecations content${reason}`)
  }
  if (!records.length) {
    const reason = skippedReasons.size ? `: ${[...skippedReasons].join(', ')}` : ''
    throw new Error(`openai deprecations page has no model entries${reason}`)
  }

  const unique = new Map()
  for (const record of records) {
    const previous = unique.get(record.id)
    if (!previous) {
      unique.set(record.id, record)
      continue
    }
    const sameLifecycle = previous.announced === record.announced && previous.shutdown === record.shutdown && previous.date_precision === record.date_precision
    if (sameLifecycle && !sameReplacementPayload(previous, record)) {
      mergeReplacementPayloads(previous, record)
    }
    if (sameLifecycle) {
      previous.aliases = [...new Set([...(previous.aliases ?? []), ...(record.aliases ?? [])])]
        .filter(alias => alias !== previous.id)
      if (!previous.aliases.length) delete previous.aliases
      continue
    }
    const [kept, dropped] = record.announced > previous.announced ? [record, previous] : [previous, record]
    if (record.announced !== previous.announced && (dropped.aliases ?? []).some(alias => !(kept.aliases ?? []).includes(alias))) {
      throw new Error(`openai deprecations page has conflicting rows for ${record.id}: an earlier announcement names aliases the later one does not`)
    }
    if (record.announced > previous.announced) {
      record.aliases = [...new Set([...(record.aliases ?? []), ...(previous.aliases ?? [])])]
        .filter(alias => alias !== record.id)
      if (!record.aliases.length) delete record.aliases
      unique.set(record.id, record)
      continue
    }
    if (record.announced < previous.announced) {
      previous.aliases = [...new Set([...(previous.aliases ?? []), ...(record.aliases ?? [])])]
        .filter(alias => alias !== previous.id)
      if (!previous.aliases.length) delete previous.aliases
      continue
    }
    if (record.shutdown !== previous.shutdown || record.date_precision !== previous.date_precision) {
      throw new Error(`openai deprecations page has conflicting rows for ${record.id}`)
    }
    previous.aliases = [...new Set([...(previous.aliases ?? []), ...(record.aliases ?? [])])]
      .filter(alias => alias !== previous.id)
    if (!previous.aliases.length) delete previous.aliases
  }
  return [...unique.values()]
}

function sourceMarkdownPage(markdown, label) {
  try {
    return markdownPage(markdown)
  } catch (error) {
    throw new Error(`${label}: ${error.message}`)
  }
}

/** Convert OpenAI's Markdown deprecations page to the headings and tables that parseOpenAIDeprecations reads. */
export function openAIMarkdownToHtml(markdown) {
  const { lines, tableAt } = sourceMarkdownPage(markdown, 'openai deprecations page')
  const fail = (index, message) => {
    throw new Error(`openai deprecations page: line ${index + 1}: ${message}`)
  }
  const rawTable = htmlTableLineIndex(lines)
  if (rawTable >= 0) fail(rawTable, 'HTML table in the Markdown source')
  const rawHeading = htmlHeadingLineIndex(lines)
  if (rawHeading >= 0) fail(rawHeading, 'HTML heading in the Markdown source')
  const blocks = []
  let paragraph = false
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const table = tableAt.get(index)
    const heading = markdownHeading(line)
    if (table) {
      blocks.push(markdownPipeTableToHtml(table))
      index += table.rows.length + 1
    } else if (heading) {
      blocks.push(headingHtml(heading, markdownCellHtml(heading.text.trim())))
    } else if (paragraph && isSetextUnderline(line)) {
      fail(index, 'setext heading; headings must use #')
    } else if (isListItemHeading(line)) {
      fail(index, 'heading inside a list item')
    }
    paragraph = Boolean(!table && !heading && line.trim() && !MARKDOWN_THEMATIC_BREAK.test(line))
  }
  return blocks.join('\n')
}

/** Parse the Markdown copy of the OpenAI docs page; the row rules stay in parseOpenAIDeprecations. */
export function parseOpenAIDeprecationsMarkdown(markdown, sourceUrl = PROVIDERS.openai.deprecationsUrl, options = {}) {
  if (typeof markdown !== 'string' || !markdown.trim()) throw new Error('openai deprecations page is empty')
  const html = openAIMarkdownToHtml(markdown)
  if (!html) throw new Error('openai deprecations page has no recognisable deprecations content')
  return parseOpenAIDeprecations(html, sourceUrl, options)
}

function anthropicStatusHeaderIndexes(rows) {
  const header = anthropicStatusHeaderRow(rows)
  if (!header) return undefined
  const required = [
    ['model', 'api model name', label => label.includes('api model name')],
    ['state', 'current state', label => label.includes('current state')],
    ['deprecated', 'deprecated', label => label.includes('deprecated')],
    ['retirement', 'tentative retirement', hasAnthropicStatusSignature],
  ]
  const indexes = {}
  const missing = []
  for (const [key, name, matches] of required) {
    const found = header.labels
      .map((label, index) => matches(label) ? index : -1)
      .filter(index => index >= 0)
    if (found.length > 1) {
      throw new Error(`anthropic model status table header has duplicate required column: ${name}`)
    }
    if (!found.length) missing.push(name)
    else indexes[key] = found[0]
  }
  if (missing.length) {
    throw new Error(`anthropic model status table header is missing required columns: ${missing.join(', ')}`)
  }
  return { row: header.row, dataRow: header.dataRow, ...indexes }
}

function anthropicStatusDate(text, id, field, cellText = text) {
  const value = plainText(text)
  let date
  try {
    date = dateFromText(value)
  } catch {}
  const residual = value.replace(DATE_PATTERN, '').replace(HUMAN_DATE_PATTERN, '').trim()
  let candidates = 0
  try {
    candidates = dateCandidates(value).length
  } catch {}
  if (!date || residual || candidates !== 1) {
    throw new Error(`anthropic model status row ${id} has an unrecognised ${field}: ${plainText(cellText) || '(empty)'}`)
  }
  return date
}

function anthropicTentativeShutdown(text, id) {
  const value = plainText(text)
  if (!value || ANTHROPIC_NO_RETIREMENT_PATTERN.test(value)) return undefined
  const match = value.match(/^not sooner than\s+(.+)$/i)
  if (!match) throw new Error(`anthropic model status row ${id} has an unrecognised tentative retirement date: ${value}`)
  return anthropicStatusDate(match[1], id, 'tentative retirement date', value)
}

const anthropicStatusStates = new WeakMap()
// The page's stated lifecycle for each returned record, for the models API comparison only.
const anthropicPageStates = new WeakMap()

function noteAnthropicPageState(record, state) {
  if (!anthropicPageStates.has(record)) anthropicPageStates.set(record, state)
  else if (anthropicPageStates.get(record) !== state) anthropicPageStates.set(record, undefined)
}

function anthropicAnnouncementIndex(announcements) {
  const index = new Map()
  for (const announcement of announcements) {
    for (const id of [announcement.id, ...(announcement.aliases ?? [])]) {
      const matches = index.get(id) ?? []
      if (!matches.includes(announcement)) matches.push(announcement)
      index.set(id, matches)
    }
  }
  return index
}

function assertAnthropicStatusMatchesAnnouncement(id, state, status, announcement) {
  if (state === 'active') {
    throw new Error(`anthropic model status row ${id} conflicts with announcement: status state Active; announcement shutdown ${announcement.shutdown}`)
  }
  if (status.announced !== announcement.announced) {
    throw new Error(`anthropic model status row ${id} conflicts with announcement: status deprecated ${status.announced}; announcement announced ${announcement.announced}`)
  }
  if (status.shutdown !== announcement.shutdown) {
    throw new Error(`anthropic model status row ${id} conflicts with announcement: status retirement ${status.shutdown ?? 'N/A'}; announcement shutdown ${announcement.shutdown ?? 'N/A'}`)
  }
}

function parseAnthropicStatusTables(html, sourceUrl, announcements) {
  const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
  const announcementIndex = anthropicAnnouncementIndex(announcements)
  const records = []
  let recognisedTables = 0
  for (const table of tables) {
    const rows = tableRows(table[1])
    const headers = anthropicStatusHeaderIndexes(rows)
    if (!headers) continue
    recognisedTables++
    let parsedRows = 0
    for (const row of rows.slice(headers.dataRow)) {
      const modelCell = row.cells[headers.model]
      if (row.cells.every(cell => !plainText(cell.text))) continue
      if (!plainText(modelCell?.text)) throw new Error('anthropic model status table contains a populated row without a model id')
      const id = modelId(modelCell.html)
      if (!id) throw new Error('anthropic model status table contains a row without a model id')
      if (!MODEL_ID_PATTERN.test(id)) {
        const reason = /[\s/]/.test(id) ? 'endpoint-or-product-row' : 'invalid-model-id'
        throw new Error(`anthropic model status table refused row: ${reason}: ${id}`)
      }
      const stateText = plainText(row.cells[headers.state]?.text)
      const state = stateText.toLowerCase()
      if (!['active', 'deprecated', 'retired'].includes(state)) {
        throw new Error(`anthropic model status row ${id} has an unrecognised state: ${stateText || '(empty)'}`)
      }
      const deprecatedText = plainText(row.cells[headers.deprecated]?.text)
      const retirementText = plainText(row.cells[headers.retirement]?.text)
      const matchingAnnouncements = announcementIndex.get(id) ?? []
      const item = { id, source: sourceUrl }
      if (state === 'active') {
        if (deprecatedText && !/^n\/a$/i.test(deprecatedText)) {
          throw new Error(`anthropic model status row ${id} is active with a deprecated date: ${deprecatedText}`)
        }
        const shutdown = anthropicTentativeShutdown(retirementText, id)
        if (shutdown) Object.assign(item, { shutdown, date_precision: 'tentative' })
      } else {
        item.announced = anthropicStatusDate(deprecatedText, id, 'deprecated date')
        if (!ANTHROPIC_NO_RETIREMENT_PATTERN.test(retirementText)) {
          item.shutdown = anthropicStatusDate(retirementText, id, 'retirement date')
          if (item.shutdown < item.announced) {
            throw new Error(`anthropic model status row ${id} has retirement before deprecated date: ${retirementText}`)
          }
        } else if (state === 'retired') {
          throw new Error(`anthropic model status row ${id} is retired without a shutdown date: ${retirementText}`)
        }
      }
      parsedRows++
      if (matchingAnnouncements.length) {
        for (const announcement of matchingAnnouncements) {
          assertAnthropicStatusMatchesAnnouncement(id, state, item, announcement)
          noteAnthropicPageState(announcement, state)
        }
        continue
      }
      anthropicStatusStates.set(item, state)
      noteAnthropicPageState(item, state)
      records.push(item)
    }
    if (!parsedRows) throw new Error('anthropic model status table has no rows')
  }
  const unique = new Map()
  for (const record of records) {
    const previous = unique.get(record.id)
    if (!previous) {
      unique.set(record.id, record)
      continue
    }
    if (
      anthropicStatusStates.get(previous) !== anthropicStatusStates.get(record) ||
      previous.announced !== record.announced ||
      previous.shutdown !== record.shutdown ||
      previous.date_precision !== record.date_precision
    ) {
      throw new Error(`anthropic model status table has conflicting rows for ${record.id}`)
    }
  }
  return { records: [...unique.values()], recognisedTables }
}

/** Parse the deprecations page as HTML; the Markdown parser feeds its converted page through here. */
export function parseAnthropicDeprecationsHtml(html, sourceUrl = PROVIDERS.anthropic.deprecationsUrl) {
  let announcements = []
  try {
    announcements = parseDeprecationsHtml(html, sourceUrl, 'anthropic')
  } catch (error) {
    if (!error.message.includes('has no recognised model tables')) throw error
  }
  const status = parseAnthropicStatusTables(html, sourceUrl, announcements)
  if (!status.recognisedTables) throw new Error('anthropic deprecations page has no model status table')
  const records = [...announcements, ...status.records]
  if (!records.length) throw new Error('anthropic deprecations page has no model entries')
  return records
}

const ANTHROPIC_COMPONENT_TAGS = new Set(['Note', 'Warning', 'Tip', 'Info'])
const ANTHROPIC_LEADING_TAG = /^<\/?([A-Za-z][\w.-]*)(?=[\s/>])[^<>]*>/
const ANTHROPIC_TRAILING_TAG = /<\/([A-Za-z][\w.-]*)\s*>$/
const ANTHROPIC_HTML_STRUCTURE = /<\/?(?:table|thead|tbody|tr|td|th|h[1-6])(?=[\s/>])/i
const ANTHROPIC_LIFECYCLE_LABEL = /\bmodels?\b|retire|deprecat|shutdown|sunset/i

function anthropicProse(line, where) {
  let text = line.trim()
  let opened = 0
  let closed = 0
  if (/<!--|--!?>/.test(text)) throw new Error(`anthropic deprecations page has an unbalanced comment marker ${where}`)
  for (let match; (match = text.match(ANTHROPIC_LEADING_TAG) ?? text.match(ANTHROPIC_TRAILING_TAG));) {
    if (!ANTHROPIC_COMPONENT_TAGS.has(match[1])) throw new Error(`anthropic deprecations page has unsupported markup ${where}: ${line.trim()}`)
    if (match[0].startsWith('</')) closed++
    else if (!match[0].endsWith('/>')) opened++
    text = (match.index ? text.slice(0, match.index) : text.slice(match[0].length)).trim()
  }
  if (ANTHROPIC_HTML_STRUCTURE.test(text)) throw new Error(`anthropic deprecations page has an HTML table or heading ${where}: ${line.trim()}`)
  return { text, opened, closed }
}

const countDates = text => {
  try {
    return dateCandidates(text).length
  } catch {
    return 1
  }
}

function assertAnthropicMarkdownTable(table, html, where) {
  const rows = tableRows(html)
  if (anthropicStatusHeaderRow(rows) || headerIndexes(rows, 'anthropic')) return
  const labels = rows[0].cells.map(normaliseHeaderLabel)
  if (labels.some(label => ANTHROPIC_LIFECYCLE_LABEL.test(label))) {
    throw new Error(`anthropic deprecations table ${where} has an unrecognised layout: ${table.header.join(' | ')}`)
  }
}

/** Convert the Markdown copy of the deprecations page to headings, prose, and tables in HTML. */
export function anthropicMarkdownToHtml(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) throw new Error('anthropic deprecations page is empty')
  const { lines, tableAt: tables } = markdownPage(markdown)
  const output = []
  let where = 'before the first heading'
  let previous = ''
  let componentDepth = 0
  let dates = { heading: 0, prose: 0, component: 0 }
  for (let index = 0; index < lines.length; index++) {
    const table = tables.get(index)
    if (table) {
      const html = markdownPipeTableToHtml(table)
      assertAnthropicMarkdownTable(table, html, where)
      const announcement = headerIndexes(tableRows(html), 'anthropic')
      if (announcement && !announcement.rejectedReason && !dates.heading && !dates.prose && dates.component) {
        throw new Error(`anthropic deprecations table ${where} takes its only announcement date from a <Note> or other callout`)
      }
      output.push(html)
      index += table.rows.length + 1
      previous = ''
      continue
    }
    const line = lines[index]
    const heading = markdownHeading(line)
    if (heading) {
      if (componentDepth) throw new Error(`anthropic deprecations page has a heading inside a <Note> or other callout ${where}: ${line.trim()}`)
      const { text } = anthropicProse(heading.text, where)
      output.push(headingHtml(heading, markdownCellHtml(text)))
      where = `under "${plainText(markdownCellHtml(text))}"`
      dates = { heading: countDates(markdownCellHtml(text)), prose: 0, component: 0 }
    } else if (/^ {0,3}=+[ \t]*$/.test(line) || (isSetextUnderline(line) && previous)) {
      throw new Error(`anthropic deprecations page has a setext heading ${where}: ${previous || line.trim()}`)
    } else if (isListItemHeading(line)) {
      throw new Error(`anthropic deprecations page has a heading inside a list item ${where}: ${line.trim()}`)
    } else if (line.trim()) {
      const { text, opened, closed } = anthropicProse(line, where)
      const inComponent = componentDepth > 0 || opened > 0
      componentDepth = Math.max(0, componentDepth + opened - closed)
      if (text) {
        const html = markdownCellHtml(text)
        dates[inComponent ? 'component' : 'prose'] += countDates(html)
        output.push(`<p>${html}</p>`)
      }
    }
    previous = heading || /^ {0,3}(?:[-*_][ \t]*){3,}$/.test(line) ? '' : line.trim()
  }
  return output.join('\n')
}

/** Parse the Markdown copy of the deprecations page; records cite the human page. */
export function parseAnthropicDeprecations(markdown, sourceUrl = PROVIDERS.anthropic.deprecationsUrl) {
  if (typeof markdown !== 'string' || !markdown.trim()) throw new Error('anthropic deprecations page is empty')
  return parseAnthropicDeprecationsHtml(anthropicMarkdownToHtml(markdown), sourceUrl)
}

export function parseAnthropicModelsIndex(markdown, url = PROVIDERS.anthropic.aliasesUrl) {
  const urls = new Set()
  for (const match of String(markdown).matchAll(/https?:\/\/[^\s<>()[\]"'`]+/g)) {
    if (!ANTHROPIC_MODEL_PAGE_PATTERN.test(match[0])) continue
    urls.add(match[0])
    if (urls.size > MAX_ANTHROPIC_MODEL_PAGES) {
      throw new Error(`anthropic model index ${url} exceeds cap of ${MAX_ANTHROPIC_MODEL_PAGES} pages`)
    }
  }
  if (!urls.size) throw new Error(`anthropic model index ${url} has no model pages`)
  return [...urls]
}

export function parseAnthropicModelPage(markdown, url) {
  const values = new Map()
  const uncommented = stripComments(markdown)
  if (/<!--|--!?>/.test(uncommented)) throw new Error(`anthropic model page ${url} has an unbalanced comment marker`)
  const lines = stripFencedCodeBlocks(uncommented).split('\n')
  const identityRow = line => /^\s*\|\s*Claude API(?: alias)?\s*\|/.test(line)
  for (let offset = 0; offset < lines.length;) {
    if (!lines[offset].startsWith('|')) {
      if (identityRow(lines[offset])) throw new Error(`anthropic model page ${url} has an identity row outside a markdown table`)
      offset++
      continue
    }
    const table = []
    while (offset < lines.length && lines[offset].startsWith('|')) table.push(lines[offset++])
    const rows = table.map(line => /^\|.*\|\s*$/.test(line) ? line.trimEnd().slice(1, -1).split('|').map(cell => cell.trim()) : [])
    const header = rows[0]
    if (!table.some(identityRow) && !(header[0] === 'Platform' && header[1] === 'Model ID')) continue
    if (rows.length < 3 || rows.some(row => row.length !== 2) ||
      header[0] !== 'Platform' || header[1] !== 'Model ID' || !rows[1].every(cell => /^:?-{3,}:?$/.test(cell))) {
      throw new Error(`anthropic model page ${url} has an invalid identity table: expected Platform | Model ID and exactly two columns`)
    }
    for (const [label, value] of rows.slice(2)) {
      if (!['Claude API', 'Claude API alias'].includes(label)) continue
      if (values.has(label)) throw new Error(`anthropic model page ${url} has duplicate ${label} rows`)
      const code = value.match(/^`([^`]+)`$/)
      if (!code || !MODEL_ID_PATTERN.test(code[1])) {
        throw new Error(`anthropic model page ${url} has invalid ${label}: expected one model ID code span`)
      }
      values.set(label, code[1])
    }
  }
  const id = values.get('Claude API')
  if (!id) throw new Error(`anthropic model page ${url} has no Claude API row`)
  const alias = values.get('Claude API alias')
  return { id, aliases: alias && alias !== id ? [alias] : [] }
}

async function loadAnthropicModelPages(config, { fixtures, fetchImpl }) {
  const read = async (filename, url) => {
    if (!fixtures) return fetchBoundedBody(url, config.publisher, fetchImpl)
    try {
      return fs.readFileSync(path.join(fixtures, filename), 'utf8')
    } catch (error) {
      throw new Error(`anthropic missing or unreadable fixture ${filename} for ${url}: ${error.message}`)
    }
  }
  const index = await read('anthropic-llms.txt', config.aliasesUrl)
  const models = []
  for (const url of parseAnthropicModelsIndex(index, config.aliasesUrl)) {
    const slug = new URL(url).pathname.split('/').at(-2)
    const markdown = await read(path.join('anthropic-model-pages', `${slug}.md`), url)
    models.push(parseAnthropicModelPage(markdown, url))
  }
  identityIndex(models)
  return models
}

function googleModelId(fragment) {
  const fromCode = codeText(fragment)[0]
  if (fromCode) return fromCode.trim()
  const text = plainText(fragment)
  if (!text || /\s/.test(text)) return undefined
  return text
}

function googleShutdown(text, id) {
  if (!text || /^(?:no\s+shutdown\s+date(?:\s+announced)?|n\/a)$/i.test(text) || /^[-\u2013\u2014]+$/.test(text)) return undefined
  const parsed = dateFromText(text)
  if (!parsed) throw new Error(`google deprecations entry ${id} has an unrecognised shutdown date: ${text}`)
  return parsed
}

const GOOGLE_PRECISION_PATTERN = /earliest\s+possible|not\s+(?:be\s+)?moved\s+to\s+an\s+earlier\s+date|or\s+later|no\s+sooner\s+than/i

const GOOGLE_PRECISION_HINT = /\bearliest\b|\bno\s+sooner\b|\bnot\s+earlier\b|\bno\s+earlier\b|\bnot\s+before\b|\bon\s+or\s+after\b|\bsoonest\b/i

function assertGooglePrecisionWording(text, context) {
  if (GOOGLE_PRECISION_HINT.test(text) && !GOOGLE_PRECISION_PATTERN.test(text)) {
    throw new Error(`google deprecations ${context} qualifies dates in unrecognised words: ${text}`)
  }
}

function googleDatePrecision(sectionText, shutdownText, id) {
  assertGooglePrecisionWording(shutdownText, `entry ${id} shutdown cell`)
  return GOOGLE_PRECISION_PATTERN.test(`${sectionText} ${shutdownText}`) ? 'earliest' : undefined
}

// The row's own ID in its replacement cell is routing prose, not a successor.
function googleReplacementFields(html, id) {
  const paragraphs = [...html.matchAll(/<p>([\s\S]*?)<\/p>/gi)].map(match => match[1])
  if (paragraphs.length > 1) {
    const leadCodes = codeText(paragraphs[0])
    if (!leadCodes.includes(id)) {
      const lead = extractReplacementFields(paragraphs[0])
      const hasTarget = lead.replacement !== undefined || lead.replacement_options !== undefined
      if (hasTarget && !lead.replacement_note && lead.replacement !== id && !(lead.replacement_options ?? []).includes(id)) {
        const note = replacementNote(plainText(paragraphs.slice(1).join(' ')), [])
        return note ? { ...lead, replacement_note: note } : lead
      }
    }
  }
  const codes = codeText(html)
  if (codes.length && codes.every(code => code === id)) {
    const { replacement_note: note } = extractReplacementFields(html)
    return note ? { replacement_note: note } : {}
  }
  const fields = extractReplacementFields(html.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (match, inner) => plainText(inner) === id ? inner : match))
  if (fields.replacement === id) delete fields.replacement
  if (fields.replacement_options) {
    fields.replacement_options = fields.replacement_options.filter(token => token !== id)
    if (!fields.replacement_options.length) delete fields.replacement_options
  }
  return fields
}

export const rowLifecycleLabel = record => `${record.shutdown ?? 'no date'} (${record.date_precision ?? 'exact'})`

const GOOGLE_TABLE_HEADER = ['Model', 'Release date', 'Shutdown date', 'Recommended replacement']
const GOOGLE_FEATURE_TABLE_HEADER = ['Feature or field', 'Deprecation date', 'Removal date', 'Recommended replacement']

const unescapeMarkdown = text => text.replace(/\\([!-/:-@[-`{-~])/g, '$1')
const googleInlineText = markdownInlineText

function googleCellHtml(markdown, where) {
  if (markdown.includes('\n\n')) {
    return markdown.split('\n\n').map(paragraph => `<p>${googleCellHtml(paragraph, where)}</p>`).join('')
  }
  if (markdown.includes('{%')) throw new Error(`google deprecations table ${where} has a Markdoc tag in a cell: ${markdown}`)
  const unlinked = markdown.replace(/(?<!\\)\[((?:[^[\]`]|`[^`]*`)*)\]\([^()\s]*\)/g, '$1')
  const parts = []
  let text = ''
  for (let index = 0; index < unlinked.length; index++) {
    const char = unlinked[index]
    if (char === '\\' && parts.length % 2 === 0 && MARKDOWN_ESCAPABLE.test(unlinked[index + 1] ?? '')) {
      text += char + unlinked[++index]
    } else if (char === '`') {
      parts.push(text)
      text = ''
    } else {
      text += char
    }
  }
  parts.push(text)
  if (parts.length % 2 === 0) throw new Error(`google deprecations table ${where} has an unbalanced code span: ${markdown}`)
  return parts.map((part, index) => index % 2 ? `<code>${escapeHtml(part)}</code>` : escapeHtml(googleInlineText(part))).join('')
}

const GOOGLE_MODEL_CELL = /^(?:`[^`]+`|\[`[^`]+`\]\([^()\s]*\))(?:\s+\(`v\d+(?:alpha|beta)?`\))?$/

/** Split the lines inside one Markdoc table tag into rows of cell source text. */
export function googleMarkdocRows(lines, where) {
  const rows = [[]]
  let indent
  let cell
  for (const line of lines) {
    if (!line.trim()) continue
    const separator = line.match(/^(\s*)---\s*$/)
    if (separator && indent !== undefined && separator[1].length > indent) {
      throw new Error(`google deprecations table ${where} has a row separator inside a cell`)
    }
    if (separator) {
      if (!rows.at(-1).length) throw new Error(`google deprecations table ${where} has an empty row`)
      rows.push([])
      cell = undefined
      continue
    }
    const bullet = line.match(/^(\s*)\*(?:\s(.*))?$/)
    if (bullet) {
      indent ??= bullet[1].length
      if (bullet[1].length !== indent) throw new Error(`google deprecations table ${where} has a nested list: ${line.trim()}`)
      cell = [bullet[2] ?? '']
      rows.at(-1).push(cell)
      continue
    }
    if (!cell || line.match(/^\s*/)[0].length <= indent) throw new Error(`google deprecations table ${where} has text outside a cell: ${line.trim()}`)
    cell.push(line)
  }
  if (!rows.at(-1).length) throw new Error(`google deprecations table ${where} ends with an empty row`)
  return rows.map(row => row.map(parts => parts.map(part => part.trim()).join(' ').trim()))
}

function googleValidatedTable(header, body, where) {
  const labels = header.map(label => label.toLowerCase().replace(/\s+/g, ' '))
  const expected = GOOGLE_TABLE_HEADER.slice(1).map(label => label.toLowerCase())
  const isModelTable = labels.length === GOOGLE_TABLE_HEADER.length && ['model', 'agent'].includes(labels[0]) && labels.slice(1).join('|') === expected.join('|')
  const isFeatureTable = labels.length === GOOGLE_FEATURE_TABLE_HEADER.length && labels.every((label, index) => label === GOOGLE_FEATURE_TABLE_HEADER[index].toLowerCase())
  if (!isModelTable && !isFeatureTable) {
    throw new Error(`google deprecations table ${where} has an unrecognised header layout: ${header.join(' | ')}`)
  }
  if (!body.length) throw new Error(`google deprecations table ${where} has no rows`)
  for (const [index, row] of body.entries()) {
    if (row.length !== header.length) throw new Error(`google deprecations table ${where} row ${index + 1} has ${row.length} cells; the header has ${header.length}`)
    if (!row[0]) throw new Error(`google deprecations table ${where} row ${index + 1} has an empty ${isFeatureTable ? 'feature' : 'model'} cell`)
    if (isFeatureTable) {
      for (const text of row) googleCellHtml(text, where)
      continue
    }
    const bare = unescapeMarkdown(row[0])
    if (!GOOGLE_MODEL_CELL.test(row[0]) && !(MODEL_ID_PATTERN.test(bare) && !/[*_~]/.test(row[0].replace(/\\[!-/:-@[-`{-~]/g, '')) && googleInlineText(row[0]) === bare)) {
      throw new Error(`google deprecations table ${where} row ${index + 1} model cell is not one model ID: ${row[0]}`)
    }
  }
  if (isFeatureTable) return ''
  // Agent tables share the model layout, so both use the labels the HTML table reader expects.
  const head = `<tr>${GOOGLE_TABLE_HEADER.map(label => `<th>${label}</th>`).join('')}</tr>`
  return `<table>${head}${body.map(row => `<tr>${row.map(text => `<td>${googleCellHtml(text, where)}</td>`).join('')}</tr>`).join('')}</table>`
}

function googleMarkdocTable(lines, where) {
  const [header, ...body] = googleMarkdocRows(lines, where)
  return googleValidatedTable(header, body, where)
}

function googleHtmlTableRows(fragment, where, { allowTd = true, firstRowHeader = false } = {}) {
  const rowPattern = /<tr(?=[\s>/])([^>]*)>([\s\S]*?)<\/tr\s*>/gi
  const cellPattern = /<(th|td)(?=[\s>/])([^>]*)>([\s\S]*?)<\/\1\s*>/gi
  const rows = []
  if (fragment.replace(rowPattern, '').trim()) {
    throw new Error(`google deprecations table ${where} has unexpected markup outside table rows`)
  }
  for (const row of fragment.matchAll(rowPattern)) {
    const inner = row[2]
    if (inner.replace(cellPattern, '').trim()) {
      throw new Error(`google deprecations table ${where} has unexpected markup outside table cells`)
    }
    const cells = []
    const requireTh = !allowTd || (firstRowHeader && !rows.length)
    for (const cell of inner.matchAll(cellPattern)) {
      const kind = cell[1].toLowerCase()
      if (requireTh && kind !== 'th') throw new Error(`google deprecations table ${where} has a non-header cell in its header row`)
      if (/\b(?:col|row)span\b/i.test(cell[2])) throw new Error(`google deprecations table ${where} uses colspan or rowspan`)
      const text = cell[3].trim().replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/)
        .map(paragraph => paragraph.split('\n').map(part => part.trim()).filter(Boolean).join(' '))
        .filter(Boolean)
        .join('\n\n')
      if (/<\/?[a-z]/i.test(text)) throw new Error(`google deprecations table ${where} has raw HTML in a cell: ${text}`)
      cells.push(text)
    }
    if (!cells.length) throw new Error(`google deprecations table ${where} has an empty row`)
    rows.push(cells)
  }
  return rows
}

function googleHtmlTable(lines, where) {
  const raw = lines.join('\n').trim()
  const match = raw.match(/^<table(?=[\s>/])([^>]*)>([\s\S]*)<\/table\s*>$/i)
  if (!match) throw new Error(`google deprecations table ${where} has a malformed table tag: ${raw.slice(0, 80)}`)
  const inner = match[2]
  if (/<\/?table(?=[\s>/])/i.test(inner)) throw new Error(`google deprecations table ${where} has a nested or malformed table tag`)
  if (/\b(?:col|row)span\b/i.test(inner)) throw new Error(`google deprecations table ${where} uses colspan or rowspan`)
  const theadMatches = [...inner.matchAll(/<thead(?=[\s>/])[^>]*>([\s\S]*?)<\/thead\s*>/gi)]
  const tbodyMatches = [...inner.matchAll(/<tbody(?=[\s>/])[^>]*>([\s\S]*?)<\/tbody\s*>/gi)]
  if (theadMatches.length > 1 || tbodyMatches.length > 1) {
    throw new Error(`google deprecations table ${where} has multiple thead or tbody sections`)
  }
  let remainder = inner
  if (theadMatches.length) remainder = remainder.replace(theadMatches[0][0], '')
  if (tbodyMatches.length) remainder = remainder.replace(tbodyMatches[0][0], '')
  if (/<\/?t(?:head|body|foot)(?=[\s>/])/i.test(remainder)) {
    throw new Error(`google deprecations table ${where} has malformed or unsupported table sections`)
  }
  let header
  let body
  if (theadMatches.length) {
    const headRows = googleHtmlTableRows(theadMatches[0][1], where, { allowTd: false })
    if (headRows.length !== 1) throw new Error(`google deprecations table ${where} must have one header row`)
    header = headRows[0]
    if (tbodyMatches.length) {
      if (remainder.trim()) throw new Error(`google deprecations table ${where} has unexpected markup outside thead and tbody`)
      body = googleHtmlTableRows(tbodyMatches[0][1], where)
    } else {
      body = googleHtmlTableRows(remainder, where)
    }
  } else {
    if (tbodyMatches.length && remainder.trim()) throw new Error(`google deprecations table ${where} has unexpected markup outside tbody`)
    const allRows = googleHtmlTableRows(tbodyMatches.length ? tbodyMatches[0][1] : remainder, where, { firstRowHeader: true })
    if (!allRows.length) throw new Error(`google deprecations table ${where} has no rows`)
    ;[header, ...body] = allRows
  }
  return googleValidatedTable(header, body, where)
}

/** Convert the Markdown source of Google's deprecations page to headings, prose, and tables in HTML. */
export function googleMarkdownToHtml(markdown) {
  const output = []
  let where = 'before the first heading'
  let table
  let htmlTable
  for (const line of stripFencedCodeBlocks(stripComments(markdown)).split('\n')) {
    const trimmed = line.trim()
    const tableTag = /\{%\s*\/?\s*table\b/.test(trimmed)
    const htmlTableOpen = /<table(?=[\s>/])/i.test(trimmed)
    const htmlTableClose = /<\/table\s*>/i.test(trimmed)
    if (table) {
      if (trimmed === '{% /table %}') {
        const rendered = googleMarkdocTable(table, where)
        if (rendered) output.push(rendered)
        table = undefined
      } else if (tableTag || htmlTableOpen || htmlTableClose) {
        throw new Error(`google deprecations table ${where} has a nested or malformed table tag: ${trimmed}`)
      } else {
        table.push(line)
      }
      continue
    }
    if (htmlTable) {
      if (htmlTableOpen || tableTag) {
        throw new Error(`google deprecations table ${where} has a nested or malformed table tag: ${trimmed}`)
      }
      htmlTable.push(line)
      if (htmlTableClose) {
        const rendered = googleHtmlTable(htmlTable, where)
        if (rendered) output.push(rendered)
        htmlTable = undefined
      }
      continue
    }
    if (trimmed === '{% table %}') {
      table = []
      continue
    }
    if (htmlTableOpen) {
      if (!/^<table(?=[\s>/])/i.test(trimmed)) {
        throw new Error(`google deprecations table ${where} has a malformed table tag: ${trimmed}`)
      }
      htmlTable = [trimmed]
      if (htmlTableClose) {
        const rendered = googleHtmlTable(htmlTable, where)
        if (rendered) output.push(rendered)
        htmlTable = undefined
      }
      continue
    }
    if (htmlTableClose) {
      throw new Error(`google deprecations table ${where} has an unmatched closing table tag: ${trimmed}`)
    }
    const unquoted = trimmed.replace(/^(?:>\s*)+/, '')
    const pipeTable = /^\|.*\|$/.test(unquoted) || /^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?$/.test(unquoted)
    if (tableTag || pipeTable) {
      throw new Error(`google deprecations page has an unsupported table ${where}: ${trimmed}`)
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      const markdocAttrs = heading[2].match(/\s*\{%([^%]*)%\}\s*$/)
      const hashAttrs = markdocAttrs ? null : heading[2].match(/\s*\{#([A-Za-z0-9_.:-]+)\}\s*$/)
      const raw = (markdocAttrs ? heading[2].slice(0, markdocAttrs.index) : hashAttrs ? heading[2].slice(0, hashAttrs.index) : heading[2]).trim()
      if (raw.includes('{%')) throw new Error(`google deprecations heading has an unrecognised Markdoc tag: ${heading[2]}`)
      if (raw.includes('{#')) throw new Error(`google deprecations heading has an unrecognised anchor tag: ${heading[2]}`)
      const text = googleInlineText(raw).trim()
      const id = markdocAttrs ? markdocAttrs[1].match(/\bid\s*=\s*"([^"]*)"/)?.[1] : hashAttrs?.[1]
      const level = heading[1].length
      output.push(`<h${level}${id === undefined ? '' : ` id="${escapeHtml(id)}"`}>${escapeHtml(text)}</h${level}>`)
      where = `under "${text}"`
      continue
    }
    const prose = googleInlineText(trimmed.replace(/\{%[^%]*%\}/g, ' ')).trim()
    if (prose) output.push(`<p>${escapeHtml(prose)}</p>`)
  }
  if (table || htmlTable) throw new Error(`google deprecations table ${where} is not closed`)
  return output.join('\n')
}

/** Parse the Markdoc source of Google's Gemini deprecations page. */
export function parseGoogleDeprecations(markdown, sourceUrl = PROVIDERS.google.deprecationsUrl) {
  if (typeof markdown !== 'string' || !markdown.trim()) throw new Error('google deprecations page is empty')
  return parseGoogleDeprecationsHtml(googleMarkdownToHtml(markdown), sourceUrl)
}

/** Parse Google deprecations tables in HTML; the Markdown parser feeds its converted page through here. */
export function parseGoogleDeprecationsHtml(html, sourceUrl = PROVIDERS.google.deprecationsUrl) {
  if (typeof html !== 'string' || !html.trim()) throw new Error('google deprecations page is empty')
  try {
    new URL(sourceUrl)
  } catch {
    throw new Error(`google deprecations source is not a URL: ${sourceUrl}`)
  }

  const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
  const governingProse = sectionProse(html, GOOGLE_PRECISION_PATTERN)
  const records = []
  const archived = new WeakSet()
  const skippedReasons = new Set()
  let recognisedTables = 0
  for (const table of tables) {
    const rows = tableRows(table[1])
    const headers = headerIndexes(rows)
    if (!headers) continue
    if (headers.rejectedReason) {
      skippedReasons.add(headers.rejectedReason)
      continue
    }
    recognisedTables++
    const section = governingProse(table.index)
    assertGooglePrecisionWording(section.text, 'section prose')
    for (const row of rows.slice(headers.row + 1)) {
      const modelCell = row.cells[headers.model]
      const shutdownCell = row.cells[headers.date]
      if (!modelCell || !shutdownCell || !modelCell.text) continue
      const id = googleModelId(modelCell.html)
      if (!id) continue
      if (!MODEL_ID_PATTERN.test(id)) {
        const reason = /[\s/]/.test(id) ? 'endpoint-or-product-row' : 'invalid-model-id'
        throw new Error(`google deprecations table refused row: ${reason}: ${id}`)
      }
      const shutdownText = shutdownCell.text
      const shutdown = googleShutdown(shutdownText, id)
      const item = { id, source: sourceUrl }
      if (shutdown) {
        item.shutdown = shutdown
        const precision = googleDatePrecision(section.text, shutdownText, id)
        if (precision) item.date_precision = precision
      }
      const replacementCell = row.cells[headers.recommended]
      if (replacementCell) Object.assign(item, googleReplacementFields(replacementCell.html, id))
      if (section.archived) archived.add(item)
      records.push(item)
    }
  }

  if (!recognisedTables) {
    const reason = skippedReasons.size ? `: ${[...skippedReasons].join(', ')}` : ''
    throw new Error(`google deprecations page has no recognised model tables${reason}`)
  }
  if (!records.length) throw new Error('google deprecations page has no model entries')

  const unique = new Map()
  for (const record of records) {
    const previous = unique.get(record.id)
    if (!previous) {
      unique.set(record.id, record)
      continue
    }
    const sameDates = previous.announced === record.announced &&
      previous.shutdown === record.shutdown &&
      sameReplacementPayload(previous, record)
    if (sameDates && previous.date_precision === record.date_precision) continue
    // An archive row yields to the available row with the same date; only their precision differs.
    if (sameDates && archived.has(previous) !== archived.has(record)) {
      if (archived.has(previous)) unique.set(record.id, record)
      continue
    }
    throw new Error(`google deprecations page has conflicting rows for ${record.id}: ${rowLifecycleLabel(previous)} and ${rowLifecycleLabel(record)}`)
  }
  return [...unique.values()]
}

const MISTRAL_OVERVIEW_HEADER = ['model', 'api name', 'status', 'context', 'summary']
const MISTRAL_LIFECYCLE_HEADER = [...MISTRAL_OVERVIEW_HEADER, 'deprecation', 'retirement', 'replacement']
const MISTRAL_LIFECYCLE_STATUSES = ['deprecated', 'retired']
const MISTRAL_HUMAN_DATE = new RegExp(`^(?:${HUMAN_DATE_PATTERN.source})$`, 'i')

const markdownCellPlainText = cell => plainText(markdownCellHtml(cell))

function mistralDate(text, id, field) {
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  let date
  try {
    date = iso ? validDate(iso[1], iso[2], iso[3]) : MISTRAL_HUMAN_DATE.test(text) ? dateFromText(text) : undefined
  } catch {
    date = undefined
  }
  if (!date) throw new Error(`mistral deprecations row ${id} has an invalid ${field} date: ${text || '(empty)'}`)
  return date
}

function mistralTableKind(table) {
  const labels = table.header.map(cell => markdownCellPlainText(cell).toLowerCase())
  if (labels.join('|') === MISTRAL_LIFECYCLE_HEADER.join('|')) return 'lifecycle'
  if (labels.join('|') === MISTRAL_HTML_LIFECYCLE_HEADER.join('|')) return 'compact-lifecycle'
  if (labels.join('|') === MISTRAL_OVERVIEW_HEADER.join('|')) return 'overview'
  const lifecycle = labels.some(label => /deprecat|retire|replacement|alternative/.test(label)) ||
    labels.filter(label => ['model', 'version', 'api', 'api name', 'status'].includes(label)).length >= 2
  if (lifecycle) throw new Error(`mistral deprecations table has unrecognised or ambiguous header: ${table.header.join(' | ')}`)
  return undefined
}

/** Validate and record one row from Mistral's 6-column deprecated-models table (Markdown or HTML). */
function recordMistralCompactRow({ model, versionText, apiHtml, deprecationText, retirementText, alternativeText, position, allowCommas, sourceUrl, records, skipped }) {
  const version = MISTRAL_NONE.has(versionText) ? '' : versionText
  const ids = mistralApiIds(apiHtml, `${model || '(unnamed model)'} (${position})`, { allowCommas })
  if (!ids.length) {
    skipped.push({ model, version })
    return
  }
  const [id, ...aliases] = ids
  if (/-latest$/i.test(id)) throw new Error(`mistral deprecations row ${id} lists a -latest alias as its model id`)
  const unknown = aliases.find(alias => !isMistralAlias(id, alias))
  if (unknown) throw new Error(`mistral deprecations row ${id} lists ${unknown}, which is not a -latest alias, ${id} without its vendor prefix, or ${id} without its snapshot suffix`)
  const announced = mistralDate(deprecationText, id, 'deprecation')
  const shutdown = mistralDate(retirementText, id, 'retirement')
  if (shutdown < announced) throw new Error(`mistral deprecations row ${id} has shutdown before announcement`)
  const record = { id, announced, shutdown, source: sourceUrl }
  if (!MISTRAL_NONE.has(alternativeText)) record.replacement_note = `Mistral lists ${alternativeText} as the alternative`
  const previous = records.get(id)
  if (previous && (previous.announced !== announced || previous.shutdown !== shutdown || !sameReplacementPayload(previous, record))) {
    throw new Error(`mistral deprecations page has conflicting rows for ${id}`)
  }
  if (!previous) records.set(id, record)
}

const MISTRAL_ACTIVE_BULLET_PREFIX = /^-\s+\[[^\]]+\]\(\/(?:llms\/)?models\/[^)\s]+\)\s+\(/

function extractMistralActiveBulletMeta(line) {
  const match = line.match(MISTRAL_ACTIVE_BULLET_PREFIX)
  if (!match) return undefined
  let depth = 1
  let inCode = false
  for (let index = match[0].length; index < line.length; index++) {
    const char = line[index]
    if (char === '`') {
      inCode = !inCode
      continue
    }
    if (inCode) continue
    if (char === '(') depth++
    else if (char === ')' && --depth === 0) return line.slice(match[0].length, index)
  }
  return undefined
}

function revokeMistralAlias(byId, ownerOfAlias, id) {
  const priorOwnerId = ownerOfAlias.get(id)
  if (!priorOwnerId || priorOwnerId === id) return
  const priorOwner = byId.get(priorOwnerId)
  if (priorOwner) priorOwner.aliases = priorOwner.aliases.filter(value => value !== id)
  ownerOfAlias.delete(id)
}

function extractMistralActiveFromBullets(markdown, deprecatedIds) {
  const byId = new Map()
  const ownerOfAlias = new Map()
  let deprecatedHeadingLevel = null
  for (const rawLine of stripFencedCodeBlocks(stripComments(markdown)).split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    const heading = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/)
    if (heading) {
      const level = heading[1].length
      if (deprecatedHeadingLevel !== null && level <= deprecatedHeadingLevel) {
        deprecatedHeadingLevel = null
      }
      if (deprecatedHeadingLevel === null && /deprecat|retir/i.test(heading[2])) {
        deprecatedHeadingLevel = level
      }
      continue
    }
    if (deprecatedHeadingLevel !== null) continue
    const meta = extractMistralActiveBulletMeta(trimmed)
    if (meta === undefined) continue
    const codes = [...meta.matchAll(/`([^`]+)`/g)].map(match => match[1].trim()).filter(Boolean)
    if (!codes.length) continue
    for (const code of codes) {
      if (!MODEL_ID_PATTERN.test(code)) {
        throw new Error(`mistral active model bullet has invalid model id: ${code}`)
      }
    }
    const id = codes.find(code => !/-latest$/i.test(code))
    if (!id || deprecatedIds.has(id)) continue
    revokeMistralAlias(byId, ownerOfAlias, id)
    const aliases = [...new Set(codes.filter(code => code !== id && !deprecatedIds.has(code)))]
    const existing = byId.get(id)
    if (existing) {
      for (const alias of aliases) {
        if (byId.has(alias)) continue
        if (ownerOfAlias.has(alias) && ownerOfAlias.get(alias) !== id) continue
        if (!existing.aliases.includes(alias)) existing.aliases.push(alias)
        ownerOfAlias.set(alias, id)
      }
      continue
    }
    const keptAliases = []
    for (const alias of aliases) {
      if (byId.has(alias) || (ownerOfAlias.has(alias) && ownerOfAlias.get(alias) !== id)) continue
      ownerOfAlias.set(alias, id)
      keptAliases.push(alias)
    }
    byId.set(id, { id, aliases: keptAliases })
  }
  return { byId, ownerOfAlias }
}

/** Extract active Mistral models and aliases from docs.mistral.ai/models.md bullets and overview tables. */
export function parseMistralActiveModelsMarkdown(markdown, deprecatedIds = new Set()) {
  if (typeof markdown !== 'string' || !markdown.trim() || isHtmlBody(markdown)) return []
  const excluded = deprecatedIds instanceof Set ? deprecatedIds : new Set(deprecatedIds)
  const { byId: activeById, ownerOfAlias } = extractMistralActiveFromBullets(markdown, excluded)
  for (const table of markdownPipeTables(markdown)) {
    if (mistralTableKind(table) !== 'overview') continue
    for (const cells of table.rows) {
      const status = markdownCellPlainText(cells[2])
      if (/deprecat|retire/i.test(status)) continue
      const apiId = markdownCellPlainText(cells[1])
      if (MISTRAL_NONE.has(apiId)) continue
      if (!MODEL_ID_PATTERN.test(apiId)) {
        throw new Error(`mistral overview table has invalid model id: ${apiId}`)
      }
      if (/-latest$/i.test(apiId) || excluded.has(apiId) || activeById.has(apiId)) continue
      revokeMistralAlias(activeById, ownerOfAlias, apiId)
      activeById.set(apiId, { id: apiId, aliases: [] })
    }
  }
  const models = [...activeById.values()]
  identityIndex(models)
  return models
}

/** Parse the Markdown copy of Mistral's models page; records cite sourceUrl, the human page. */
export function parseMistralDeprecationsMarkdown(markdown, sourceUrl = PROVIDERS.mistral.deprecationsUrl, { now = new Date() } = {}) {
  if (typeof markdown !== 'string' || !markdown.trim()) throw new Error('mistral deprecations page is empty')
  try {
    new URL(sourceUrl)
  } catch {
    throw new Error(`mistral deprecations source is not a URL: ${sourceUrl}`)
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('mistral deprecations refresh clock is not a valid date')
  if (isHtmlBody(markdown)) throw new Error('mistral deprecations page is HTML, not Markdown')
  if (/<table\b/i.test(stripFencedCodeBlocks(stripComments(markdown)))) throw new Error('mistral deprecations page has an HTML table, which the Markdown reader does not parse')
  let tables
  try {
    tables = markdownPipeTables(markdown)
  } catch (error) {
    throw new Error(`mistral deprecations page: ${error.message}`)
  }
  const today = now.toISOString().slice(0, 10)
  const records = new Map()
  const skipped = []
  let recognisedTables = 0
  for (const table of tables) {
    const kind = mistralTableKind(table)
    if (kind === 'overview') {
      for (const cells of table.rows) {
        const status = markdownCellPlainText(cells[2])
        if (/deprecat|retire/i.test(status)) {
          throw new Error(`mistral models overview lists ${markdownCellPlainText(cells[1]) || markdownCellPlainText(cells[0])} as ${status} without lifecycle dates`)
        }
      }
    }
    if (kind === 'compact-lifecycle') {
      const heading = markdownCellPlainText(table.heading ?? '')
      if (!/deprecat|retir/i.test(heading)) throw new Error(`mistral lifecycle table is not under a deprecated or retired models heading: ${heading || '(none)'}`)
      if (!table.rows.length) continue
      recognisedTables++
      for (const [index, cells] of table.rows.entries()) {
        recordMistralCompactRow({
          model: markdownCellPlainText(cells[0]),
          versionText: markdownCellPlainText(cells[1]),
          apiHtml: markdownCellHtml(cells[2]),
          deprecationText: markdownCellPlainText(cells[3]),
          retirementText: markdownCellPlainText(cells[4]),
          alternativeText: markdownCellPlainText(cells[5]),
          position: `row ${index + 1}`,
          allowCommas: true,
          sourceUrl,
          records,
          skipped,
        })
      }
      continue
    }
    if (kind !== 'lifecycle' || !table.rows.length) continue
    recognisedTables++
    for (const [index, cells] of table.rows.entries()) {
      const [model, id, status, , , deprecation, retirement, alternative] = cells.map(markdownCellPlainText)
      const label = id || `${model || '(unnamed model)'} (row ${index + 1})`
      if (!MISTRAL_LIFECYCLE_STATUSES.includes(status.toLowerCase())) {
        throw new Error(`mistral deprecations row ${label} has an unrecognised status: ${status || '(empty)'}`)
      }
      if (!id) {
        skipped.push({ model, version: '' })
        continue
      }
      if (!MODEL_ID_PATTERN.test(id)) throw new Error(`mistral deprecations table refused row: invalid-model-id: ${id}`)
      const announced = mistralDate(deprecation, id, 'deprecation')
      const shutdown = mistralDate(retirement, id, 'retirement')
      if (shutdown < announced) throw new Error(`mistral deprecations row ${id} has shutdown before announcement`)
      if (status.toLowerCase() === 'retired' && shutdown > today) {
        throw new Error(`mistral deprecations row ${id} is Retired but its retirement date ${shutdown} is after ${today}`)
      }
      const record = { id, announced, shutdown, source: sourceUrl }
      if (alternative) record.replacement_note = `Mistral lists ${alternative} as the alternative`
      const previous = records.get(id)
      if (previous && (previous.announced !== announced || previous.shutdown !== shutdown || !sameReplacementPayload(previous, record))) {
        throw new Error(`mistral deprecations page has conflicting rows for ${id}`)
      }
      if (!previous) records.set(id, record)
    }
  }
  if (!recognisedTables) throw new Error('mistral deprecations page has no recognised model tables with data rows')
  if (!records.size) throw new Error('mistral deprecations page has no model entries')
  return { records: [...records.values()], skipped }
}

const MISTRAL_HTML_LIFECYCLE_HEADER = ['model', 'version', 'api', 'deprecation', 'retirement', 'alternative']
const MISTRAL_HIDDEN_ELEMENT = /<(script|style|template)(?=[\s>/])[^>]*>/gi
const MISTRAL_CHIP_OPEN = /^<(?:code\b|span\b[^>]*\bdata-code-inline\s*=\s*["']?true\b)/i
const MISTRAL_NONE = new Set(['', '-'])

/** The page without script, style, and template elements, cut out by position rather than rewritten. */
function mistralVisibleHtml(html) {
  const lower = html.toLowerCase()
  const parts = []
  let cursor = 0
  for (const open of html.matchAll(MISTRAL_HIDDEN_ELEMENT)) {
    if (open.index < cursor) continue
    parts.push(html.slice(cursor, open.index))
    const close = lower.indexOf(`</${open[1].toLowerCase()}`, open.index + open[0].length)
    const end = close < 0 ? -1 : lower.indexOf('>', close)
    if (end < 0) throw new Error(`mistral models page has an unclosed <${open[1].toLowerCase()}> element`)
    cursor = end + 1
  }
  parts.push(html.slice(cursor))
  return stripComments(parts.join(' '))
}

/** The ids in an API cell, one per inline-code chip element; the first is the model, the rest are aliases. */
function mistralApiIds(cellHtml, label, { allowCommas = false } = {}) {
  const chips = []
  const outside = []
  let chip
  let cursor = 0
  for (const tag of cellHtml.matchAll(/<(\/?)([A-Za-z][A-Za-z0-9-]*)\b[^>]*?(\/?)>/g)) {
    const name = tag[2].toLowerCase()
    if (tag[3]) continue
    if (!chip) {
      if (tag[1] || !MISTRAL_CHIP_OPEN.test(tag[0])) continue
      outside.push(cellHtml.slice(cursor, tag.index))
      chip = { name, depth: 1, start: tag.index + tag[0].length }
      continue
    }
    if (!tag[1] && MISTRAL_CHIP_OPEN.test(tag[0])) throw new Error(`mistral deprecations row ${label} has a nested API id chip`)
    if (name !== chip.name) continue
    chip.depth += tag[1] ? -1 : 1
    if (chip.depth) continue
    chips.push(plainText(cellHtml.slice(chip.start, tag.index)))
    cursor = tag.index + tag[0].length
    chip = undefined
  }
  if (chip) throw new Error(`mistral deprecations row ${label} has an unclosed API id chip`)
  outside.push(cellHtml.slice(cursor))
  const outsideTexts = outside.map(plainText)
  const loose = outsideTexts.filter(Boolean).join(' ')
  const validOutside = chips.length
    ? outsideTexts.every((text, index) => (allowCommas && index > 0 && index < outsideTexts.length - 1 ? text === '' || text === ',' : text === ''))
    : MISTRAL_NONE.has(loose)
  if (!validOutside) {
    throw new Error(`mistral deprecations row ${label} has API text outside an id chip: ${loose}`)
  }
  for (const id of chips) {
    if (!MODEL_ID_PATTERN.test(id)) throw new Error(`mistral deprecations table refused row: invalid-model-id: ${id || '(empty)'}`)
  }
  return [...new Set(chips)]
}

/** True when a chip after the model id names the same model: a -latest alias, or the id without a one-word vendor prefix or a four-digit snapshot. */
function isMistralAlias(id, alias) {
  if (/-latest$/i.test(alias)) return true
  if (/^[a-z]+-/i.test(id) && id.slice(id.indexOf('-') + 1) === alias) return true
  return /-\d{4}$/.test(id) && id.slice(0, -5) === alias
}

function mistralHtmlTableKind(labels) {
  if (labels.join('|') === MISTRAL_HTML_LIFECYCLE_HEADER.join('|')) return 'lifecycle'
  const lifecycle = labels.some(label => /deprecat|retire|replacement|alternative/.test(label)) ||
    labels.filter(label => ['model', 'version', 'api', 'api name', 'status'].includes(label)).length >= 2
  if (lifecycle) throw new Error(`mistral deprecations table has unrecognised or ambiguous header: ${labels.join(' | ')}`)
  return undefined
}

/** Parse the visible deprecated-models table of Mistral's HTML models page into the Markdown parser's record shape. */
export function parseMistralDeprecationsHtml(html, sourceUrl = PROVIDERS.mistral.deprecationsUrl) {
  if (typeof html !== 'string' || !html.trim()) throw new Error('mistral models page is empty')
  try {
    new URL(sourceUrl)
  } catch {
    throw new Error(`mistral deprecations source is not a URL: ${sourceUrl}`)
  }
  if (!isHtmlBody(html)) throw new Error('mistral models page is not HTML')
  const visible = mistralVisibleHtml(html)
  const records = new Map()
  const skipped = []
  let recognisedTables = 0
  for (const [start, end] of outermostTableSpans(visible)) {
    const table = visible.slice(start, end)
    if (/<table\b/i.test(table.slice(1))) throw new Error('mistral models page has a nested table')
    const rows = tableRows(table)
    if (!rows.length) continue
    const kind = mistralHtmlTableKind(rows[0].cells.map(cell => cell.text.toLowerCase()))
    if (kind !== 'lifecycle') continue
    const headings = [...visible.slice(0, start).matchAll(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]\s*>/gi)]
    const heading = headings.length ? plainText(headings.at(-1)[1]) : ''
    if (!/deprecat|retir/i.test(heading)) throw new Error(`mistral lifecycle table is not under a deprecated or retired models heading: ${heading || '(none)'}`)
    if (/<t[hd]\b[^>]*\b(?:rowspan|colspan)\s*=/i.test(table)) throw new Error('mistral deprecations table has merged cells')
    if (rows[0].cells.some(cell => cell.kind !== 'th')) throw new Error('mistral deprecations table header is not a header row')
    const body = rows.slice(1)
    if (!body.length) continue
    recognisedTables++
    for (const [index, row] of body.entries()) {
      const position = `row ${index + 1}`
      if (row.cells.length !== MISTRAL_HTML_LIFECYCLE_HEADER.length || row.cells.some(cell => cell.kind !== 'td')) {
        throw new Error(`mistral deprecations table ${position} is not ${MISTRAL_HTML_LIFECYCLE_HEADER.length} data cells: ${row.cells.map(cell => `<${cell.kind}>`).join('') || '(no cells)'}`)
      }
      const [modelCell, versionCell, apiCell, deprecationCell, retirementCell, alternativeCell] = row.cells
      recordMistralCompactRow({
        model: modelCell.text,
        versionText: versionCell.text,
        apiHtml: apiCell.html,
        deprecationText: deprecationCell.text,
        retirementText: retirementCell.text,
        alternativeText: alternativeCell.text,
        position,
        allowCommas: false,
        sourceUrl,
        records,
        skipped,
      })
    }
  }
  if (!recognisedTables) throw new Error('mistral models page has no recognised deprecated models table with data rows')
  if (!records.size) throw new Error('mistral models page has no model entries')
  return { records: [...records.values()], skipped }
}

function cohereModelId(id) {
  if (typeof id !== 'string' || !MODEL_ID_PATTERN.test(id)) {
    const reason = /[\s/]/.test(id ?? '') ? 'endpoint-or-product-row' : 'invalid-model-id'
    throw new Error(`refused row: ${reason}: ${id ?? '(empty)'}`)
  }
  return id
}

function cohereDate(text) {
  const value = plainText(text)
  const date = dateFromText(value)
  const residual = value.replace(DATE_PATTERN, '').replace(HUMAN_DATE_PATTERN, '').trim()
  if (!date || residual || dateCandidates(value).length !== 1) {
    throw new Error(`invalid date: ${value || '(empty)'}`)
  }
  return date
}

function cohereListItems(html) {
  const match = stripComments(html).match(/^\s*<ul\b[^>]*>([\s\S]*?)<\/ul>/i)
  if (!match || /<ul\b/i.test(match[1])) throw new Error('expected an immediately following flat model list')
  const items = [...match[1].matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)]
  if (!items.length || match[1].replace(/<li\b[^>]*>[\s\S]*?<\/li>/gi, '').trim()) {
    throw new Error('model list has missing or malformed items')
  }
  return items.map(item => item[1])
}

function cohereSingleCode(item) {
  const codes = codeText(item)
  if (codes.length !== 1 || plainText(item) !== codes[0]) {
    throw new Error(`expected one exact model id: ${plainText(item) || '(empty)'}`)
  }
  return cohereModelId(codes[0])
}

function cohereHeaderIndexes(rows) {
  const row = rows[0]
  const labels = row?.cells.map(cell => cell.text.trim().toLowerCase()) ?? []
  const dateLabels = labels.filter(label => label === 'shutdown date' || label === 'deprecation date')
  const allowed = ['shutdown date', 'deprecation date', 'deprecated model', 'deprecated model price', 'recommended replacement']
  const model = labels.indexOf('deprecated model')
  const recommended = labels.indexOf('recommended replacement')
  const price = labels.indexOf('deprecated model price')
  // A price column must follow its model column, and only one date column is allowed.
  if (!labels.length || row.cells.some(cell => cell.kind !== 'th') ||
    labels.some(label => !allowed.includes(label)) || new Set(labels).size !== labels.length ||
    dateLabels.length !== 1 || model < 0 || recommended < 0 ||
    (price >= 0 && price < model)) {
    throw new Error(`unrecognised or ambiguous model table header: ${row?.cells.map(cell => cell.text).join(' | ') || '(missing)'}`)
  }
  return { row: 0, date: labels.indexOf(dateLabels[0]), model, recommended }
}

function cohereTableProseCodeCount(body, announced, records) {
  const modelShutdowns = new Map()
  const replacementShutdowns = new Map()
  for (const record of records) {
    const dates = modelShutdowns.get(record.id) ?? new Set()
    if (record.shutdown) dates.add(record.shutdown)
    modelShutdowns.set(record.id, dates)
    for (const target of [record.replacement, ...(record.replacement_options ?? [])].filter(Boolean)) {
      const targetDates = replacementShutdowns.get(target) ?? new Set()
      if (record.shutdown) targetDates.add(record.shutdown)
      replacementShutdowns.set(target, targetDates)
    }
  }
  const proseHtml = body.replace(/<table\b[^>]*>[\s\S]*?<\/table\s*>/gi, ' ')
  const leafListItem = /<li\b[^>]*>((?:(?!<li\b)[\s\S])*?)<\/li\s*>/gi
  const listBlocks = [...proseHtml.matchAll(leafListItem)].map(match => match[1])
  const outsideLists = proseHtml.replace(leafListItem, ' ')
  const blocks = [
    ...listBlocks,
    ...[...outsideLists.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi)].map(match => match[1]),
  ]
  let count = 0
  for (const block of blocks) {
    const codes = codeText(block)
    if (!codes.length) continue
    const paramUses = (block.match(/\bthe\s+<code\b[^>]*>\s*model\s*<\/code>\s+parameter\b/gi) ?? []).length
    let paramCount = 0
    const referencedModels = []
    const referencedReplacements = []
    let valid = true
    for (const code of codes) {
      if (modelShutdowns.has(code)) referencedModels.push(code)
      else if (replacementShutdowns.has(code)) referencedReplacements.push(code)
      else if (code === 'model' && paramCount < paramUses) paramCount++
      else {
        valid = false
        break
      }
    }
    if (!valid) continue
    const dates = dateCandidates(plainText(block)).map(candidate => candidate.date)
    const allowedDates = new Set([announced])
    const dateSets = referencedModels.length
      ? referencedModels.map(id => modelShutdowns.get(id))
      : referencedReplacements.map(id => replacementShutdowns.get(id))
    if (dateSets.length) {
      const shared = [...dateSets[0]].filter(date => dateSets.every(set => set.has(date)))
      for (const date of shared) allowedDates.add(date)
    }
    if (dates.some(date => !allowedDates.has(date))) continue
    count += codes.length
  }
  return count
}

function cohereReplacementFields(fragment) {
  const text = plainText(fragment)
  const codes = codeText(fragment).map(cohereModelId)
  if (codes.length === 1 && text === codes[0]) return { replacement: codes[0] }
  const fields = {}
  if (codes.length) fields.replacement_options = [...new Set(codes)]
  if (text) fields.replacement_note = text
  return fields
}

function cohereNonModelCodeCount(body, paragraphs) {
  let count = 0
  for (const paragraph of paragraphs) {
    const text = plainText(paragraph[1])
    if (/^Retired Fine-Tuning Capabilities: Fine-tuning for the .+ models is being retired\. This covers both the Cohere dashboard and API\. Previously fine-tuned models will no longer be accessible\.$/i.test(text)) {
      count += codeText(paragraph[1]).map(cohereModelId).length
    }
    if (/^Deprecated Features and API Endpoints:$/i.test(text)) {
      const items = cohereListItems(body.slice(paragraph.index + paragraph[0].length))
      for (const item of items) {
        const codes = codeText(item)
        if (codes.some(code => !/^\/v\d+\/[a-z]+$/.test(code) && !['connectors', 'search_queries_only'].includes(code))) {
          throw new Error(`unrecognised code ids in features and endpoints list: ${plainText(item)}`)
        }
        count += codes.length
      }
    }
  }
  return count
}

function cohereSectionRecords(body, announced, sourceUrl) {
  const paragraphs = [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
  const retirement = paragraphs.filter(p => /^Effective .+, the following models will be retired:$/i.test(plainText(p[1])))
  const deprecated = paragraphs.filter(p => /^Deprecated Models:$/i.test(plainText(p[1])))
  const tables = [...body.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
  const shapes = Number(retirement.length > 0) + Number(deprecated.length > 0) + Number(tables.length > 0)
  if (shapes > 1 || retirement.length > 1 || deprecated.length > 1) throw new Error('ambiguous section shape')
  if (retirement.length) {
    const paragraph = retirement[0]
    const effective = plainText(paragraph[1]).match(/^Effective (.+), the following models will be retired:$/i)[1]
    const shutdown = cohereDate(effective)
    const ids = cohereListItems(body.slice(paragraph.index + paragraph[0].length)).map(cohereSingleCode)
    const groups = [...body.matchAll(/<li\b[^>]*>((?:(?!<li\b)[\s\S])*?tasks alternatives:)\s*(?:<!--[^]*?-->\s*)?(<ul\b[^>]*>[\s\S]*?<\/ul>)\s*<\/li>/gi)]
    const labels = plainText(body).match(/\b\w+ tasks alternatives:/g) ?? []
    if (!groups.length || groups.length !== labels.length) throw new Error('missing or malformed task-grouped alternatives')
    const accountedCodes = ids.length + groups.reduce((count, group) => count + codeText(group[2]).length, 0)
    if (codeText(body).length !== accountedCodes) throw new Error('unrecognised code ids outside retirement and task alternatives lists')
    const notes = groups.map(group => {
      const label = plainText(group[1])
      if (!/^[A-Za-z]+ tasks alternatives:$/.test(label)) throw new Error(`unrecognised alternatives group: ${label}`)
      const alternatives = cohereListItems(group[2]).map(cohereSingleCode)
      return `${label} ${alternatives.join(', ')}`
    })
    return ids.map(id => ({ id, announced, shutdown, source: sourceUrl, replacement_note: notes.join('; ') }))
  }
  if (deprecated.length) {
    const paragraph = deprecated[0]
    const items = cohereListItems(body.slice(paragraph.index + paragraph[0].length))
    let accountedCodes = items.reduce((count, item) => count + codeText(item).length, 0) + cohereNonModelCodeCount(body, paragraphs)
    const records = items.map(item => {
      const text = plainText(item)
      const match = text.match(/^(\S+)(?:\s+\(and the alias\s+([^()]+)\))?(?:\s+\(Refer to .+ for alternatives\)\.)?$/i)
      if (!match) throw new Error(`unrecognised deprecated model item: ${text}`)
      const id = cohereModelId(match[1])
      const aliases = match[2] ? [cohereModelId(match[2].trim())] : []
      if (codeText(item).some(code => code !== id && !aliases.includes(code))) {
        throw new Error(`unexpected model ids in row: ${text}`)
      }
      const record = { id, announced, source: sourceUrl }
      if (aliases.length) record.aliases = aliases
      return record
    })
    for (const p of paragraphs) {
      const match = plainText(p[1]).match(/^For (\w+) model replacements, we recommend\b/i)
      if (!match) continue
      const options = codeText(p[1]).map(cohereModelId)
      if (!options.length) throw new Error(`missing exact replacement ids: ${plainText(p[1])}`)
      const targets = records.filter(record => record.id.startsWith(match[1]))
      if (!targets.length) throw new Error(`replacement paragraph has no matching models: ${plainText(p[1])}`)
      accountedCodes += options.length
      for (const record of targets) {
        if (record.replacement_options) throw new Error(`ambiguous replacement paragraphs for ${record.id}`)
        record.replacement_options = [...options]
      }
    }
    if (codeText(body).length !== accountedCodes) throw new Error('unrecognised code ids outside deprecated models and replacement paragraphs')
    return records
  }
  if (tables.length) {
    const records = []
    let accountedCodes = 0
    for (const table of tables) {
      const rows = tableRows(table[1])
      const headers = cohereHeaderIndexes(rows)
      if (rows.length <= headers.row + 1) throw new Error('model table has no data rows')
      for (const row of rows.slice(headers.row + 1)) {
        const label = row.cells[headers.model]?.text || '(empty)'
        try {
          if (row.cells.length !== rows[headers.row].cells.length || row.cells.some(cell => cell.kind !== 'td')) {
            throw new Error('unexpected cells')
          }
          const id = cohereModelId(modelId(row.cells[headers.model].html))
          if (codeText(row.cells[headers.model].html).some(code => code !== id)) throw new Error('ambiguous model ids')
          const shutdown = cohereDate(row.cells[headers.date].text)
          const replacementCell = row.cells[headers.recommended].html
          accountedCodes += codeText(row.cells[headers.model].html).length + codeText(replacementCell).length
          records.push({ id, announced, shutdown, source: sourceUrl, ...cohereReplacementFields(replacementCell) })
        } catch (error) {
          throw new Error(`row ${label}: ${error.message}`)
        }
      }
    }
    accountedCodes += cohereTableProseCodeCount(body, announced, records)
    if (codeText(body).length !== accountedCodes) throw new Error('unrecognised code ids outside model and replacement cells')
    return records
  }
  if (/<code\b/i.test(body)) throw new Error('unrecognised section shape containing code ids')
  return []
}

export function parseCohereDeprecations(html, sourceUrl = PROVIDERS.cohere.deprecationsUrl) {
  if (typeof html !== 'string' || !html.trim()) throw new Error('cohere deprecations page is empty')
  try {
    new URL(sourceUrl)
  } catch {
    throw new Error(`cohere deprecations source is not a URL: ${sourceUrl}`)
  }
  const headings = [...html.matchAll(/<h([12])\b[^>]*>([\s\S]*?)<\/h\1>/gi)]
  const historyIndex = headings.findIndex(heading => plainText(heading[2]) === 'Deprecation History')
  if (historyIndex < 0) throw new Error('cohere deprecations page has no Deprecation History')
  const history = headings[historyIndex]
  const body = html.slice(history.index + history[0].length, headings[historyIndex + 1]?.index ?? html.length)
  const sections = [...body.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi)]
  if (!sections.length) throw new Error('cohere Deprecation History has no announcement headings')
  const parsedSections = sections.map((section, index) => {
    const heading = decodeEntities(section[1].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
    try {
      const date = heading.match(/^(\d{4}-\d{2}-\d{2}):\s+\S/)
      if (!date) throw new Error('heading must start with YYYY-MM-DD: title')
      const announced = assertIsoDate(date[1], 'announcement date')
      const content = body.slice(section.index + section[0].length, sections[index + 1]?.index ?? body.length)
      const records = cohereSectionRecords(content, announced, sourceUrl)
      for (const record of records) {
        if (record.shutdown && record.shutdown < announced) throw new Error(`row ${record.id} has shutdown before announcement`)
      }
      return { heading, announced, records }
    } catch (error) {
      throw new Error(`cohere deprecations section "${heading}": ${error.message}`)
    }
  })
  const identities = new Map()
  for (const { records } of parsedSections) {
    for (const { id, aliases = [] } of records) {
      const model = identities.get(id) ?? { id, aliases: [] }
      model.aliases = [...new Set([...model.aliases, ...aliases])]
      identities.set(id, model)
    }
  }
  const aliases = new Set([...identities.values()].flatMap(model => model.aliases))
  let identity
  try {
    // Bare alias references belong to their documented canonical model.
    identity = identityIndex([...identities.values()].filter(model => model.aliases.length || !aliases.has(model.id)))
  } catch (error) {
    throw new Error(`cohere deprecations page: ${error.message}`)
  }
  const records = new Map()
  const replacementSources = new Map()
  for (const { heading, announced, records: sectionRecords } of parsedSections.sort((left, right) => left.announced.localeCompare(right.announced))) {
    try {
      for (const record of sectionRecords) {
        record.id = identity.get(record.id)?.id ?? record.id
        const previous = records.get(record.id)
        if (!previous) {
          records.set(record.id, clone(record))
          if (record.shutdown || hasReplacementPayload(record)) replacementSources.set(record.id, record)
          continue
        }
        if (previous.shutdown && record.shutdown && previous.shutdown !== record.shutdown) throw new Error(`conflicting rows for ${record.id}`)
        const selected = replacementSources.get(record.id)
        const eligible = record.shutdown || (!previous.shutdown && hasReplacementPayload(record))
        if (eligible && selected && Boolean(record.shutdown) === Boolean(selected.shutdown) &&
          announced === selected.announced && !sameReplacementPayload(record, selected)) {
          throw new Error(`conflicting rows for ${record.id}`)
        }
        if (eligible && (!selected || (record.shutdown && !selected.shutdown) || announced > selected.announced)) {
          for (const field of ['replacement', 'replacement_options', 'replacement_note']) delete previous[field]
          copyReplacementPayload(previous, record)
          replacementSources.set(record.id, record)
        }
        previous.announced = previous.announced < announced ? previous.announced : announced
        if (record.shutdown) previous.shutdown = record.shutdown
        const aliases = [...new Set([...(previous.aliases ?? []), ...(record.aliases ?? [])])]
        if (aliases.length) previous.aliases = aliases
      }
      identityIndex([...records.values()])
    } catch (error) {
      throw new Error(`cohere deprecations section "${heading}": ${error.message}`)
    }
  }
  return [...records.values()]
}

const MARKDOWN_LIST_ITEM = /^( *)([*+-]|\d{1,9}[.)])(?:( +)(.*))?$/
const MARKDOWN_HTML_BLOCK = /^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$)/

/** Render Cohere's Markdown page as the headings, paragraphs, lists, and tables that parseCohereDeprecations reads. */
export function cohereMarkdownToHtml(markdown) {
  if (typeof markdown !== 'string') throw new Error('cohere deprecations page must be a string')
  if (isHtmlBody(markdown)) throw new Error('cohere deprecations page is HTML, not Markdown')
  const { lines, tableAt } = sourceMarkdownPage(markdown, 'cohere deprecations page')
  const fail = (index, message) => {
    throw new Error(`cohere deprecations page: line ${index + 1}: ${message}`)
  }
  const rawTable = htmlTableLineIndex(lines)
  if (rawTable >= 0) fail(rawTable, 'HTML table in the Markdown source')
  const html = []
  const lists = []
  let paragraph = []
  let blank = false
  const flushParagraph = () => {
    if (paragraph.length) html.push(`<p>${markdownCellHtml(paragraph.join('\n'))}</p>`)
    paragraph = []
  }
  const flushItem = () => {
    const list = lists.at(-1)
    if (list?.text.length) html.push(markdownCellHtml(list.text.join('\n')))
    if (list) list.text = []
  }
  const closeLists = depth => {
    while (lists.length > depth) {
      flushItem()
      html.push(`</li></${lists.pop().tag}>`)
    }
  }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const indent = line.match(/^[ \t]*/)[0]
    if (indent.includes('\t')) fail(index, 'tab indentation')
    if (!line.trim()) {
      flushParagraph()
      blank = true
      continue
    }
    const wasBlank = blank
    blank = false
    if (!lists.length && !paragraph.length && indent.length >= 4) fail(index, 'indented code block')
    const table = tableAt.get(index)
    if (table) {
      if (lists.length && indent.length >= lists.at(-1).content) fail(index, 'table inside a list item')
      flushParagraph()
      closeLists(0)
      html.push(markdownPipeTableToHtml(table))
      index += table.rows.length + 1
      continue
    }
    if (paragraph.length && isSetextUnderline(line)) fail(index, 'setext heading; headings must use #')
    if (isListItemHeading(line)) fail(index, 'heading inside a list item')
    const item = MARKDOWN_THEMATIC_BREAK.test(line) ? undefined : line.match(MARKDOWN_LIST_ITEM)
    if (item) {
      if ((item[3]?.length ?? 0) > 4) fail(index, 'list item content is indented code')
      const tag = /\d/.test(item[2]) ? 'ol' : 'ul'
      const marker = item[2].at(-1)
      const content = indent.length + item[2].length + (item[3]?.length ?? 1)
      flushParagraph()
      while (lists.length) {
        const list = lists.at(-1)
        if (indent.length >= list.content || (indent.length === list.indent && tag === list.tag)) break
        if (indent.length > list.indent) fail(index, 'ambiguous list item indentation')
        closeLists(lists.length - 1)
      }
      const list = lists.at(-1)
      if (list && indent.length === list.indent && tag === list.tag && marker !== list.marker) fail(index, 'list marker changes, which starts a new list')
      flushItem()
      if (list && indent.length === list.indent && tag === list.tag) {
        html.push('</li><li>')
        list.content = content
      } else {
        html.push(`<${tag}><li>`)
        lists.push({ indent: indent.length, content, tag, marker, text: [] })
      }
      lists.at(-1).text.push(item[4] ?? '')
      continue
    }
    if (lists.length && wasBlank) {
      while (lists.length && indent.length < lists.at(-1).content) closeLists(lists.length - 1)
    }
    if (lists.length) {
      const { content } = lists.at(-1)
      const inner = indent.length >= content ? line.slice(content) : line
      if ([MARKDOWN_ATX_HEADING, MARKDOWN_THEMATIC_BREAK, MARKDOWN_HTML_BLOCK].some(pattern => pattern.test(inner))) {
        if (inner !== line) fail(index, 'unsupported block inside a list item')
        closeLists(0)
      } else {
        lists.at(-1).text.push(line.trim())
        continue
      }
    }
    const heading = markdownHeading(line)
    if (heading) {
      flushParagraph()
      html.push(headingHtml(heading, markdownCellHtml(heading.text.trim())))
    } else if (MARKDOWN_THEMATIC_BREAK.test(line)) {
      flushParagraph()
      html.push('<hr>')
    } else if (MARKDOWN_HTML_BLOCK.test(line)) {
      fail(index, 'raw HTML block in the Markdown source')
    } else if (!paragraph.length && indent.length >= 4) {
      fail(index, 'indented code block')
    } else {
      paragraph.push(line.trim())
    }
  }
  flushParagraph()
  closeLists(0)
  return html.join('\n')
}

/** Parse the Markdown copy of Cohere's deprecations page; the section rules stay in parseCohereDeprecations. */
export function parseCohereDeprecationsMarkdown(markdown, sourceUrl = PROVIDERS.cohere.deprecationsUrl) {
  if (typeof markdown !== 'string' || !markdown.trim()) throw new Error('cohere deprecations page is empty')
  return parseCohereDeprecations(cohereMarkdownToHtml(markdown), sourceUrl)
}

const MAX_MODEL_PAGES = 20
const GOOGLE_MODEL_PAGE_SIZE = 1000

function parseModelsPage(body, provider) {
  let parsed
  try {
    parsed = typeof body === 'string' ? JSON.parse(body) : body
  } catch (error) {
    throw new Error(`${provider} models response is not valid JSON: ${error.message}`)
  }
  const rows = Array.isArray(parsed) ? parsed : parsed?.data
  if (!Array.isArray(rows)) throw new Error(`${provider} models response has no data array`)
  const ids = []
  const seen = new Set()
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !row.id.trim()) {
      throw new Error(`${provider} models response contains an entry without a model id`)
    }
    const id = row.id.trim()
    if (seen.has(id)) throw new Error(`${provider} models response contains duplicate model id ${id}`)
    seen.add(id)
    ids.push(id)
  }
  if (parsed && !Array.isArray(parsed) && parsed.has_more !== undefined && typeof parsed.has_more !== 'boolean') {
    throw new Error(`${provider} models response has a non-boolean has_more value`)
  }
  const lastId = parsed && !Array.isArray(parsed) ? parsed.last_id : undefined
  if (lastId !== undefined && lastId !== null && (typeof lastId !== 'string' || !lastId.trim())) {
    throw new Error(`${provider} models response has an invalid last_id value`)
  }
  return {
    ids,
    hasMore: parsed && !Array.isArray(parsed) ? parsed.has_more === true : false,
    lastId: typeof lastId === 'string' && lastId.trim() ? lastId.trim() : ids.at(-1),
  }
}

/** Parse the JSON response returned by a provider's models endpoint. */
export function parseModelsResponse(body, provider = 'provider') {
  return parseModelsPage(body, provider).ids
}

function parseMistralModelsResponse(body) {
  const ids = parseModelsResponse(body, 'mistral')
  const parsed = typeof body === 'string' ? JSON.parse(body) : body
  if (parsed?.object !== 'list' || !Array.isArray(parsed.data)) {
    throw new Error('mistral models response must be a list with a data array')
  }
  const models = parsed.data.map((row, index) => {
    const id = ids[index]
    if (!MODEL_ID_PATTERN.test(id)) throw new Error(`mistral models response contains an invalid model id: ${id}`)
    const aliases = row.aliases ?? []
    if (!Array.isArray(aliases) || aliases.some(alias => typeof alias !== 'string' || !MODEL_ID_PATTERN.test(alias))) {
      throw new Error(`mistral models response entry ${id} has invalid aliases`)
    }
    return { id, aliases: [...new Set(aliases)].filter(alias => alias !== id) }
  })
  identityIndex(models)
  return { ids, models }
}

function parseGoogleModelsPage(body) {
  let parsed
  try {
    parsed = typeof body === 'string' ? JSON.parse(body) : body
  } catch (error) {
    throw new Error(`google models response is not valid JSON: ${error.message}`)
  }
  const rows = parsed?.models
  if (!Array.isArray(rows)) throw new Error('google models response has no models array')
  const ids = []
  const seen = new Set()
  for (const row of rows) {
    if (!row || typeof row.name !== 'string' || !row.name.trim()) {
      throw new Error('google models response contains an entry without a model name')
    }
    const name = row.name.trim()
    if (!name.startsWith('models/')) {
      throw new Error(`google models response contains an invalid model resource name ${name}`)
    }
    const id = name.slice('models/'.length)
    if (!id) throw new Error('google models response contains an empty model id')
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  const nextPageToken = parsed?.nextPageToken
  if (nextPageToken !== undefined && (typeof nextPageToken !== 'string' || !nextPageToken.trim())) {
    throw new Error('google models response has an invalid nextPageToken value')
  }
  return { ids, nextPageToken }
}

/** Parse Google's models endpoint response and remove its resource prefix. */
export function parseGoogleModelsResponse(body) {
  return parseGoogleModelsPage(body).ids
}

export function parseCohereModelsResponse(body) {
  let parsed
  try {
    parsed = typeof body === 'string' ? JSON.parse(body) : body
  } catch (error) {
    throw new Error(`cohere models response is not valid JSON: ${error.message}`)
  }
  if (!Array.isArray(parsed?.models)) throw new Error('cohere models response has no models array')
  const ids = []
  const deprecatedIds = []
  for (const row of parsed.models) {
    const id = row?.name
    if (typeof id !== 'string' || !MODEL_ID_PATTERN.test(id)) throw new Error(`cohere models response contains an invalid model id: ${id}`)
    if (ids.includes(id)) throw new Error(`cohere models response contains duplicate model id ${id}`)
    if (row.is_deprecated !== undefined && typeof row.is_deprecated !== 'boolean') {
      throw new Error(`cohere models response entry ${id} has a non-boolean is_deprecated value`)
    }
    ids.push(id)
    if (row.is_deprecated === true) deprecatedIds.push(id)
  }
  const nextPageToken = parsed.next_page_token
  if (nextPageToken !== undefined && (typeof nextPageToken !== 'string' || !nextPageToken.trim())) {
    throw new Error('cohere models response has an invalid next_page_token value')
  }
  return { ids, deprecatedIds, nextPageToken }
}

export const parseOpenAIModels = body => parseModelsResponse(body, 'openai')
export const parseAnthropicModels = body => parseModelsResponse(body, 'anthropic')
export const parseGoogleModels = parseGoogleModelsResponse
export const parseGoogleModelsEndpoint = parseGoogleModelsResponse

function nextPageUrl(url, parameter, cursor) {
  const next = new URL(url)
  next.searchParams.set(parameter, cursor)
  return next.toString()
}

async function fetchPaginatedGoogleModels(config, headers, fetchImpl) {
  const ids = []
  const seenIds = new Set()
  const seenTokens = new Set()
  const firstPage = new URL(config.modelsUrl)
  firstPage.searchParams.delete('pageToken')
  if (!firstPage.searchParams.has('pageSize')) firstPage.searchParams.set('pageSize', String(GOOGLE_MODEL_PAGE_SIZE))
  let url = firstPage.toString()

  for (let page = 1; page <= MAX_MODEL_PAGES; page++) {
    const body = await fetchBody(url, headers, config.publisher, fetchImpl)
    const parsed = parseGoogleModelsPage(body)
    for (const id of parsed.ids) {
      if (seenIds.has(id)) continue
      seenIds.add(id)
      ids.push(id)
    }
    if (parsed.nextPageToken === undefined) return ids
    if (page === MAX_MODEL_PAGES) {
      throw new Error(`google models endpoint exceeded pagination cap of ${MAX_MODEL_PAGES} pages`)
    }
    if (seenTokens.has(parsed.nextPageToken)) {
      throw new Error('google models pagination token repeated')
    }
    seenTokens.add(parsed.nextPageToken)
    url = nextPageUrl(firstPage, 'pageToken', parsed.nextPageToken)
  }
  throw new Error('google models endpoint pagination failed')
}

async function fetchPaginatedModels(config, headers, fetchImpl) {
  const cursorParameter = config.publisher === 'openai' ? 'after' : 'after_id'
  const ids = []
  const seen = new Set()
  let url = config.modelsUrl
  let cursor
  for (let page = 1; page <= MAX_MODEL_PAGES; page++) {
    const body = await fetchBody(url, headers, config.publisher, fetchImpl)
    const parsed = parseModelsPage(body, config.publisher)
    for (const id of parsed.ids) {
      if (seen.has(id)) throw new Error(`${config.publisher} models response contains duplicate model id across pages: ${id}`)
      seen.add(id)
      ids.push(id)
    }
    if (!parsed.hasMore) return ids
    if (page === MAX_MODEL_PAGES) {
      throw new Error(`${config.publisher} models endpoint exceeded pagination cap of ${MAX_MODEL_PAGES} pages`)
    }
    if (!parsed.lastId) throw new Error(`${config.publisher} models response has_more is true without a last_id`)
    if (parsed.lastId === cursor) throw new Error(`${config.publisher} models pagination cursor did not advance`)
    cursor = parsed.lastId
    url = nextPageUrl(config.modelsUrl, cursorParameter, cursor)
  }
  throw new Error(`${config.publisher} models endpoint pagination failed`)
}

async function fetchPaginatedCohereModels(config, headers, fetchImpl) {
  const ids = new Set()
  const deprecatedIds = new Set()
  const seenTokens = new Set()
  const firstPage = new URL(config.modelsUrl)
  firstPage.searchParams.delete('page_token')
  if (!firstPage.searchParams.has('page_size')) firstPage.searchParams.set('page_size', '1000')
  let url = firstPage.toString()
  for (let page = 1; page <= MAX_MODEL_PAGES; page++) {
    const body = await fetchBody(url, headers, config.publisher, fetchImpl)
    const parsed = parseCohereModelsResponse(body)
    for (const id of parsed.ids) ids.add(id)
    for (const id of parsed.deprecatedIds) deprecatedIds.add(id)
    if (parsed.nextPageToken === undefined) return { ids: [...ids], deprecatedIds: [...deprecatedIds] }
    if (page === MAX_MODEL_PAGES) throw new Error(`cohere models endpoint exceeded pagination cap of ${MAX_MODEL_PAGES} pages`)
    if (seenTokens.has(parsed.nextPageToken)) throw new Error('cohere models pagination token repeated')
    seenTokens.add(parsed.nextPageToken)
    url = nextPageUrl(firstPage, 'page_token', parsed.nextPageToken)
  }
  throw new Error('cohere models endpoint pagination failed')
}

export const ANTHROPIC_LIFECYCLES = ['active', 'deprecated', 'retired']
export const ANTHROPIC_MODELS_PAGE_SIZE = 1000
const RFC3339_DATE_TIME = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/

function anthropicApiDate(value, id, field) {
  if (value === null) return undefined
  const match = typeof value === 'string' ? value.match(RFC3339_DATE_TIME) : null
  let time = Number.NaN
  try {
    if (match && assertIsoDate(match[1])) time = Date.parse(value)
  } catch {}
  if (Number.isNaN(time)) throw new Error(`anthropic models response entry ${id} has an unparseable ${field}: ${JSON.stringify(value)}`)
  return { date: new Date(time).toISOString().slice(0, 10), raw: value }
}

function anthropicModelLifecycle(row, id) {
  for (const field of ['lifecycle', 'deprecated_at', 'retires_at']) {
    if (!Object.hasOwn(row, field)) throw new Error(`anthropic models response entry ${id} has no ${field} field`)
  }
  if (!ANTHROPIC_LIFECYCLES.includes(row.lifecycle)) {
    throw new Error(`anthropic models response entry ${id} has an unrecognised lifecycle: ${JSON.stringify(row.lifecycle)}`)
  }
  const deprecated = anthropicApiDate(row.deprecated_at, id, 'deprecated_at')
  const retires = anthropicApiDate(row.retires_at, id, 'retires_at')
  if (row.lifecycle === 'active' && deprecated) {
    throw new Error(`anthropic models response entry ${id} is active but has deprecated_at ${row.deprecated_at}`)
  }
  if (row.lifecycle !== 'active' && !deprecated) throw new Error(`anthropic models response entry ${id} is ${row.lifecycle} without deprecated_at`)
  if (deprecated && retires && retires.date < deprecated.date) {
    throw new Error(`anthropic models response entry ${id} retires before it was deprecated: ${row.retires_at} < ${row.deprecated_at}`)
  }
  return { id, lifecycle: row.lifecycle, deprecated, retires }
}

/** Parse one page of the models API. A listing fault throws; a row whose lifecycle fields fail keeps its id and carries the error. */
export function parseAnthropicModelsPage(body) {
  const page = parseModelsPage(body, 'anthropic')
  const parsed = typeof body === 'string' ? JSON.parse(body) : body
  if (Array.isArray(parsed) || typeof parsed.has_more !== 'boolean') {
    throw new Error('anthropic models response must be an object with a data array and a boolean has_more')
  }
  const rows = parsed.data.map((row, index) => {
    const id = page.ids[index]
    if (!MODEL_ID_PATTERN.test(id)) throw new Error(`anthropic models response contains an invalid model id: ${id}`)
    try {
      return anthropicModelLifecycle(row, id)
    } catch (error) {
      return { id, lifecycle: row.lifecycle, error: error.message }
    }
  })
  return { ...page, rows }
}

/** Parse one page of the models API with lifecycle fields; any undocumented lifecycle shape throws. */
export function parseAnthropicModelsLifecyclePage(body) {
  const { rows, ...page } = parseAnthropicModelsPage(body)
  const failed = rows.find(row => row.error)
  if (failed) throw new Error(failed.error)
  return { ...page, models: rows }
}

/** Every listed id except an explicitly retired one feeds the merge; the lifecycle rows feed only the cross-check and drop out when any row fails. */
export function anthropicModelsResult(rows) {
  const failed = rows.filter(row => row.error)
  const more = failed.length > 1 ? ` (and ${failed.length - 1} more ${failed.length === 2 ? 'entry' : 'entries'})` : ''
  return {
    currentIds: rows.filter(row => row.lifecycle !== 'retired').map(row => row.id),
    models: failed.length ? undefined : rows,
    lifecycleFailure: failed.length ? `${failed[0].error}${more}` : undefined,
  }
}

/** The models API list URL that asks for every lifecycle stage, as the official SDKs encode the array. */
export function anthropicModelsListUrl(modelsUrl) {
  const url = new URL(modelsUrl)
  for (const name of ['lifecycle', 'lifecycle[]', 'limit', 'after_id', 'before_id']) url.searchParams.delete(name)
  for (const lifecycle of ANTHROPIC_LIFECYCLES) url.searchParams.append('lifecycle[]', lifecycle)
  url.searchParams.set('limit', String(ANTHROPIC_MODELS_PAGE_SIZE))
  return url.toString()
}

async function fetchAnthropicModels(config, headers, fetchImpl) {
  const firstPage = anthropicModelsListUrl(config.modelsUrl)
  const models = []
  const seen = new Set()
  let url = firstPage
  let cursor
  for (let page = 1; page <= MAX_MODEL_PAGES; page++) {
    const parsed = parseAnthropicModelsPage(await fetchBody(url, headers, config.publisher, fetchImpl))
    for (const model of parsed.rows) {
      if (seen.has(model.id)) throw new Error(`anthropic models response contains duplicate model id across pages: ${model.id}`)
      seen.add(model.id)
      models.push(model)
    }
    if (!parsed.hasMore) return models
    if (page === MAX_MODEL_PAGES) throw new Error(`anthropic models endpoint exceeded pagination cap of ${MAX_MODEL_PAGES} pages`)
    if (!parsed.lastId) throw new Error('anthropic models response has_more is true without a last_id')
    if (parsed.lastId === cursor) throw new Error('anthropic models pagination cursor did not advance')
    cursor = parsed.lastId
    url = nextPageUrl(firstPage, 'after_id', cursor)
  }
  throw new Error('anthropic models endpoint pagination failed')
}

/** Compare models API lifecycle rows with the deprecations page. The page is kept; disagreements are only reported. */
export function compareAnthropicLifecycle(deprecations, apiModels) {
  const counts = { active: 0, deprecated: 0, retired: 0 }
  const pageIndex = new Map()
  for (const record of deprecations) {
    for (const key of [record.id, ...(record.aliases ?? [])]) {
      if (!pageIndex.has(key)) pageIndex.set(key, record)
    }
  }
  const conflicts = []
  const apiIds = new Set(apiModels.map(model => model.id))
  for (const model of apiModels) {
    counts[model.lifecycle]++
    const base = { publisher: 'anthropic', via: 'models-api', id: model.id, lifecycle: model.lifecycle, deprecated: model.deprecated, retires: model.retires }
    const record = pageIndex.get(model.id)
    if (!record) {
      if (model.lifecycle !== 'active') conflicts.push({ ...base, field: 'uncovered' })
      continue
    }
    const state = anthropicPageStates.get(record)
    if (state && state !== model.lifecycle) conflicts.push({ ...base, field: 'lifecycle', page: { state } })
    if ((record.announced ?? null) !== (model.deprecated?.date ?? null)) conflicts.push({ ...base, field: 'deprecated', page: { announced: record.announced } })
    const pageRetirement = record.date_precision === 'tentative' && !(model.lifecycle === 'active' && model.retires) ? undefined : record.shutdown
    if ((pageRetirement ?? null) !== (model.retires?.date ?? null)) {
      conflicts.push({ ...base, field: 'retirement', page: { shutdown: record.shutdown, date_precision: record.date_precision } })
    }
  }
  for (const record of deprecations) {
    const state = anthropicPageStates.get(record)
    if (!['active', 'deprecated'].includes(state) || [record.id, ...(record.aliases ?? [])].some(id => apiIds.has(id))) continue
    conflicts.push({ publisher: 'anthropic', via: 'models-api', id: record.id, field: 'missing', page: { state } })
  }
  return { counts, conflicts }
}

const apiDateLabel = value => value ? value.raw : 'null'

/** One line for a publisher source conflict, as the semantic diff and the refresh notices print it. */
export function providerSourceConflictSummary(conflict) {
  if (conflict.reason === 'cross-check-failed') {
    return `${conflict.publisher} models API cross-check failed: ${conflict.message}; the deprecations page was used without it`
  }
  const label = `${conflict.publisher} models API ${conflict.id}`
  if (conflict.field === 'missing') return `${label}: ${conflict.page.state} on the deprecations page but not returned by the API; page kept`
  if (conflict.field === 'uncovered') {
    return `${label}: ${conflict.lifecycle} (deprecated_at ${apiDateLabel(conflict.deprecated)}, retires_at ${apiDateLabel(conflict.retires)}) but not on the deprecations page; API dates not applied`
  }
  let detail
  if (conflict.field === 'lifecycle') detail = `lifecycle ${conflict.lifecycle} on the API, ${conflict.page.state} on the deprecations page`
  else if (conflict.field === 'deprecated') detail = `deprecated_at ${apiDateLabel(conflict.deprecated)} on the API, deprecated ${conflict.page.announced ?? 'not set'} on the deprecations page`
  else {
    const page = conflict.page.shutdown === undefined ? 'not set' : `${conflict.page.shutdown}${conflict.page.date_precision ? ` (${conflict.page.date_precision})` : ''}`
    detail = `retires_at ${apiDateLabel(conflict.retires)} on the API, retirement ${page} on the deprecations page`
  }
  return `${label}: ${detail}; page kept`
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function identityIndex(models) {
  const index = new Map()
  for (const model of models) {
    for (const key of [model.id, ...(model.aliases ?? [])]) {
      if (!key) continue
      const previous = index.get(key)
      if (previous && previous !== model) throw new Error(`models have an ambiguous id or alias: ${key}`)
      index.set(key, model)
    }
  }
  return index
}

function replacementInput(model) {
  if (Array.isArray(model.replacement_options)) {
    return { tokens: [...model.replacement_options], note: model.replacement_note, mayPromote: false }
  }
  if (typeof model.replacement === 'string' && model.replacement.trim()) {
    const raw = model.replacement.trim()
    const parsed = MODEL_ID_PATTERN.test(raw)
      ? { replacement: raw }
      : extractReplacementFields(raw)
    return {
      tokens: parsed.replacement ? [parsed.replacement] : [...(parsed.replacement_options ?? [])],
      note: model.replacement_note ?? parsed.replacement_note,
      mayPromote: true,
    }
  }
  if (model.replacement_note !== undefined) return { tokens: [], note: model.replacement_note, mayPromote: false }
  return undefined
}

function routeReplacementFields(models) {
  const index = identityIndex(models)
  for (const model of models) {
    const input = replacementInput(model)
    if (!input) continue
    delete model.replacement
    delete model.replacement_options
    delete model.replacement_note
    const tokens = [...new Set(input.tokens)]
    if (tokens.length === 1 && input.mayPromote && index.has(tokens[0])) model.replacement = tokens[0]
    else if (tokens.length) model.replacement_options = tokens
    if (input.note) model.replacement_note = input.note
  }
}

/**
 * Merge source records into a committed feed without deleting any committed
 * entry. The endpoint argument is null when credentials were unavailable and
 * an empty array when the endpoint explicitly returned no models.
 */
export function mergeFeed(committed, { deprecations = [], currentIds = null, currentModels = [], generated, provider, notice = console.error }) {
  if (!committed || !Array.isArray(committed.models)) throw new Error('committed feed has no models array')
  const models = committed.models.map(clone)
  const committedEntries = committed.models.map((old, index) => ({ id: old.id, model: models[index] }))
  const committedIds = new Set(committed.models.map(model => model.id))
  const confirmed = new Set()
  const deprecationConfirmed = new Set()
  let index = identityIndex(models)

  const locate = id => index.get(id)
  const add = model => {
    models.push(model)
    index = identityIndex(models)
    return model
  }
  const datedSnapshot = id => provider.publisher === 'openai' && /-(?:19|20)\d{2}-\d{2}-\d{2}$/.test(id ?? '')
  const absorb = (target, other, aliases) => {
    if (target === other) return
    if (committedIds.has(other.id)) throw new Error(`deprecation alias for ${target.id} conflicts with canonical model id ${other.id}`)
    if (datedSnapshot(target.id) || datedSnapshot(other.id)) throw new Error(`deprecation rows would fold ${other.id} into ${target.id}, but an OpenAI dated snapshot is always its own entry`)
    aliases.add(other.id)
    for (const alias of other.aliases ?? []) aliases.add(alias)
    const metadata = new Set(['announced', 'shutdown', 'date_precision', 'replacement', 'replacement_options', 'replacement_note', 'source'])
    for (const [field, value] of Object.entries(other)) {
      if (field === 'id' || field === 'aliases' || metadata.has(field)) continue
      if (target[field] === undefined) {
        target[field] = clone(value)
      } else if (JSON.stringify(target[field]) !== JSON.stringify(value)) {
        throw new Error(`merge found conflicting fields while joining ${target.id} and ${other.id}`)
      }
    }
    const otherIndex = models.indexOf(other)
    if (otherIndex < 0) throw new Error(`merge could not locate model ${other.id} while joining aliases`)
    for (const entry of committedEntries) {
      if (entry.model === other) entry.model = target
    }
    models.splice(otherIndex, 1)
    index = identityIndex(models)
  }

  const lifecycleFields = ['announced', 'shutdown', 'date_precision', 'replacement', 'replacement_options', 'replacement_note']
  // Notes and option order are presentation; dates, precision, and replacement targets decide a conflict.
  const lifecycleKey = record => JSON.stringify([record.announced, record.shutdown, record.date_precision, record.replacement, [...(record.replacement_options ?? [])].sort()].map(value => value ?? null))
  const lifecycleApplied = new Map()
  const noteLifecycle = (model, record, indirect) => {
    const previous = lifecycleApplied.get(model)
    if (previous && (previous.indirect || indirect) && previous.key !== lifecycleKey(record)) {
      throw new Error(`deprecation rows give ${model.id} conflicting lifecycles via ${previous.recordId} and ${record.id}`)
    }
    lifecycleApplied.set(model, { key: lifecycleKey(record), indirect: indirect || previous?.indirect, recordId: record.id })
  }
  const familyAliasOf = (snapshot, alias) => datedSnapshot(snapshot) && snapshot.slice(0, -11) === alias
  const familyRows = new Map()
  for (const record of deprecations) {
    const alias = record.id?.slice(0, -11)
    if (!familyAliasOf(record.id, alias) || !(record.aliases ?? []).includes(alias)) continue
    if ([record.replacement, ...(record.replacement_options ?? [])].some(token => token === alias || familyAliasOf(token, alias))) {
      throw new Error(`deprecation row for ${record.id} names its family alias ${alias} as the replacement`)
    }
    familyRows.set(alias, [...(familyRows.get(alias) ?? []), record])
  }
  // A family alias shared by snapshot rows follows the earliest shutdown, or the newest snapshot when the lifecycles agree.
  const splitAliases = new Map()
  for (const [alias, rows] of familyRows) {
    if (rows.length < 2) continue
    const ids = rows.map(row => row.id).join(', ')
    if (!committedIds.has(alias) && deprecations.some(record => record.id === alias)) throw new Error(`deprecation rows for ${ids} share their family alias ${alias} beside its own row`)
    let owner = rows.reduce((newest, row) => row.id > newest.id ? row : newest)
    if (new Set(rows.map(lifecycleKey)).size > 1) {
      const first = rows.reduce((min, row) => row.shutdown < min ? row.shutdown : min, rows[0].shutdown)
      const earliest = rows.filter(row => row.shutdown === first)
      if (!first || earliest.length !== 1) throw new Error(`deprecation rows for ${ids} give their family alias ${alias} different lifecycles with no single earliest shutdown`)
      owner = earliest[0]
    }
    splitAliases.set(alias, { owner: owner.id, members: new Set(rows.map(row => row.id)) })
  }
  const anthropicApplied = new Map()
  // An uncommitted family alias's own row merges after its snapshot row, so row order cannot decide whether it is an alias.
  const mergeOrder = [...deprecations].sort((a, b) => Number(familyRows.has(a.id) && !committedIds.has(a.id)) - Number(familyRows.has(b.id) && !committedIds.has(b.id)))

  for (const record of mergeOrder) {
    let target = locate(record.id)
    if (!target) target = add({ id: record.id })
    if (target.id !== record.id && datedSnapshot(record.id)) {
      throw new Error(`deprecation row for OpenAI snapshot ${record.id} reaches ${target.id} through an alias, but a dated snapshot is always its own entry`)
    }

    const canonicalId = target.id
    const aliases = new Set(target.aliases ?? [])
    const familyAliases = []
    for (const alias of [record.id, ...(record.aliases ?? [])]) {
      if (!alias || alias === canonicalId) continue
      const split = splitAliases.get(alias)
      if (split?.members.has(record.id) && split.owner !== record.id) continue
      const owner = locate(alias)
      if (split?.owner === record.id && owner && owner !== target && split.members.has(owner.id)) {
        owner.aliases = owner.aliases.filter(value => value !== alias)
        if (!owner.aliases.length) delete owner.aliases
        notice(`notice: ${provider.publisher} alias ${alias} moved from ${owner.id} to ${target.id}`)
        aliases.add(alias)
        continue
      }
      if (owner && owner !== target && owner.id === alias && familyAliasOf(record.id, alias)) {
        familyAliases.push(owner)
        continue
      }
      if (committedIds.has(alias) || (owner && owner !== target && owner.id === alias)) {
        throw new Error(`deprecation alias ${alias} for ${canonicalId} conflicts with a canonical model id`)
      }
      if (owner && owner !== target && lifecycleApplied.has(owner) && lifecycleApplied.get(owner).key !== lifecycleKey(record)) {
        throw new Error(`deprecation row for ${record.id} would join ${owner.id} through alias ${alias} with a different lifecycle`)
      }
      if (owner && owner !== target) absorb(target, owner, aliases)
      aliases.add(alias)
    }
    const anthropicStatus = provider.publisher === 'anthropic'
      ? anthropicStatusStates.get(record)
      : undefined
    const anthropicPrior = anthropicApplied.get(target)
    if (anthropicStatus) {
      // Rows reaching one entry follow the parser's rules for a status row and an announcement naming the same id.
      if (anthropicPrior?.announcement) assertAnthropicStatusMatchesAnnouncement(record.id, anthropicStatus, record, anthropicPrior.announcement)
      else if (anthropicPrior && ['state', 'announced', 'shutdown', 'date_precision'].some(field => (field === 'state' ? anthropicStatus : record[field]) !== anthropicPrior[field])) {
        throw new Error(`anthropic model status rows give ${target.id} conflicting lifecycles via ${anthropicPrior.recordId} and ${record.id}`)
      } else if (!anthropicPrior) {
        anthropicApplied.set(target, { recordId: record.id, state: anthropicStatus, announced: record.announced, shutdown: record.shutdown, date_precision: record.date_precision })
        if (anthropicStatus === 'active') {
          for (const field of ['announced', 'shutdown', 'date_precision', 'replacement', 'replacement_options', 'replacement_note']) delete target[field]
          if (record.shutdown !== undefined) target.shutdown = record.shutdown
          if (record.date_precision !== undefined) target.date_precision = record.date_precision
        } else {
          for (const field of ['announced', 'shutdown', 'date_precision']) delete target[field]
          target.announced = record.announced
          if (record.shutdown !== undefined) target.shutdown = record.shutdown
        }
      }
      if (target.source === undefined && record.source !== undefined) target.source = record.source
      if (aliases.size) target.aliases = [...aliases].filter(alias => alias !== canonicalId)
      else delete target.aliases
      confirmed.add(target.id)
      deprecationConfirmed.add(target.id)
      index = identityIndex(models)
      continue
    }
    if (provider.publisher === 'anthropic') {
      if (anthropicPrior?.state) assertAnthropicStatusMatchesAnnouncement(anthropicPrior.recordId, anthropicPrior.state, anthropicPrior, record)
      anthropicApplied.set(target, { announcement: record })
    }
    for (const field of ['announced', 'shutdown', 'date_precision', 'replacement', 'replacement_options', 'replacement_note']) delete target[field]
    Object.assign(target, clone(record), { id: canonicalId })
    if (aliases.size) target.aliases = [...aliases].filter(alias => alias !== canonicalId)
    else delete target.aliases
    noteLifecycle(target, record, record.id !== target.id)
    confirmed.add(target.id)
    deprecationConfirmed.add(target.id)
    // An OpenAI row naming a snapshot and its undated family id dates both entries and joins neither.
    for (const family of familyAliases) {
      noteLifecycle(family, record, true)
      for (const field of lifecycleFields) delete family[field]
      for (const [field, value] of Object.entries(clone(record))) {
        if (field !== 'id' && field !== 'aliases') family[field] = value
      }
      confirmed.add(family.id)
      deprecationConfirmed.add(family.id)
    }
    index = identityIndex(models)
  }

  for (const model of currentModels) {
    let target = locate(model.id)
    if (!target) target = add({ id: model.id })
    const aliases = new Set(target.aliases ?? [])
    for (const alias of model.aliases ?? []) {
      if (alias === model.id) continue
      const owner = locate(alias)
      const aliasSource = provider.publisher === 'anthropic' || currentIds === null ? 'model page' : 'endpoint'
      if (committedIds.has(alias) || (owner && owner !== target && owner.id === alias)) {
        throw new Error(`${aliasSource} alias ${alias} for ${model.id} conflicts with a canonical model id`)
      }
      if (owner && owner !== target) {
        owner.aliases = owner.aliases.filter(value => value !== alias)
        if (!owner.aliases.length) delete owner.aliases
      }
      if (owner !== target) {
        notice(`notice: ${provider.publisher} alias ${alias} ${owner ? `moved from ${owner.id} to` : 'attached to'} ${target.id}`)
      }
      aliases.add(alias)
    }
    if (aliases.size) target.aliases = [...aliases]
    index = identityIndex(models)
  }

  if (currentIds !== null) {
    for (const id of currentIds) {
      let target = locate(id)
      if (!target) target = add({ id })
      if (!deprecationConfirmed.has(target.id)) {
        // Presence in the endpoint is affirmative current-model data. A
        // lifecycle record from the old feed is stale unless the page still
        // confirms it in this refresh.
        for (const field of ['announced', 'shutdown', 'date_precision', 'replacement', 'replacement_options', 'replacement_note']) delete target[field]
      }
      confirmed.add(target.id)
    }
  }

  // This is deliberately an assertion rather than a filter. A future change
  // that accidentally removes an old entry must fail before any output write.
  const finalIndex = identityIndex(models)
  for (const old of committedEntries) {
    if (finalIndex.get(old.id) !== old.model) {
      throw new Error(`merge would detach committed canonical model ${old.id}`)
    }
  }

  routeReplacementFields(models)

  const feed = {
    ...clone(committed),
    spec: 'model-eol/0.1',
    publisher: provider.publisher,
    generated: generated ?? new Date().toISOString(),
    source: provider.deprecationsUrl,
    models,
  }
  return {
    feed,
    unconfirmedIds: models.filter(model => committedIds.has(model.id) && !confirmed.has(model.id)).map(model => model.id),
  }
}

const fixtureNames = {
  models: [
    '{provider}-models.json',
    '{provider}-models-response.json',
    '{provider}-models-endpoint.json',
    '{provider}.models.json',
    '{provider}/models.json',
    '{provider}/models-response.json',
  ],
  deprecations: [
    '{provider}-deprecations.html',
    '{provider}-deprecations.htm',
    '{provider}-deprecations.md',
    '{provider}.deprecations.html',
    '{provider}/deprecations.html',
    '{provider}/deprecations.htm',
    '{provider}/deprecations.md',
  ],
  deprecationsPage: ['{provider}-deprecations-page.html'],
}

const asRecords = parse => (...args) => ({ records: parse(...args) })

// The HTML page parsers that pass on their live pages; Google's page is a script shell with no tables.
const DEPRECATIONS_PARSERS = {
  openai: { markdown: asRecords(parseOpenAIDeprecationsMarkdown), html: asRecords(parseOpenAIDeprecations) },
  anthropic: { markdown: asRecords(parseAnthropicDeprecations), html: asRecords(parseAnthropicDeprecationsHtml) },
  google: { markdown: asRecords(parseGoogleDeprecations) },
  mistral: { markdown: parseMistralDeprecationsMarkdown, html: parseMistralDeprecationsHtml },
  cohere: { markdown: asRecords(parseCohereDeprecationsMarkdown), html: asRecords(parseCohereDeprecations) },
}

/** The fixture path for an optional source, or undefined when the directory has none. */
function optionalFixture(dir, provider, kind) {
  for (const template of fixtureNames[kind] ?? []) {
    const candidate = path.join(path.resolve(dir), template.replace('{provider}', provider))
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  return undefined
}

export function findFixture(dir, provider, kind) {
  if (!dir) return undefined
  const root = path.resolve(dir)
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`fixtures directory does not exist: ${dir}`)
  }
  for (const template of fixtureNames[kind] ?? []) {
    const candidate = path.join(root, template.replace('{provider}', provider))
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  throw new Error(`missing ${provider} ${kind} fixture in ${dir}`)
}

function fetchBody(url, headers, provider, fetchImpl = globalThis.fetch) {
  return fetchBoundedBody(url, provider, fetchImpl, { headers })
}

/** Load and parse both source classes for one provider. */
export async function loadProviderSources(config, options = {}) {
  const { fixtures, env = process.env, fetchImpl = globalThis.fetch, notice = console.error } = options
  const strict = strictCrossChecks(env)
  let crossCheckFailure
  let currentIds = null
  let endpointAvailable = false
  let currentModels = []
  let deprecatedIds = []
  let anthropicLifecycle
  const useAnthropicModels = (rows, redact = message => message) => {
    const result = anthropicModelsResult(rows)
    currentIds = result.currentIds
    anthropicLifecycle = result.models
    if (result.lifecycleFailure === undefined) return
    if (strict) throw new Error(redact(result.lifecycleFailure))
    crossCheckFailure = redact(result.lifecycleFailure)
  }

  if (fixtures) {
    const modelFixture = findFixture(fixtures, config.publisher, 'models')
    const modelBody = fs.readFileSync(modelFixture, 'utf8')
    if (config.publisher === 'anthropic') {
      useAnthropicModels(parseAnthropicModelsPage(modelBody).rows)
    } else if (config.publisher === 'mistral') {
      const parsed = parseMistralModelsResponse(modelBody)
      currentIds = parsed.ids
      currentModels = parsed.models
    } else if (config.publisher === 'cohere') {
      const parsed = parseCohereModelsResponse(modelBody)
      currentIds = parsed.ids
      deprecatedIds = parsed.deprecatedIds
    } else {
      currentIds = config.publisher === 'google'
        ? parseGoogleModelsResponse(modelBody)
        : parseModelsResponse(modelBody, config.publisher)
    }
    endpointAvailable = true
    notice(`notice: ${config.publisher} models endpoint fixture: ${path.relative(process.cwd(), modelFixture)}`)
  } else {
    const keyEnvs = config.keyEnvs ?? [config.keyEnv]
    const keyEnv = keyEnvs.find(name => env[name])
    const key = keyEnv ? env[keyEnv] : undefined
    if (!key) {
      notice(`notice: ${keyEnvs.join(' or ')} is unset; skipping ${config.publisher} models endpoint and preserving committed entries`)
    } else {
      const headers = { ...config.headers }
      if (['openai', 'mistral', 'cohere'].includes(config.publisher)) headers.Authorization = `Bearer ${key}`
      if (config.publisher === 'anthropic') headers['x-api-key'] = key
      if (config.keyHeader) headers[config.keyHeader] = key
      if (config.publisher === 'mistral') {
        const body = await fetchBody(config.modelsUrl, headers, config.publisher, fetchImpl)
        const parsed = parseMistralModelsResponse(body)
        currentIds = parsed.ids
        currentModels = parsed.models
      } else if (config.publisher === 'google') {
        currentIds = await fetchPaginatedGoogleModels(config, headers, fetchImpl)
      } else if (config.publisher === 'cohere') {
        const parsed = await fetchPaginatedCohereModels(config, headers, fetchImpl)
        currentIds = parsed.ids
        deprecatedIds = parsed.deprecatedIds
      } else if (config.publisher === 'anthropic') {
        const redact = message => message.split(key).join('[redacted]')
        let rows
        try {
          rows = await fetchAnthropicModels(config, headers, fetchImpl)
        } catch (error) {
          throw new Error(redact(error.message))
        }
        useAnthropicModels(rows, redact)
      } else {
        currentIds = await fetchPaginatedModels(config, headers, fetchImpl)
      }
      endpointAvailable = true
    }
  }

  const parsers = DEPRECATIONS_PARSERS[config.publisher] ?? { markdown: body => ({ records: parseDeprecationsHtml(body, config.deprecationsUrl, config.publisher) }) }
  const parseOptions = { now: options.now }
  const readFixture = (file, what) => {
    notice(`notice: ${config.publisher} ${what} fixture: ${path.relative(process.cwd(), file)}`)
    return fs.readFileSync(file, 'utf8')
  }
  const markdownFixture = fixtures ? findFixture(fixtures, config.publisher, 'deprecations') : undefined
  const markdownUrl = config.deprecationsFetchUrl ?? config.deprecationsUrl
  let mistralMarkdownBody
  const markdown = {
    url: markdownFixture ?? markdownUrl,
    load: async () => {
      const body = markdownFixture ? readFixture(markdownFixture, 'deprecations') : await fetchBody(markdownUrl, {}, config.publisher, fetchImpl)
      if (config.publisher === 'mistral') mistralMarkdownBody = body
      return body
    },
    parse: body => parsers.markdown(body, config.deprecationsUrl, parseOptions),
  }
  const pageFixture = fixtures ? optionalFixture(fixtures, config.publisher, 'deprecationsPage') : undefined
  const pageUrl = parsers.html && (fixtures ? pageFixture : config.deprecationsPageUrl)
  const page = pageUrl && {
    url: pageUrl,
    load: async () => pageFixture ? readFixture(pageFixture, 'deprecations page') : fetchBody(pageUrl, {}, config.publisher, fetchImpl),
    parse: body => parsers.html(body, config.deprecationsUrl, parseOptions),
  }
  const representations = await readPageSource({ via: `${config.publisher} deprecations`, markdown, html: page, env, notice })
  const deprecations = representations.result.records
  const skipped = representations.result.skipped ?? []
  for (const row of skipped) {
    notice(`notice: ${config.publisher} skipped ${row.model} (version ${row.version || 'not listed'}): no API id`)
  }
  const datedIds = new Set(deprecations.filter(record => record.announced).flatMap(record => [record.id, ...(record.aliases ?? [])]))
  const undatedDeprecatedIds = deprecatedIds.filter(id => !datedIds.has(id))
  for (const id of undatedDeprecatedIds) {
    notice(`notice: ${config.publisher} models endpoint flags ${id} as deprecated without a dated announcement`)
  }
  if (config.publisher === 'anthropic') currentModels = await loadAnthropicModelPages(config, { fixtures, fetchImpl })
  if (config.publisher === 'mistral' && currentIds === null && representations.representation === 'markdown' && mistralMarkdownBody !== undefined) {
    const deprecatedModelIds = new Set(deprecations.flatMap(record => [record.id, ...(record.aliases ?? [])]))
    currentModels = parseMistralActiveModelsMarkdown(mistralMarkdownBody, deprecatedModelIds)
  }
  const sourceConflicts = [...representations.conflicts]
  if (crossCheckFailure) {
    notice(`warning: anthropic models API cross-check failed: ${crossCheckFailure}`)
    sourceConflicts.push({ via: 'models-api', publisher: config.publisher, reason: 'cross-check-failed', message: crossCheckFailure })
  }
  if (anthropicLifecycle) {
    const { counts, conflicts } = compareAnthropicLifecycle(deprecations, anthropicLifecycle)
    for (const conflict of conflicts) notice(`notice: ${providerSourceConflictSummary(conflict)}`)
    notice(`notice: anthropic models API lifecycle: ${counts.active} active, ${counts.deprecated} deprecated, ${counts.retired} retired; ${conflicts.length} conflicts with the deprecations page`)
    sourceConflicts.push(...conflicts)
  }
  return { currentIds, currentModels, endpointAvailable, deprecations, skipped, undatedDeprecatedIds, sourceConflicts }
}
