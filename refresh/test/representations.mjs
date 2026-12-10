#!/usr/bin/env node
// Offline tests for reading each page source from its Markdown copy with its HTML page as fallback and cross-check.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import strictAssert from 'node:assert/strict'
import { renderSemanticDiff } from '../diff.mjs'
import { AZURE_MODEL_RETIREMENT_SCHEDULE_URL, DISTRIBUTORS, VERTEX_MODEL_VERSIONS_MARKDOWN_URL, VERTEX_MODEL_VERSIONS_URL, loadDistributorSource } from '../distributors.mjs'
import { PROVIDERS, loadProviderSources, parseCohereDeprecationsMarkdown, parseMistralDeprecationsHtml } from '../providers.mjs'
import { readPageSource, representationConflictSummary, representationDifferences } from '../representations.mjs'

const fixtures = path.join(import.meta.dirname, 'fixture')
const refresh = path.join(import.meta.dirname, '..', 'refresh.mjs')
const read = name => fs.readFileSync(path.join(fixtures, name), 'utf8')
const mistralHeadings = read('mistral-models-headings.md')
const mistralPage = read('mistral-models-page.html')
const cohereMarkdown = read('cohere-deprecations.md')
const coherePage = read('cohere-deprecations-page.html')
const vertexMarkdown = read('vertex-model-versions.md')
const vertexPage = read('vertex-model-versions.html')
const warn = { MODEL_EOL_CROSS_CHECKS: 'warn' }
const strict = { MODEL_EOL_CROSS_CHECKS: 'strict' }
let failures = 0

const test = async (name, check) => {
  try {
    await check()
    console.log(`ok: ${name}`)
  } catch (error) {
    console.error(`FAIL: ${name}: ${error.message}`)
    failures++
  }
}

const record = (id, fields = {}) => ({ id, announced: '2026-01-01', shutdown: '2026-06-30', source: 'https://example.test/page', ...fields })
const representation = (url, outcome) => ({
  url,
  load: async () => {
    if (outcome instanceof Error) throw outcome
    return outcome
  },
  parse: body => {
    if (typeof body === 'string') throw new Error(body)
    return { records: body }
  },
})
const pages = (markdown, html) => ({
  via: 'example deprecations',
  markdown: representation('https://example.test/page.md', markdown),
  html: html === undefined ? undefined : representation('https://example.test/page', html),
})
const collect = () => {
  const notices = []
  return { notices, notice: message => notices.push(message) }
}

await test('both representations parse and agree: the Markdown result is used with no notice or conflict', async () => {
  const { notices, notice } = collect()
  const markdownRecords = [record('model-a', { replacement_note: 'Use model-b, it’s faster' })]
  const result = await readPageSource({ ...pages(markdownRecords, [record('model-a', { replacement_note: "Use model-b, it's faster" })]), env: warn, notice })
  strictAssert.equal(result.representation, 'markdown')
  strictAssert.equal(result.result.records, markdownRecords)
  strictAssert.deepEqual(result.conflicts, [])
  strictAssert.deepEqual(notices, [])
})

await test('the Markdown copy fails: the HTML result is used, with a warning and a fallback conflict', async () => {
  const { notices, notice } = collect()
  const htmlRecords = [record('model-a')]
  const result = await readPageSource({ ...pages('no recognised tables', htmlRecords), env: warn, notice })
  strictAssert.equal(result.representation, 'html')
  strictAssert.equal(result.result.records, htmlRecords)
  strictAssert.deepEqual(result.conflicts, [{ via: 'example deprecations', source: 'representation', reason: 'fallback', markdownUrl: 'https://example.test/page.md', htmlUrl: 'https://example.test/page', markdownError: 'no recognised tables' }])
  strictAssert.deepEqual(notices, ['warning: example deprecations Markdown copy failed (no recognised tables); the HTML page https://example.test/page was used instead'])
})

await test('a failed fetch counts as a failed representation, so a 404 Markdown copy also falls back', async () => {
  const result = await readPageSource({ ...pages(new Error('HTTP 404'), [record('model-a')]), env: {}, notice: () => {} })
  strictAssert.equal(result.representation, 'html')
  strictAssert.equal(result.conflicts[0].markdownError, 'HTTP 404')
})

await test('both representations fail: the error names both URLs and both errors', async () => {
  await strictAssert.rejects(readPageSource({ ...pages('markdown is broken', new Error('HTTP 503')), env: warn, notice: () => {} }), {
    message: 'example deprecations failed in both representations: Markdown copy https://example.test/page.md: markdown is broken; HTML page https://example.test/page: HTTP 503',
  })
})

await test('without an HTML page the Markdown error is thrown unchanged', async () => {
  const error = new Error('markdown is broken')
  error.exitCode = 4
  await strictAssert.rejects(readPageSource({ ...pages(error), env: strict, notice: () => {} }), thrown => thrown === error)
})

await test('both parse but disagree: a disagreement conflict that keeps the Markdown copy, naming the records', async () => {
  const { notices, notice } = collect()
  const markdownRecords = [record('model-a'), record('model-b', { replacement: 'model-c' })]
  const htmlRecords = [record('model-a', { shutdown: '2026-07-31' }), record('model-b', { replacement: 'model-d' }), record('model-e')]
  const result = await readPageSource({ ...pages(markdownRecords, htmlRecords), env: warn, notice })
  strictAssert.equal(result.representation, 'markdown')
  strictAssert.equal(result.result.records, markdownRecords)
  strictAssert.equal(result.conflicts[0].reason, 'disagreement')
  strictAssert.equal(result.conflicts[0].differences.length, 5)
  strictAssert.deepEqual(notices, ['warning: example deprecations Markdown copy and HTML page disagree: 3 records differ (model-a, model-b, model-e); Markdown copy kept'])
})

await test('strict mode refuses a fallback, a disagreement, and a failed HTML page', async () => {
  await strictAssert.rejects(readPageSource({ ...pages('no recognised tables', [record('model-a')]), env: strict, notice: () => {} }), /Markdown copy failed \(no recognised tables\); the HTML page https:\/\/example\.test\/page was used instead; MODEL_EOL_CROSS_CHECKS=strict refuses it$/)
  await strictAssert.rejects(readPageSource({ ...pages([record('model-a')], [record('model-a', { announced: '2026-02-01' })]), env: strict, notice: () => {} }), error => error.message.includes('disagree: 1 record differs') && error.message.includes('\n  Markdown only: {"id":"model-a","announced":"2026-01-01"'))
  await strictAssert.rejects(readPageSource({ ...pages([record('model-a')], new Error('HTTP 500')), env: strict, notice: () => {} }), /HTML page failed \(HTTP 500\); the Markdown copy was used, and no fallback is available until the HTML page parses; MODEL_EOL_CROSS_CHECKS=strict refuses it/)
  const { notices, notice } = collect()
  const lenient = await readPageSource({ ...pages([record('model-a')], new Error('HTTP 500')), env: {}, notice })
  strictAssert.equal(lenient.conflicts[0].reason, 'html-failed')
  strictAssert.equal(notices.length, 1)
})

await test('a strict disagreement lists at most 20 differing records and counts the rest', async () => {
  const many = Array.from({ length: 15 }, (_, index) => record(`model-${index}`))
  const moved = many.map(item => ({ ...item, shutdown: '2027-01-01' }))
  await strictAssert.rejects(readPageSource({ ...pages(many, moved), env: strict, notice: () => {} }), error =>
    error.message.split('\n').length === 22 && error.message.endsWith('\n  ... and 10 more') && error.message.includes('15 records differ (model-0, model-1, model-2, model-3, model-4, ...)'))
})

await test('the comparison covers ids, dates, precision, status, aliases, and replacement ids, never prose or order', () => {
  strictAssert.deepEqual(representationDifferences(
    [record('a', { aliases: ['x', 'y'], replacement_options: ['b', 'c'], replacement_note: 'one', source: 'https://one.test' }), record('d')],
    [record('d'), record('a', { aliases: ['y', 'x'], replacement_options: ['c', 'b'], replacement_note: 'two', source: 'https://two.test' })],
  ), [])
  for (const [field, value] of [['id', 'z'], ['announced', '2025-01-01'], ['shutdown', '2027-01-01'], ['date_precision', 'earliest'], ['status', 'retired'], ['aliases', ['x']], ['replacement', 'b'], ['replacement_options', ['b']], ['version', '2'], ['section', 'Other'], ['vertexId', 'v']]) {
    strictAssert.equal(representationDifferences([record('a')], [record('a', { [field]: value })]).length, 2, field)
  }
  strictAssert.deepEqual(representationDifferences([record('a'), record('a')], [record('a')]), ['Markdown only: {"id":"a","announced":"2026-01-01","shutdown":"2026-06-30"}'])
})

const mistralFetch = ({ markdown = mistralHeadings, page = mistralPage, requests = [] } = {}) => async url => {
  requests.push(url)
  if (url === PROVIDERS.mistral.deprecationsFetchUrl) return markdown instanceof Response ? markdown : new Response(markdown)
  if (url === PROVIDERS.mistral.deprecationsPageUrl) return page instanceof Response ? page : new Response(page)
  throw new Error(`unexpected request ${url}`)
}

await test('Mistral with the live headings-only Markdown copy falls back to the HTML page table', async () => {
  const { notices, notice } = collect()
  const requests = []
  const sources = await loadProviderSources(PROVIDERS.mistral, { env: {}, notice, fetchImpl: mistralFetch({ requests }) })
  strictAssert.deepEqual(requests, [PROVIDERS.mistral.deprecationsFetchUrl, PROVIDERS.mistral.deprecationsPageUrl])
  strictAssert.deepEqual(sources.deprecations, parseMistralDeprecationsHtml(mistralPage).records)
  strictAssert.ok(sources.deprecations.some(record => record.id === 'codestral-2508'))
  strictAssert.deepEqual(sources.sourceConflicts.map(conflict => conflict.reason), ['fallback'])
  strictAssert.match(sources.sourceConflicts[0].markdownError, /no recognised model tables with data rows/)
  strictAssert.ok(notices.some(message => message.startsWith('warning: mistral deprecations Markdown copy failed (mistral deprecations page has no recognised model tables with data rows); the HTML page https://docs.mistral.ai/models was used instead')))
  strictAssert.ok(notices.some(message => message === 'notice: mistral skipped Voxtral Mini (version 25.07): no API id'))
  const diff = renderSemanticDiff({ models: [] }, { models: [] }, { sourceConflicts: sources.sourceConflicts })
  strictAssert.ok(diff.includes(`- ${representationConflictSummary(sources.sourceConflicts[0])}`))
})

await test('Mistral in strict mode refuses the fallback, and a missing page fails with both errors', async () => {
  await strictAssert.rejects(loadProviderSources(PROVIDERS.mistral, { env: strict, notice: () => {}, fetchImpl: mistralFetch() }), /mistral deprecations Markdown copy failed .*MODEL_EOL_CROSS_CHECKS=strict refuses it/)
  await strictAssert.rejects(loadProviderSources(PROVIDERS.mistral, { env: {}, notice: () => {}, fetchImpl: mistralFetch({ page: new Response('gone', { status: 404 }) }) }), error =>
    error.message.startsWith('mistral deprecations failed in both representations: Markdown copy https://docs.mistral.ai/models.md: mistral deprecations page has no recognised model tables with data rows; HTML page https://docs.mistral.ai/models: ')
      && error.message.includes('404'))
})

const cohereFetch = page => async url => new Response(url === PROVIDERS.cohere.deprecationsPageUrl ? page : cohereMarkdown)

await test('Cohere pages that disagree on a date report a conflict, keep the Markdown records, and fail strict mode', async () => {
  const moved = coherePage.split('2025-04-30').join('2025-05-31')
  strictAssert.notEqual(moved, coherePage)
  const sources = await loadProviderSources(PROVIDERS.cohere, { env: {}, notice: () => {}, fetchImpl: cohereFetch(moved) })
  strictAssert.deepEqual(sources.deprecations, parseCohereDeprecationsMarkdown(cohereMarkdown))
  strictAssert.equal(sources.sourceConflicts[0].reason, 'disagreement')
  strictAssert.ok(sources.sourceConflicts[0].differences.some(line => line.startsWith('HTML only:') && line.includes('2025-05-31')))
  await strictAssert.rejects(loadProviderSources(PROVIDERS.cohere, { env: strict, notice: () => {}, fetchImpl: cohereFetch(moved) }), /cohere deprecations Markdown copy and HTML page disagree: .*MODEL_EOL_CROSS_CHECKS=strict refuses it\n {2}(?:Markdown|HTML) only: /)
  const agreeing = await loadProviderSources(PROVIDERS.cohere, { env: strict, notice: () => {}, fetchImpl: cohereFetch(coherePage) })
  strictAssert.deepEqual(agreeing.sourceConflicts, [])
})

await test('Vertex falls back to its HTML page, conflicts on disagreement, and Bedrock fetches no extra page', async () => {
  const vertexFetch = (markdown, page) => async url => new Response(String(url) === VERTEX_MODEL_VERSIONS_URL ? page : markdown)
  const fallback = await loadDistributorSource('vertex-ai', { env: {}, notice: () => {}, fetchImpl: vertexFetch('# Model versions\n\nNo tables today.\n', vertexPage) })
  strictAssert.ok(fallback.records.length > 0)
  strictAssert.deepEqual(fallback.conflicts.map(conflict => [conflict.via, conflict.reason]), [['vertex-ai lifecycle', 'fallback']])
  await strictAssert.rejects(loadDistributorSource('vertex-ai', { env: strict, notice: () => {}, fetchImpl: vertexFetch('# Model versions\n\nNo tables today.\n', vertexPage) }), /vertex-ai lifecycle Markdown copy failed/)
  const datedPage = vertexPage.split('2026').join('2031')
  const disagreeing = await loadDistributorSource('vertex-ai', { env: {}, notice: () => {}, fetchImpl: vertexFetch(vertexMarkdown, datedPage) })
  strictAssert.deepEqual(disagreeing.conflicts.map(conflict => conflict.reason), ['disagreement'])
  strictAssert.equal(DISTRIBUTORS['vertex-ai'].pageUrl, VERTEX_MODEL_VERSIONS_URL)
  strictAssert.notEqual(DISTRIBUTORS['vertex-ai'].sourceFetchUrl, VERTEX_MODEL_VERSIONS_URL)
  strictAssert.equal(VERTEX_MODEL_VERSIONS_MARKDOWN_URL, DISTRIBUTORS['vertex-ai'].sourceFetchUrl)
  strictAssert.equal(DISTRIBUTORS['aws-bedrock'].pageUrl, undefined)
  strictAssert.equal(PROVIDERS.google.deprecationsPageUrl, undefined)
})

await test('Azure reads its HTML page without the Markdown Accept header, falls back to it, and conflicts on disagreement', async () => {
  const now = new Date('2026-11-30T12:00:00Z')
  const markdown = read('azure-replacement-footnote.md')
  const page = read('azure-replacement-footnote.html')
  const azureFetch = (markdownBody, pageBody) => async (url, init = {}) => {
    strictAssert.equal(String(url), AZURE_MODEL_RETIREMENT_SCHEDULE_URL)
    return new Response(new Headers(init.headers).get('accept') === 'text/markdown' ? markdownBody : pageBody)
  }
  const agreeing = await loadDistributorSource('azure-ai-foundry', { env: strict, now, notice: () => {}, fetchImpl: azureFetch(markdown, page) })
  strictAssert.ok(agreeing.records.length > 0)
  strictAssert.deepEqual(agreeing.conflicts.filter(conflict => conflict.via === 'azure-ai-foundry lifecycle'), [])
  const fallback = await loadDistributorSource('azure-ai-foundry', { env: warn, now, notice: () => {}, fetchImpl: azureFetch('# Model retirement schedule\n\nNo tables today.\n', page) })
  strictAssert.deepEqual(fallback.records, agreeing.records)
  strictAssert.deepEqual(fallback.conflicts.filter(conflict => conflict.via === 'azure-ai-foundry lifecycle').map(conflict => conflict.reason), ['fallback'])
  const moved = page.split('2026-11-17').join('2026-12-17')
  strictAssert.notEqual(moved, page)
  const disagreeing = await loadDistributorSource('azure-ai-foundry', { env: warn, now, notice: () => {}, fetchImpl: azureFetch(markdown, moved) })
  strictAssert.deepEqual(disagreeing.records, agreeing.records)
  strictAssert.deepEqual(disagreeing.conflicts.filter(conflict => conflict.via === 'azure-ai-foundry lifecycle').map(conflict => conflict.reason), ['disagreement'])
})

await test('the CLI reports a fallback in the diff, fails it under strict cross-checks, and fails when both break', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-eol-representations-'))
  try {
    fs.copyFileSync(path.join(fixtures, 'mistral-models.json'), path.join(dir, 'mistral-models.json'))
    fs.writeFileSync(path.join(dir, 'mistral-deprecations.md'), mistralHeadings)
    fs.writeFileSync(path.join(dir, 'mistral-deprecations-page.html'), mistralPage)
    const run = env => spawnSync(process.execPath, [refresh, '--provider', 'mistral', '--check', '--fixtures', dir], { encoding: 'utf8', env: { ...process.env, MODEL_EOL_CROSS_CHECKS: '', ...env } })
    const lenient = run({})
    strictAssert.ok([0, 3].includes(lenient.status), lenient.stderr)
    strictAssert.match(lenient.stdout, /- mistral deprecations Markdown copy failed \(mistral deprecations page has no recognised model tables with data rows\); the HTML page .*mistral-deprecations-page\.html was used instead/)
    strictAssert.match(lenient.stderr, /notice: mistral deprecations page fixture: /)
    const refused = run(strict)
    strictAssert.equal(refused.status, 1)
    strictAssert.match(refused.stderr, /- mistral: mistral deprecations Markdown copy failed .*MODEL_EOL_CROSS_CHECKS=strict refuses it/)
    fs.writeFileSync(path.join(dir, 'mistral-deprecations-page.html'), '<!doctype html><p>No tables.</p>')
    const broken = run({})
    strictAssert.equal(broken.status, 1)
    strictAssert.match(broken.stderr, /- mistral: mistral deprecations failed in both representations: Markdown copy .*: mistral deprecations page has no recognised model tables with data rows; HTML page .*: mistral models page has no recognised deprecated models table with data rows/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('one-sided dateless active records emit a notice without failing strict mode, while dated or non-active differences still fail', async () => {
  const { notices, notice } = collect()
  const base = [{ vertexId: 'gemini-2.5-pro', shutdown: '2026-12-01' }]
  const htmlOnlyNew = [...base, { vertexId: 'gemini-nano-banana-3' }]
  const result = await readPageSource({ ...pages(base, htmlOnlyNew), env: strict, notice })
  strictAssert.equal(result.representation, 'markdown')
  strictAssert.deepEqual(result.conflicts, [])
  strictAssert.deepEqual(notices, ['notice: example deprecations Markdown copy and HTML page differ on 1 dateless active record (gemini-nano-banana-3); Markdown copy kept'])

  const azureBase = [{ azureId: 'openai/gpt-4o', version: '2024-08-06', lifecycle: 'GA', shutdown: '2026-10-01' }]
  const azureExtra = [...azureBase, { azureId: 'openai/gpt-new', version: '1', lifecycle: 'GA' }]
  const azureNotices = collect()
  const azureResult = await readPageSource({ ...pages(azureExtra, azureBase), env: strict, notice: azureNotices.notice })
  strictAssert.deepEqual(azureResult.conflicts, [])
  strictAssert.deepEqual(azureNotices.notices, ['notice: example deprecations Markdown copy and HTML page differ on 1 dateless active record (openai/gpt-new version 1); Markdown copy kept'])

  // A model present on both sides where only one side has a date is a real disagreement, not dateless sync lag.
  await strictAssert.rejects(
    readPageSource({ ...pages(base, [{ vertexId: 'gemini-2.5-pro' }]), env: strict, notice: () => {} }),
    /disagree: 1 record differs \(gemini-2\.5-pro\).*MODEL_EOL_CROSS_CHECKS=strict refuses it/s
  )
  // A one-sided record with a date, non-active status/lifecycle, or replacement still fails strict mode.
  for (const extra of [
    { vertexId: 'gemini-dated', shutdown: '2027-06-01' },
    { id: 'model-dep', status: 'deprecated' },
    { azureId: 'openai/gpt-dep', version: '1', lifecycle: 'Deprecated' },
    { id: 'model-rep', replacement: 'model-next' },
  ]) {
    await strictAssert.rejects(
      readPageSource({ ...pages(base, [...base, extra]), env: strict, notice: () => {} }),
      /disagree: 1 record differs.*MODEL_EOL_CROSS_CHECKS=strict refuses it/s,
      JSON.stringify(extra)
    )
  }

  // Mixed differences still report the real conflict and emit the notice for the dateless lag.
  const mixedNotices = collect()
  const mixed = await readPageSource({
    ...pages(base, [{ vertexId: 'gemini-2.5-pro', shutdown: '2027-01-01' }, { vertexId: 'gemini-nano-banana-3' }]),
    env: warn,
    notice: mixedNotices.notice,
  })
  strictAssert.equal(mixed.conflicts.length, 1)
  strictAssert.equal(mixed.conflicts[0].differences.length, 2)
  strictAssert.ok(mixedNotices.notices.some(line => line.includes('1 dateless active record (gemini-nano-banana-3)')))
  strictAssert.ok(mixedNotices.notices.some(line => line.includes('warning: example deprecations Markdown copy and HTML page disagree: 1 record differs (gemini-2.5-pro)')))
})

if (failures) {
  console.error(`${failures} representation test(s) failed`)
  process.exit(1)
}
