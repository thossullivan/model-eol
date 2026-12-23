#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseCliArgs } from '../lib/cli.mjs'
import { strictCrossChecks } from './cross-checks.mjs'
import { compareFeeds, renderSemanticDiff } from './diff.mjs'
import {
  DISTRIBUTORS,
  loadDistributorSource,
  materializeAmazonBedrockModels,
  mergeDistributions,
  sourceConflictSummary,
} from './distributors.mjs'
import {
  PROVIDERS,
  loadProviderSources,
  mergeFeed,
} from './providers.mjs'
import { assertValidFeedDocument } from '../lib/validate-document.mjs'

const THIS_FILE = fileURLToPath(import.meta.url)
const ROOT = path.join(path.dirname(THIS_FILE), '..')
const COMMITTED_FEEDS = path.join(ROOT, 'feeds')
const AMAZON_PROVIDER = { publisher: 'amazon', feedFile: 'amazon.json' }
export const PARTIAL_EXIT_CODE = 4

export function parseRefreshArgs(argv = process.argv.slice(2)) {
  const { values } = parseCliArgs({
    args: argv,
    options: {
      provider: { type: 'string' },
      distributor: { type: 'string', multiple: true },
      check: { type: 'boolean' },
      out: { type: 'string' },
      fixtures: { type: 'string' },
      'allow-partial': { type: 'boolean' },
      report: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    help: 'node refresh/refresh.mjs --help',
  })
  const options = {
    provider: values.provider ?? 'all',
    providerSpecified: values.provider !== undefined,
    distributor: undefined,
    check: values.check ?? false,
    out: values.out ?? path.join(ROOT, 'feeds'),
    fixtures: values.fixtures,
    allowPartial: values['allow-partial'] ?? false,
    report: values.report,
    help: values.help ?? false,
  }

  if (!['openai', 'anthropic', 'google', 'mistral', 'cohere', 'all'].includes(options.provider)) {
    throw new Error(`--provider must be openai, anthropic, google, mistral, cohere, or all`)
  }
  const distributorArgs = values.distributor ?? []
  const distributors = (Array.isArray(distributorArgs) ? distributorArgs : [distributorArgs])
    .flatMap(value => String(value).split(','))
    .map(value => value.trim())
    .filter(Boolean)
  for (const distributor of distributors) {
    if (!DISTRIBUTORS[distributor]) {
      throw new Error(`--distributor must be aws-bedrock, vertex-ai, or azure-ai-foundry`)
    }
  }
  options.distributors = [...new Set(distributors)]
  options.distributor = options.distributors.length === 1
    ? options.distributors[0]
    : options.distributors.length
      ? options.distributors.join(',')
      : undefined
  options.providers = options.provider === 'all' ? ['openai', 'anthropic', 'google', 'mistral', 'cohere'] : [options.provider]
  options.out = path.resolve(options.out)
  if (options.fixtures) options.fixtures = path.resolve(options.fixtures)
  if (options.report !== undefined) {
    if (!options.report) throw new Error('--report needs a file path')
    options.report = path.resolve(options.report)
  }
  return options
}

export function usage() {
  return [
    'Usage: node refresh/refresh.mjs [--provider openai|anthropic|google|mistral|cohere|all] [--distributor aws-bedrock[,vertex-ai,azure-ai-foundry]] [--check] [--out feeds/] [--fixtures DIR] [--allow-partial] [--report FILE]',
    '',
    '--distributor accepts comma-separated values and may run standalone against committed publisher feeds, or compose with --provider.',
    '--check exits 0 when the semantic diff is empty, 3 when it has changes, and 1 on failure.',
    `--allow-partial keeps a failed source's committed entries, refreshes the healthy sources, and exits ${PARTIAL_EXIT_CODE}; when every source fails it writes nothing and fails as it would without the flag.`,
    '--report FILE writes a JSON summary: status, changed, written, refreshed sources, and held_back sources with their errors.',
  ].join('\n')
}

function readCommitted(provider) {
  const file = path.join(COMMITTED_FEEDS, provider.feedFile)
  let feed
  try {
    feed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read committed feed ${file}: ${error.message}`)
  }
  if (!feed || !Array.isArray(feed.models)) throw new Error(`committed feed ${file} has no models array`)
  return feed
}

export function validateGeneratedFeeds(generated) {
  const failures = generated.flatMap(item => {
    try {
      assertValidFeedDocument(item.feed, item.provider.feedFile)
      return []
    } catch (error) {
      return [error.message]
    }
  })
  if (failures.length) throw new Error(`generated feed validation failed:\n${failures.join('\n')}`)
}

export async function generateProviderFeed(providerName, options = {}) {
  const provider = PROVIDERS[providerName]
  if (!provider) throw new Error(`unknown provider ${providerName}`)
  const committed = readCommitted(provider)
  const sourceProvider = {
    ...provider,
    // The constant wins so a moved docs page reaches the feed at the next regeneration.
    deprecationsUrl: provider.deprecationsUrl ?? committed.source,
  }
  const sources = await loadProviderSources(sourceProvider, options)
  const merged = mergeFeed(committed, {
    deprecations: sources.deprecations,
    currentIds: sources.currentIds,
    currentModels: sources.currentModels,
    generated: options.generated,
    provider: sourceProvider,
  })
  return {
    provider: sourceProvider,
    committed,
    feed: merged.feed,
    unconfirmedIds: merged.unconfirmedIds,
    skipped: sources.skipped,
    undatedDeprecatedIds: sources.undatedDeprecatedIds,
    sourceConflicts: sources.sourceConflicts ?? [],
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function generateCommittedFeed(providerName, options = {}) {
  const provider = options.provider ?? PROVIDERS[providerName]
  if (!provider) throw new Error(`unknown provider ${providerName}`)
  const committed = readCommitted(provider)
  return {
    provider,
    committed,
    feed: {
      ...clone(committed),
      generated: options.generated ?? new Date().toISOString(),
    },
    unconfirmedIds: [],
  }
}

function combinedDiff(items) {
  if (items.length === 1) return items[0].markdown
  const output = ['# Feed refresh diff', '']
  for (const item of items) {
    const body = item.markdown.replace(/^# Feed refresh diff\n\n?/, '').trim()
    output.push(`## ${item.provider.publisher}`, '', body, '')
  }
  return `${output.join('\n').trimEnd()}\n`
}

function writeGenerated(items, out) {
  fs.mkdirSync(out, { recursive: true })
  for (const item of items) {
    const target = path.join(out, item.provider.feedFile)
    const temporary = `${target}.${process.pid}.tmp`
    fs.writeFileSync(temporary, `${JSON.stringify(item.feed, null, 2)}\n`, 'utf8')
    fs.renameSync(temporary, target)
  }
}

export function sourceFailureError(failures) {
  const lines = failures.map(({ source, error }) => `- ${source}: ${error?.message ?? error}`)
  const error = new Error(`refresh failed for ${failures.length} source${failures.length === 1 ? '' : 's'}:\n${lines.join('\n')}`)
  const codes = new Set(failures.map(failure => failure.error?.exitCode ?? 1))
  const shared = codes.size === 1 ? [...codes][0] : 1
  error.exitCode = [0, 3, PARTIAL_EXIT_CODE].includes(shared) ? 1 : shared
  error.failures = failures
  return error
}

function writeReport(file, report) {
  if (!file) return
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  fs.renameSync(temporary, file)
}

function refreshReport({ status, check, written, changed, attempted, failures }) {
  const failed = new Set(failures.map(failure => failure.source))
  return {
    status,
    check,
    written,
    changed,
    refreshed: attempted.filter(source => !failed.has(source)),
    held_back: failures.map(({ source, error }) => ({ source, error: String(error?.message ?? error) })),
  }
}

export async function run(options) {
  if (options.report) fs.rmSync(options.report, { force: true })
  strictCrossChecks(process.env)
  const generated = []
  const generatedTimestamp = process.env.MODEL_EOL_GENERATED
  const refreshClock = generatedTimestamp ? new Date(generatedTimestamp) : new Date()
  const distributorNames = options.distributors ?? (options.distributor ? String(options.distributor).split(',') : [])
  const shouldRefreshProviders = !distributorNames.length || options.providerSpecified
  const failures = []
  const attempted = [...(shouldRefreshProviders ? options.providers : []), ...distributorNames]
  for (const name of options.providers) {
    if (!shouldRefreshProviders) {
      generated.push(generateCommittedFeed(name, { generated: generatedTimestamp }))
      continue
    }
    try {
      generated.push(await generateProviderFeed(name, {
        fixtures: options.fixtures,
        generated: generatedTimestamp,
        now: refreshClock,
      }))
    } catch (error) {
      failures.push({ source: name, error })
      try {
        generated.push(generateCommittedFeed(name, { generated: generatedTimestamp }))
      } catch {
        // The failure is already recorded; without a committed feed the distributor pass skips this publisher.
      }
    }
  }

  let distributorState
  if (distributorNames.length) {
    if (distributorNames.includes('aws-bedrock')) {
      generated.push(generateCommittedFeed('amazon', {
        generated: generatedTimestamp,
        provider: AMAZON_PROVIDER,
      }))
    }
    distributorState = { unconfirmedDistributions: [], noPublisherFeed: [], sourceConflicts: [], skippedModelCards: [] }
    for (const distributor of distributorNames) {
      let source
      let state
      try {
        source = await loadDistributorSource(distributor, { fixtures: options.fixtures, now: refreshClock })
        const feedsForMerge = distributor === 'aws-bedrock'
          ? generated.map(item => (item.provider.publisher === 'amazon'
              ? { ...item, feed: materializeAmazonBedrockModels(item.feed, source.records) }
              : item))
          : generated
        state = mergeDistributions(feedsForMerge, {
          records: source.records,
          sourceUrl: source.sourceUrl,
          via: distributor,
        })
      } catch (error) {
        failures.push({ source: distributor, error })
        continue
      }
      for (const [index, item] of generated.entries()) item.feed = state.feeds[index]
      distributorState.unconfirmedDistributions.push(...state.unconfirmedDistributions)
      distributorState.noPublisherFeed.push(...state.noPublisherFeed)
      distributorState.sourceConflicts.push(...source.conflicts ?? [], ...state.conflicts)
      for (const conflict of state.conflicts) console.error(`notice: ${sourceConflictSummary(conflict)}`)
      distributorState.skippedModelCards.push(...source.skipped ?? [])
    }
  }

  const check = Boolean(options.check)
  if (failures.length && (!options.allowPartial || failures.length === attempted.length)) {
    writeReport(options.report, refreshReport({ status: 'failed', check, written: false, changed: false, attempted, failures }))
    throw sourceFailureError(failures)
  }
  validateGeneratedFeeds(generated)

  const diffs = generated.map((item, index) => {
    const unconfirmedDistributions = distributorState?.unconfirmedDistributions
      .filter(distribution => distribution.publisher === item.provider.publisher) ?? []
    const noPublisherFeed = index === 0 ? distributorState?.noPublisherFeed ?? [] : []
    const diffOptions = {
      unconfirmed: item.unconfirmedIds,
      unconfirmedDistributions,
      noPublisherFeed,
      sourceConflicts: [...(item.sourceConflicts ?? []), ...(index === 0 ? distributorState?.sourceConflicts ?? [] : [])],
      skippedModelCards: index === 0 ? distributorState?.skippedModelCards ?? [] : [],
      publisher: item.provider.publisher,
      skipped: item.skipped,
      undatedDeprecatedIds: item.undatedDeprecatedIds,
    }
    return {
      provider: item.provider,
      result: compareFeeds(item.committed, item.feed, diffOptions),
      markdown: renderSemanticDiff(item.committed, item.feed, diffOptions),
    }
  })
  for (const [index, diff] of diffs.entries()) {
    if (!diff.result.changed) generated[index].feed.generated = generated[index].committed.generated
  }
  const changed = diffs.some(item => item.result.changed)
  const markdown = combinedDiff(diffs)
  process.stdout.write(markdown)

  if (!check) writeGenerated(generated, options.out)
  const partial = failures.length > 0
  writeReport(options.report, refreshReport({ status: partial ? 'partial' : 'ok', check, written: !check, changed, attempted, failures }))
  return { changed, markdown, generated, diffs, partial, failures }
}

async function main(argv = process.argv.slice(2)) {
  const options = parseRefreshArgs(argv)
  if (options.help) {
    console.log(usage())
    return 0
  }
  const result = await run(options)
  if (result.partial) {
    console.error(sourceFailureError(result.failures).message)
    console.error(`partial refresh: held back ${result.failures.map(failure => failure.source).join(', ')}; their committed entries are unchanged`)
    return PARTIAL_EXIT_CODE
  }
  return options.check && result.changed ? 3 : 0
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(THIS_FILE)
if (invoked) {
  try {
    process.exitCode = await main()
  } catch (error) {
    console.error(error.failures ? error.message : `refresh failed: ${error.message}`)
    process.exitCode = error.exitCode ?? 1
  }
}
