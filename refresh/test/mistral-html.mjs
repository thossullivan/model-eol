#!/usr/bin/env node
// Offline tests for the Mistral parser reading the deprecated-models table of the HTML models page.
import fs from 'node:fs'
import path from 'node:path'
import strictAssert from 'node:assert/strict'
import { PROVIDERS, parseMistralDeprecationsHtml, parseMistralDeprecationsMarkdown } from '../providers.mjs'

const fixtures = path.join(import.meta.dirname, 'fixture')
const page = fs.readFileSync(path.join(fixtures, 'mistral-models-page.html'), 'utf8')
const tableStart = page.indexOf('<table')
const tableEnd = page.indexOf('</table>') + '</table>'.length
const table = page.slice(tableStart, tableEnd)
const rowsOf = html => [...html.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/g)].map(match => match[0])
const [headerRow, ...bodyRows] = rowsOf(table)
const rowFor = model => bodyRows.find(row => row.includes(`>${model}</p>`))
const withRows = rows => page.slice(0, tableStart) + table.slice(0, table.indexOf('<tbody>') + 7) + rows.join('') + table.slice(table.indexOf('</tbody>')) + page.slice(tableEnd)
const withHeader = header => page.slice(0, tableStart) + table.split(headerRow).join(header) + page.slice(tableEnd)
const td = html => `<td class="content-center">${html}</td>`
const chip = id => `<span class="text-body-small font-code" data-code-inline="true"><span class="truncate">${id}</span></span>`
const row = (model, api, deprecation = 'Nov 30, 2026', retirement = 'Dec 31, 2026', alternative = '<p>-</p>') =>
  `<tr>${td(`<a href="/models/x"><p>${model}</p></a>`)}${td(chip('1.0'))}${td(`<span class="min-w-0">${api}</span>`)}${td(`<p>${deprecation}</p>`)}${td(`<p>${retirement}</p>`)}${td(alternative)}</tr>`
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

const parsed = parseMistralDeprecationsHtml(page)
const byId = new Map(parsed.records.map(record => [record.id, record]))

await test('the live capture yields one record per API id, in the Markdown parser record shape', () => {
  strictAssert.deepEqual(parsed.records.map(record => record.id), [
    'codestral-2508', 'mistral-large-2512', 'labs-leanstral-1-5', 'zai-glm-5-2', 'open-mistral-nemo-2407', 'devstral-2512',
    'voxtral-mini-2507', 'ministral-3b-2410', 'magistral-medium-2507', 'open-codestral-mamba',
  ])
  strictAssert.deepEqual(byId.get('codestral-2508'), { id: 'codestral-2508', announced: '2026-11-30', shutdown: '2026-12-31', source: PROVIDERS.mistral.deprecationsUrl })
  strictAssert.deepEqual(byId.get('mistral-large-2512'), { id: 'mistral-large-2512', announced: '2026-10-31', shutdown: '2027-04-30', source: PROVIDERS.mistral.deprecationsUrl, replacement_note: 'Mistral lists Mistral Large 4 as the alternative' })
  const markdownKeys = Object.keys(parseMistralDeprecationsMarkdown(fs.readFileSync(path.join(fixtures, 'mistral-deprecations.md'), 'utf8'), undefined, { now: new Date('2026-11-17T00:00:00Z') }).records[0])
  strictAssert.ok(parsed.records.every(record => Object.keys(record).every(key => markdownKeys.includes(key) || key === 'replacement_note')))
})

await test('alias chips after the first id never become records, aliases, or shutdown targets', () => {
  for (const alias of ['codestral-latest', 'devstral-latest', 'devstral-medium-latest', 'glm-5-2', 'open-mistral-nemo']) strictAssert.equal(byId.has(alias), false, alias)
  strictAssert.ok(parsed.records.every(record => record.aliases === undefined))
})

await test('rows without an API id are skipped with their model and version, and dashes mean none', () => {
  strictAssert.deepEqual(parsed.skipped, [
    { model: 'Voxtral Mini', version: '25.07' },
    { model: 'Mathstral 7B', version: '0.1' },
    { model: 'Mistral Next', version: '' },
  ])
  strictAssert.equal(byId.get('labs-leanstral-1-5').replacement_note, undefined)
  strictAssert.equal(byId.get('codestral-2508').replacement_note, undefined)
})

await test('script, template, and comment contents are not read, so the embedded app data cannot supply dates', () => {
  const decoy = `<table><thead><tr><th>Model</th><th>Version</th><th>API</th><th>Deprecation</th><th>Retirement</th><th>Alternative</th></tr></thead><tbody>${row('Decoy', chip('decoy-2501'))}</tbody></table>`
  const rsc = '<script>self.__next_f.push([1,"{\\"slug\\":\\"codestral-25-08\\",\\"deprecatedAt\\":\\"2026-01-01T00:00:00.000Z\\",\\"retiredAt\\":\\"2026-02-01T00:00:00.000Z\\"}"])</script>'
  const hidden = page.split('</body>').join(`<script>document.write('<h2>Deprecated</h2>${decoy}')</script><template>${decoy}</template><!-- ${decoy} -->${rsc}</body>`)
  const result = parseMistralDeprecationsHtml(hidden)
  strictAssert.equal(result.records.some(record => record.id === 'decoy-2501'), false)
  strictAssert.equal(result.records.find(record => record.id === 'codestral-2508').announced, '2026-11-30')
})

await test('the API cell reads ids from separate chip elements, including <code> chips', () => {
  const result = parseMistralDeprecationsHtml(withRows([row('Code chips', '<code>model-a-2501</code> <code>model-a-latest</code>')]))
  strictAssert.deepEqual(result.records.map(record => record.id), ['model-a-2501'])
})

await test('API cell text outside a chip, an invalid chip, a nested chip, or a leading -latest alias fails closed', () => {
  const refuse = (api, pattern) => strictAssert.throws(() => parseMistralDeprecationsHtml(withRows([row('Broken', api)])), pattern)
  refuse('<p>model-a-2501</p>', /API text outside an id chip: model-a-2501/)
  refuse(`${chip('model-a-2501')} or later`, /API text outside an id chip: or later/)
  refuse(chip('model a 2501'), /invalid-model-id: model a 2501/)
  refuse(chip(''), /invalid-model-id: \(empty\)/)
  refuse(`<span data-code-inline="true">${chip('model-a-2501')}</span>`, /nested API id chip/)
  refuse('<code>model-a-2501', /unclosed API id chip/)
  refuse(`${chip('model-latest')}${chip('model-2501')}`, /lists a -latest alias as its model id/)
})

await test('a chip after the model id is accepted only as a -latest alias, the id without a vendor prefix, or the id without its snapshot', () => {
  const ids = api => parseMistralDeprecationsHtml(withRows([row('Chips', api)])).records.map(record => record.id)
  strictAssert.deepEqual(ids(`${chip('devstral-2512')}${chip('devstral-latest')}${chip('devstral-medium-latest')}`), ['devstral-2512'])
  strictAssert.deepEqual(ids(`${chip('labs-devstral-small-2512')}${chip('devstral-small-latest')}`), ['labs-devstral-small-2512'])
  strictAssert.deepEqual(ids(`${chip('zai-glm-5-2')}${chip('glm-5-2')}`), ['zai-glm-5-2'])
  strictAssert.deepEqual(ids(`${chip('open-mistral-nemo-2407')}${chip('open-mistral-nemo')}`), ['open-mistral-nemo-2407'])
  const refuse = (api, pattern) => strictAssert.throws(() => parseMistralDeprecationsHtml(withRows([row('Chips', api)])), pattern)
  refuse('<code>mistral-small-2501</code><code>mistral-small-2503</code>', /row mistral-small-2501 lists mistral-small-2503, which is not a -latest alias/)
  refuse('<code>glm-5-2</code><code>zai-glm-5-2</code>', /row glm-5-2 lists zai-glm-5-2, which is not/)
  refuse('<code>mistral-tiny</code><code>open-mistral-7b</code>', /row mistral-tiny lists open-mistral-7b, which is not/)
  refuse(`${chip('open-mistral-nemo')}${chip('open-mistral-nemo-2407')}`, /row open-mistral-nemo lists open-mistral-nemo-2407, which is not/)
  refuse(`${chip('zai-glm-5-2')}${chip('glm-5-2')}${chip('glm-5-3')}`, /lists glm-5-3, which is not/)
  refuse(`${chip('open-mistral-nemo-2407')}${chip('open-mistral')}`, /lists open-mistral, which is not/)
})

await test('a changed header, an extra Status column, or a lifecycle table under another heading fails closed', () => {
  strictAssert.throws(() => parseMistralDeprecationsHtml(withHeader(headerRow.split('>Alternative<').join('>Replacement<'))), /unrecognised or ambiguous header: model \| version \| api \| deprecation \| retirement \| replacement/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(withHeader(headerRow.split('</tr>').join('<th><p>Status</p></th></tr>'))), /unrecognised or ambiguous header/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(page.split('Deprecated &amp; retired models').join('Model catalog')), /not under a deprecated or retired models heading: Model catalog/)
  const unrelated = page.split('</body>').join('<table><tr><th>Region</th><th>Endpoint</th></tr><tr><td>eu</td><td>x</td></tr></table></body>')
  strictAssert.equal(parseMistralDeprecationsHtml(unrelated).records.length, parsed.records.length)
})

await test('invalid dates, shutdown before announcement, merged or missing cells fail closed', () => {
  strictAssert.throws(() => parseMistralDeprecationsHtml(withRows([row('Bad', chip('model-a-2501'), 'Feb 30, 2026')])), /model-a-2501 has an invalid deprecation date: Feb 30, 2026/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(withRows([row('Bad', chip('model-a-2501'), 'Nov 30, 2026', '-')])), /model-a-2501 has an invalid retirement date: -/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(withRows([row('Bad', chip('model-a-2501'), 'Nov 30, 2026', 'Soon')])), /invalid retirement date: Soon/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(withRows([row('Bad', chip('model-a-2501'), 'Dec 31, 2026', 'Nov 30, 2026')])), /shutdown before announcement/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(withRows([row('Bad', chip('model-a-2501')).split('<td class="content-center">').join('<td class="content-center" colspan="1">')])), /merged cells/)
  const full = row('Bad', chip('model-a-2501'))
  strictAssert.throws(() => parseMistralDeprecationsHtml(withRows([full.slice(0, full.lastIndexOf('<td')) + '</tr>'])), /row 1 is not 6 data cells: <td><td><td><td><td>$/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(withRows([full, headerRow])), /row 2 is not 6 data cells: <th><th><th><th><th><th>$/)
})

await test('a duplicate id is kept once when its rows agree and fails closed when they conflict', () => {
  const same = row('Same', chip('model-a-2501'))
  strictAssert.equal(parseMistralDeprecationsHtml(withRows([same, same])).records.length, 1)
  strictAssert.throws(() => parseMistralDeprecationsHtml(withRows([same, row('Other', chip('model-a-2501'), 'Oct 31, 2026')])), /conflicting rows for model-a-2501/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(withRows([same, row('Other', chip('model-a-2501'), undefined, undefined, '<p>Model B</p>')])), /conflicting rows for model-a-2501/)
  strictAssert.equal(parseMistralDeprecationsHtml(withRows([row('Alias twice', `${chip('model-a-2501')}${chip('model-a-2501')}`)])).records.length, 1)
})

await test('Markdown, an empty page, a page without the table, or a table without rows fails closed', () => {
  strictAssert.throws(() => parseMistralDeprecationsHtml(fs.readFileSync(path.join(fixtures, 'mistral-models-headings.md'), 'utf8')), /mistral models page is not HTML/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(''), /mistral models page is empty/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(page.slice(0, tableStart) + page.slice(tableEnd)), /no recognised deprecated models table with data rows/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(withRows([])), /no recognised deprecated models table with data rows/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(withRows([row('No id', '<p>-</p>')])), /no model entries/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(page, 'not a url'), /source is not a URL/)
  strictAssert.throws(() => parseMistralDeprecationsHtml(page.split('</body>').join('<script>never closed</body>')), /unclosed <script> element/)
})

const compactMd = (rows, heading = '## Deprecated & retired models') => [
  heading,
  '',
  '| Model | Version | API | Deprecation | Retirement | Alternative |',
  '| --- | --- | --- | --- | --- | --- |',
  ...rows,
].join('\n')

await test('the 6-column Markdown table matches the HTML parser record and skipped shapes', () => {
  const md = compactMd([
    '| [Codestral](/llms/models/codestral-25-08/llms.txt) | `25.08` | `codestral-2508`, `codestral-latest` | 2026-11-30 | 2026-12-31 | - |',
    '| [Mistral Large 3](/llms/models/mistral-large-3-25-12/llms.txt) | `25.12` | `mistral-large-2512` | 2026-10-31 | 2027-04-30 | [Mistral Large 4](/llms/models/mistral-large-4-0/llms.txt) |',
    '| [GLM 5.2](/llms/models/zai-glm-5-2/llms.txt) | `5.2` | `zai-glm-5-2`, `glm-5-2` | 2026-09-29 | 2026-10-31 | [GLM 5.3](/llms/models/zai-glm-5-3/llms.txt) |',
    '| [Mistral NeMo](/llms/models/mistral-nemo-12b-24-07/llms.txt) | `24.07` | `open-mistral-nemo-2407`, `open-mistral-nemo` | 2026-05-22 | 2026-07-31 | [Ministral 3 (8B)](/llms/models/ministral-3-8b-25-12/llms.txt) |',
    '| [Voxtral Mini](/llms/models/voxtral-mini-25-07/llms.txt) | `25.07` | - | 2026-02-27 | 2026-05-31 | [Voxtral Mini Transcribe 2](/llms/models/voxtral-mini-transcribe-26-02/llms.txt) |',
    '| [Mistral Next](/llms/models/mistral-next/llms.txt) | - | - | - | - | [Mistral Large 3](/llms/models/mistral-large-3-25-12/llms.txt) |',
  ])
  const result = parseMistralDeprecationsMarkdown(md)
  strictAssert.deepEqual(result.records, [
    { id: 'codestral-2508', announced: '2026-11-30', shutdown: '2026-12-31', source: PROVIDERS.mistral.deprecationsUrl },
    { id: 'mistral-large-2512', announced: '2026-10-31', shutdown: '2027-04-30', source: PROVIDERS.mistral.deprecationsUrl, replacement_note: 'Mistral lists Mistral Large 4 as the alternative' },
    { id: 'zai-glm-5-2', announced: '2026-09-29', shutdown: '2026-10-31', source: PROVIDERS.mistral.deprecationsUrl, replacement_note: 'Mistral lists GLM 5.3 as the alternative' },
    { id: 'open-mistral-nemo-2407', announced: '2026-05-22', shutdown: '2026-07-31', source: PROVIDERS.mistral.deprecationsUrl, replacement_note: 'Mistral lists Ministral 3 (8B) as the alternative' },
  ])
  strictAssert.deepEqual(result.skipped, [
    { model: 'Voxtral Mini', version: '25.07' },
    { model: 'Mistral Next', version: '' },
  ])
})

await test('the 6-column Markdown table enforces heading, chip, alias, and date guards', () => {
  const mdRow = (api, dep = '2026-11-30', ret = '2026-12-31') => `| [Model](/m) | \`1.0\` | ${api} | ${dep} | ${ret} | - |`
  strictAssert.throws(() => parseMistralDeprecationsMarkdown(compactMd([mdRow('`model-a-2501`')], '## Model catalog')), /not under a deprecated or retired models heading: Model catalog/)
  strictAssert.throws(() => parseMistralDeprecationsMarkdown(compactMd([mdRow('model-a-2501')])), /API text outside an id chip: model-a-2501/)
  strictAssert.throws(() => parseMistralDeprecationsMarkdown(compactMd([mdRow('`model-a-2501` or later')])), /API text outside an id chip: or later/)
  strictAssert.throws(() => parseMistralDeprecationsMarkdown(compactMd([mdRow(', `model-a-2501`')])), /API text outside an id chip: ,/)
  strictAssert.throws(() => parseMistralDeprecationsMarkdown(compactMd([mdRow('`model-a-2501`,, `model-a-latest`')])), /API text outside an id chip: ,,/)
  strictAssert.throws(() => parseMistralDeprecationsMarkdown(compactMd([mdRow('`model-latest`, `model-2501`')])), /lists a -latest alias as its model id/)
  strictAssert.throws(() => parseMistralDeprecationsMarkdown(compactMd([mdRow('`mistral-small-2501`, `mistral-small-2503`')])), /lists mistral-small-2503, which is not a -latest alias/)
  strictAssert.throws(() => parseMistralDeprecationsMarkdown(compactMd([mdRow('`model-a-2501`', '2026-12-31', '2026-11-30')])), /shutdown before announcement/)
  strictAssert.throws(() => parseMistralDeprecationsMarkdown(compactMd([mdRow('`model-a-2501`'), mdRow('`model-a-2501`', '2026-10-31', '2026-12-31')])), /conflicting rows for model-a-2501/)
})

if (failures) {
  console.error(`${failures} Mistral HTML test(s) failed`)
  process.exit(1)
}
