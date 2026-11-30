// Semantic feed diffing for the refresh job. Feed metadata such as generated
// timestamps is intentionally excluded from the comparison.

import { sourceConflictLines } from './azure-models-api.mjs'
import { skippedModelCardSummary, sourceConflictSummary } from './distributors.mjs'
import { providerSourceConflictSummary } from './providers.mjs'
import { representationConflictSummary } from './representations.mjs'

const value = item => item === undefined || item === null || item === '' ? 'not set' : item

const code = item => `\`${String(value(item))}\``

const replacementSummary = model => {
  const parts = []
  if (model?.replacement !== undefined) parts.push(`replacement: ${code(model.replacement)}`)
  if (model?.replacement_options?.length) {
    parts.push(`replacement_options: ${model.replacement_options.map(code).join(' | ')}`)
  }
  if (model?.replacement_note) parts.push(`replacement_note: ${code(model.replacement_note)}`)
  return parts.join('; ') || `replacement: ${code(undefined)}`
}

const keysFor = model => [model.id, ...(model.aliases ?? [])].filter(Boolean)

function indexModels(feed) {
  const index = new Map()
  for (const model of feed.models ?? []) {
    for (const key of keysFor(model)) {
      if (!index.has(key)) index.set(key, model)
    }
  }
  return index
}

function findModel(index, model, canonicalIds) {
  for (const key of keysFor(model)) {
    const found = index.get(key)
    if (found && key !== model.id && key !== found.id) continue
    if (found && found.id !== model.id && canonicalIds.has(found.id)) continue
    if (found) return found
  }
  return undefined
}

function normaliseUnconfirmed(options, generated) {
  const supplied = options.unconfirmed ?? options.unconfirmedIds ?? []
  const ids = supplied instanceof Set ? [...supplied] : supplied
  const generatedIndex = indexModels(generated)
  const result = []
  const seen = new Set()
  for (const item of ids) {
    const id = typeof item === 'string' ? item : item?.id
    if (!id || seen.has(id)) continue
    const model = generatedIndex.get(id) ?? generated.models.find(candidate => candidate.id === id)
    if (!model) continue
    seen.add(model.id)
    result.push(model)
  }
  return result.sort((a, b) => a.id.localeCompare(b.id))
}

function distributionIndex(model) {
  const index = new Map()
  for (const distribution of model?.distributions ?? []) {
    if (!distribution?.via || index.has(distribution.via)) continue
    index.set(distribution.via, distribution)
  }
  return index
}

function normaliseUnconfirmedDistributions(options) {
  const supplied = options.unconfirmedDistributions ?? options.unconfirmedDistribution ?? []
  const values = supplied instanceof Set ? [...supplied] : supplied
  return values
    .filter(Boolean)
    .map(item => typeof item === 'string'
      ? { id: item, via: 'aws-bedrock' }
      : item)
    .sort((a, b) => `${a.publisher ?? ''}:${a.id ?? ''}`.localeCompare(`${b.publisher ?? ''}:${b.id ?? ''}`))
}

function normaliseNoPublisherFeed(options) {
  const supplied = options.noPublisherFeed ?? options.noPublisherFeeds ?? []
  const values = supplied instanceof Set ? [...supplied] : supplied
  return values
    .filter(Boolean)
    .map(item => typeof item === 'string' ? { bedrockId: item, normalizedId: item } : item)
    .sort((a, b) => String(a.bedrockId ?? a.vertexId ?? a.azureId ?? a.modelId ?? a.id ?? '').localeCompare(String(b.bedrockId ?? b.vertexId ?? b.azureId ?? b.modelId ?? b.id ?? '')))
}

function distributionChanges(oldModel, model, publisher) {
  const oldIndex = distributionIndex(oldModel)
  const nextIndex = distributionIndex(model)
  const vias = new Set([...oldIndex.keys(), ...nextIndex.keys()])
  const changes = []
  for (const via of vias) {
    const old = oldIndex.get(via)
    const next = nextIndex.get(via)
    if (!old && next) {
      changes.push({ publisher, id: model.id, via, kind: 'added', old, next })
      continue
    }
    if (old && !next) {
      changes.push({ publisher, id: model.id, via, kind: 'removed', old, next })
      continue
    }
    if (
      old.announced !== next.announced ||
      old.shutdown !== next.shutdown ||
      old.date_precision !== next.date_precision ||
      old.status !== next.status
    ) {
      changes.push({ publisher, id: model.id, via, kind: 'changed', old, next })
    }
  }
  return changes
}

/**
 * Compare a committed feed with a generated feed.
 *
 * The first argument is the old/committed feed and the second is the new feed.
 * `options.unconfirmed` may contain generated model IDs or generated model
 * objects retained because neither source confirmed them.
 */
export function compareFeeds(committed, generated, options = {}) {
  const oldIndex = indexModels(committed)
  const canonicalIds = new Set((generated.models ?? []).map(model => model.id))
  const added = []
  const shutdownChanges = []
  const replacementChanges = []
  const aliasChanges = []
  const announcementChanges = []
  const newlyAnnounced = []
  const distributorChanges = []
  const publisher = options.publisher ?? generated.publisher

  for (const model of generated.models ?? []) {
    const old = findModel(oldIndex, model, canonicalIds)
    if (!old) {
      added.push(model)
    } else {
      if (old.shutdown !== model.shutdown || old.date_precision !== model.date_precision) {
        shutdownChanges.push({
          id: model.id,
          old: old.shutdown,
          next: model.shutdown,
          oldPrecision: old.date_precision,
          nextPrecision: model.date_precision,
        })
      }
      const replacementOptionsChanged = JSON.stringify(old.replacement_options ?? null) !== JSON.stringify(model.replacement_options ?? null)
      if (old.replacement !== model.replacement || replacementOptionsChanged || old.replacement_note !== model.replacement_note) {
        replacementChanges.push({
          id: model.id,
          old: old.replacement,
          next: model.replacement,
          oldOptions: old.replacement_options,
          nextOptions: model.replacement_options,
          oldNote: old.replacement_note,
          nextNote: model.replacement_note,
        })
      }
      if (old.announced !== model.announced && old.announced) {
        announcementChanges.push({ id: model.id, old: old.announced, next: model.announced })
      }
      const oldAliases = new Set(old.aliases ?? [])
      const nextAliases = new Set(model.aliases ?? [])
      const addedAliases = [...nextAliases].filter(alias => !oldAliases.has(alias)).sort()
      const removedAliases = [...oldAliases].filter(alias => !nextAliases.has(alias)).sort()
      if (addedAliases.length || removedAliases.length) {
        aliasChanges.push({ id: model.id, added: addedAliases, removed: removedAliases })
      }
    }
    distributorChanges.push(...distributionChanges(old, model, publisher))
    if (model.announced && !old?.announced) newlyAnnounced.push(model)
  }

  const unconfirmed = normaliseUnconfirmed(options, generated)
  const sortById = (a, b) => a.id.localeCompare(b.id)
  added.sort(sortById)
  shutdownChanges.sort(sortById)
  replacementChanges.sort(sortById)
  aliasChanges.sort(sortById)
  announcementChanges.sort(sortById)
  newlyAnnounced.sort(sortById)
  distributorChanges.sort((a, b) => `${a.publisher}:${a.id}:${a.via}`.localeCompare(`${b.publisher}:${b.id}:${b.via}`))

  const unconfirmedDistributions = normaliseUnconfirmedDistributions(options)
  const noPublisherFeed = normaliseNoPublisherFeed(options)

  return {
    added,
    modelsAdded: added,
    shutdownChanges,
    shutdownDateChanges: shutdownChanges,
    replacementChanges,
    aliasChanges,
    announcedChanges: announcementChanges,
    announcementChanges,
    newlyAnnounced,
    newlyAnnouncedDeprecations: newlyAnnounced,
    unconfirmed,
    unconfirmedEntries: unconfirmed,
    distributionChanges: distributorChanges,
    distributionDateChanges: distributorChanges,
    unconfirmedDistributions,
    noPublisherFeed,
    noPublisherFeeds: noPublisherFeed,
    sourceConflicts: options.sourceConflicts ?? [],
    skippedModelCards: options.skippedModelCards ?? [],
    skipped: options.skipped ?? [],
    undatedDeprecatedIds: options.undatedDeprecatedIds ?? [],
    // Informational sections never alter the files, so they never trip exit 3.
    changed: Boolean(
      added.length ||
      shutdownChanges.length ||
      replacementChanges.length ||
      aliasChanges.length ||
      announcementChanges.length ||
      newlyAnnounced.length ||
      distributorChanges.length,
    ),
  }
}

const dateValue = (date, precision) => `${code(date)}${precision === 'earliest' || precision === 'tentative' ? ` (${precision})` : ''}`

const dateLine = model => `announced: ${code(model.announced)}; shutdown: ${dateValue(model.shutdown, model.date_precision)}`

const aliasSummary = model => model.aliases?.length ? `; aliases: ${model.aliases.map(code).join(', ')}` : ''

function distributionDateLine(distribution) {
  return `announced: ${code(distribution?.announced)}; EOL: ${dateValue(distribution?.shutdown, distribution?.date_precision)}; status: ${code(distribution?.status)}`
}

function distributionModelLabel(change) {
  return change.publisher ? `${change.publisher}/${change.id}` : change.id
}

function renderDistributionChanges(result) {
  const lines = []
  for (const change of result.distributionChanges) {
    const label = code(distributionModelLabel(change))
    if (change.kind === 'added') {
      lines.push(`- ${label} - ${code(change.via)} distribution added; ${distributionDateLine(change.next)}`)
    } else if (change.kind === 'removed') {
      lines.push(`- ${label} - ${code(change.via)} distribution removed`)
    } else {
      if (change.old.announced !== change.next.announced) {
        lines.push(`- ${label} - ${code(change.via)} legacy date moved ${code(change.old.announced)} -> ${code(change.next.announced)}`)
      }
      if (change.old.shutdown !== change.next.shutdown) {
        lines.push(`- ${label} - ${code(change.via)} EOL date moved ${dateValue(change.old.shutdown, change.old.date_precision)} -> ${dateValue(change.next.shutdown, change.next.date_precision)}`)
      } else if (change.old.date_precision !== change.next.date_precision) {
        lines.push(`- ${label} - ${code(change.via)} EOL date precision changed ${dateValue(change.old.shutdown, change.old.date_precision)} -> ${dateValue(change.next.shutdown, change.next.date_precision)}`)
      }
      if (change.old.status !== change.next.status) {
        lines.push(`- ${label} - ${code(change.via)} status changed ${code(change.old.status)} -> ${code(change.next.status)}`)
      }
    }
  }
  for (const item of result.unconfirmedDistributions) {
    const label = item.publisher ? `${item.publisher}/${item.id}` : item.id
    lines.push(`- ${code(label)} - ${code(item.via ?? 'aws-bedrock')} distribution unconfirmed; ${item.reason ?? 'retained from committed feed'}`)
  }
  for (const item of result.noPublisherFeed) {
    const sourceId = item.bedrockId ?? item.vertexId ?? item.azureId ?? item.modelId ?? item.id
    lines.push(`- ${code(sourceId)} - no publisher feed for normalized id ${code(item.normalizedId)}${item.section ? `; section: ${code(item.section)}` : ''}${item.reason ? `; ${item.reason}` : ''}`)
  }
  return lines
}

function section(title, lines) {
  // Empty sections render as nothing, not "- None".
  if (!lines.length) return ''
  return [`## ${title}`, '', ...lines, ''].join('\n')
}

function renderResult(result, publisher) {
  const lines = ['# Feed refresh diff', '']
  if (publisher) lines.push(`Publisher: ${publisher}`, '')
  const pushSection = rendered => { if (rendered) lines.push(rendered) }

  pushSection(section(
    'Models added',
    result.added.filter(model => model.announced || model.shutdown)
      .map(model => `- ${code(model.id)} - ${dateLine(model)}; ${replacementSummary(model)}${aliasSummary(model)}`),
  ))
  const currentAdded = result.added.filter(model => !model.announced && !model.shutdown)
  pushSection(section(
    'Current models added - no retirement scheduled',
    currentAdded.map(model => `- ${code(model.id)}${aliasSummary(model)}`),
  ))
  pushSection(section(
    'Shutdown date changes',
    result.shutdownChanges.map(change => `- ${code(change.id)} - ${dateValue(change.old, change.oldPrecision)} -> ${dateValue(change.next, change.nextPrecision)}`),
  ))
  pushSection(section(
    'Replacement changes',
    result.replacementChanges.map(change => `- ${code(change.id)} - ${replacementSummary({ replacement: change.old, replacement_options: change.oldOptions, replacement_note: change.oldNote })} -> ${replacementSummary({ replacement: change.next, replacement_options: change.nextOptions, replacement_note: change.nextNote })}`),
  ))
  pushSection(section(
    'Alias changes',
    (result.aliasChanges ?? []).map(change => {
      const parts = []
      if (change.added.length) parts.push(`aliases added: ${change.added.map(code).join(', ')}`)
      if (change.removed.length) parts.push(`aliases removed: ${change.removed.map(code).join(', ')}`)
      return `- ${code(change.id)} - ${parts.join('; ')}`
    }),
  ))
  pushSection(section(
    'Announcement date changes',
    (result.announcementChanges ?? []).map(change => `- ${code(change.id)} - announced date moved ${code(change.old)} -> ${code(change.next)}`),
  ))
  pushSection(section(
    'Newly announced deprecations',
    result.newlyAnnounced.map(model => `- ${code(model.id)} - ${dateLine(model)}; ${replacementSummary(model)}`),
  ))
  pushSection(section('Distribution changes', renderDistributionChanges(result)))
  pushSection(section('Source conflicts', sourceConflictLines(result.sourceConflicts ?? [], conflict => conflict.source === 'representation' ? representationConflictSummary(conflict) : conflict.via === 'models-api' ? providerSourceConflictSummary(conflict) : sourceConflictSummary(conflict))))
  pushSection(section('Model cards without lifecycle fields', (result.skippedModelCards ?? []).map(card => `- ${skippedModelCardSummary(card)}`)))
  pushSection(section(
    'Unconfirmed entries',
    result.unconfirmed.map(model => `- ${code(model.id)} - retained because neither source confirmed it`),
  ))
  pushSection(section(
    'Rows without an API id',
    (result.skipped ?? []).map(row => `- ${code(row.model)} - version: ${code(row.version)}; skipped because the API cell is empty`),
  ))

  pushSection(section(
    'Models endpoint notices',
    (result.undatedDeprecatedIds ?? []).map(id => `- models endpoint flags ${code(id)} as deprecated without a dated announcement`),
  ))

  if (!result.changed) lines.push('No semantic changes.', '')
  return `${lines.join('\n').trimEnd()}\n`
}

/** Render a semantic diff, accepting either two feeds or a compareFeeds result. */
export function renderSemanticDiff(committed, generated, options = {}) {
  const result = committed?.added && committed?.shutdownChanges
    ? committed
    : generated?.added && generated?.shutdownChanges
      ? generated
      : compareFeeds(committed, generated, options)
  return renderResult(result, options.publisher ?? generated?.publisher)
}

export const semanticDiff = renderSemanticDiff
export const diffFeeds = compareFeeds
export const renderDiff = renderSemanticDiff
