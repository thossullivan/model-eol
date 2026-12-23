import { isDateTime } from './json-schema.mjs'
import { jsonChildPath } from './strict-json.mjs'

export const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const CHANNEL_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/
export const MAX_IDENTIFIER_LENGTH = 256
export const MAX_TEXT_LENGTH = 4096
export const MAX_URL_LENGTH = 4096
export const MAX_REPORT_BYTES = 8 * 1024 * 1024
export const MIN_TIMEOUT_MS = 1000
export const MAX_TIMEOUT_MS = 3600000

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const DATE_PRECISIONS = new Set(['exact', 'earliest', 'tentative'])
const DISTRIBUTION_STATUSES = new Set(['active', 'legacy', 'extended-access', 'retired'])
const RESERVED_DISTRIBUTION_VIAS = new Set(['publisher', 'publisher-fallback'])
const DATE_TIME_MESSAGE = 'must be an RFC 3339 date-time such as 2026-07-25T00:00:00Z'

const isoDateProblem = value => {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return 'must be YYYY-MM-DD'
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  if (year >= 0 && year <= 99) date.setUTCFullYear(year)
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) return 'must be a real calendar date'
  return null
}

export const assertIsoDate = (value, label = 'date') => {
  const problem = isoDateProblem(value)
  if (problem) throw new Error(`${label} ${problem}`)
  return value
}

const isObject = value => value && typeof value === 'object' && !Array.isArray(value)

const nodePath = node => {
  const keys = []
  for (let at = node; at.parent; at = at.parent) keys.push(at.key)
  return keys.reverse().reduce(jsonChildPath, '')
}

const firstIllFormedStringPath = root => {
  const seen = new WeakSet()
  const pending = [{ value: root, parent: null, key: null }]
  while (pending.length) {
    const node = pending.pop()
    const { value } = node
    if (typeof node.key === 'string' && !node.key.isWellFormed()) return nodePath(node)
    if (typeof value === 'string') {
      if (!value.isWellFormed()) return nodePath(node)
      continue
    }
    if (!value || typeof value !== 'object' || seen.has(value)) continue
    seen.add(value)
    const entries = Array.isArray(value) ? [...value.entries()] : Object.entries(value)
    for (let index = entries.length - 1; index >= 0; index--) {
      const [key, item] = entries[index]
      pending.push({ value: item, parent: node, key })
    }
  }
  return null
}

export const MAX_GENERATED_LEAD_MS = 86400000

export const futureGeneratedProblem = (feed, now = Date.now()) => {
  if (!isObject(feed) || !isDateTime(feed.generated)) return null
  if (Date.parse(feed.generated) <= now + MAX_GENERATED_LEAD_MS) return null
  return `must not be more than one day after the current time, ${new Date(now).toISOString()}`
}

const isUrl = value => {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

export const validateFeed = feed => {
  const errors = []
  const fail = (path, message) => errors.push({ path, message })
  const checkString = (value, path, limit = MAX_TEXT_LENGTH) => {
    if (typeof value !== 'string') return false
    if (CONTROL_CHARACTER_PATTERN.test(value)) fail(path, 'must not contain control characters')
    if (value.length > limit) fail(path, `must be at most ${limit} characters`)
    return true
  }
  const checkIdentifier = (value, path, required = false) => {
    if (value === undefined && !required) return false
    if (!checkString(value, path, MAX_IDENTIFIER_LENGTH)) {
      fail(path, required ? 'must be a string' : 'must be a string')
      return false
    }
    if (!value || !MODEL_ID_PATTERN.test(value)) fail(path, 'must be a grammar-valid model ID')
    return Boolean(value && MODEL_ID_PATTERN.test(value))
  }
  const checkChannelModelId = (value, path) => {
    if (!checkString(value, path, MAX_IDENTIFIER_LENGTH)) {
      fail(path, 'must be a string')
      return false
    }
    if (!value || !CHANNEL_MODEL_ID_PATTERN.test(value)) fail(path, 'must be a grammar-valid channel model ID')
    return Boolean(value && CHANNEL_MODEL_ID_PATTERN.test(value))
  }
  const checkChannelModelIds = (value, path) => {
    if (!Array.isArray(value) || value.length === 0) {
      fail(path, 'must be a non-empty array')
      return
    }
    const seen = new Map()
    for (const [itemIndex, item] of value.entries()) {
      const itemPath = `${path}[${itemIndex}]`
      if (!checkChannelModelId(item, itemPath)) continue
      const previous = seen.get(item)
      if (previous) fail(itemPath, `duplicate channel model ID "${item}" also used at ${previous}`)
      else seen.set(item, itemPath)
    }
  }
  const checkText = (value, path) => {
    if (value !== undefined && !checkString(value, path, MAX_TEXT_LENGTH)) fail(path, 'must be a string')
  }
  const checkUrl = (value, path) => {
    if (value === undefined) return false
    if (!checkString(value, path, MAX_URL_LENGTH)) {
      fail(path, 'must be a string URL')
      return false
    }
    if (!isUrl(value)) fail(path, 'must be an http or https URL')
    return true
  }
  const checkDate = (value, path) => {
    if (value === undefined) return false
    if (!checkString(value, path, 32)) {
      fail(path, 'must be YYYY-MM-DD')
      return false
    }
    const problem = isoDateProblem(value)
    if (problem) fail(path, problem)
    return !problem
  }
  const checkDateTime = (value, path) => {
    if (!checkString(value, path, 64) || !DATE_TIME_PATTERN.test(value)) {
      fail(path, DATE_TIME_MESSAGE)
      return false
    }
    const problem = isoDateProblem(value.slice(0, 10))
    if (problem || !isDateTime(value)) {
      fail(path, problem ?? DATE_TIME_MESSAGE)
      return false
    }
    return true
  }
  const checkObjectKeys = (value, path, allowed) => {
    if (!isObject(value)) {
      fail(path, 'must be an object')
      return false
    }
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) fail(/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? (path === '$' ? key : `${path}.${key}`) : `${path === '$' ? '' : path}[${JSON.stringify(key)}]`, 'unknown field')
    }
    return true
  }
  if (!isObject(feed)) {
    fail('$', 'must be a JSON object')
    return errors
  }
  const illFormedPath = firstIllFormedStringPath(feed)
  if (illFormedPath) fail(illFormedPath, 'must not contain a lone surrogate')
  checkObjectKeys(feed, '$', new Set(['spec', 'publisher', 'generated', 'source', 'note', 'policy', 'models']))
  if (feed.spec !== 'model-eol/0.1') fail('spec', `must be model-eol/0.1, got ${feed.spec}`)
  if (!checkString(feed.publisher, 'publisher', MAX_IDENTIFIER_LENGTH) || !feed.publisher) fail('publisher', 'must be a non-empty string')
  checkDateTime(feed.generated, 'generated')
  checkUrl(feed.source, 'source')
  checkText(feed.note, 'note')
  if (!Array.isArray(feed.models)) {
    fail('models', 'must be an array')
    return errors
  }

  if (feed.policy !== undefined && checkObjectKeys(feed.policy, 'policy', new Set(['min_notice_days', 'source']))) {
    if (!Number.isSafeInteger(feed.policy.min_notice_days) || feed.policy.min_notice_days < 0) {
      fail('policy.min_notice_days', 'must be a non-negative safe integer')
    }
    if (feed.policy.source === undefined) fail('policy.source', 'is required')
    else checkUrl(feed.policy.source, 'policy.source')
  }

  const modelKeys = new Set()
  const seenKeys = new Map()
  const validDates = []
  for (const [index, model] of feed.models.entries()) {
    const at = `models[${index}]`
    if (!checkObjectKeys(model, at, new Set([
      'id', 'aliases', 'announced', 'shutdown', 'date_precision', 'replacement',
      'replacement_options', 'replacement_note', 'notes', 'source', 'external_ids', 'distributions',
    ]))) continue

    const idValid = checkIdentifier(model.id, `${at}.id`, true)
    if (idValid) {
      modelKeys.add(model.id)
      const previous = seenKeys.get(model.id)
      if (previous) fail(`${at}.id`, `duplicate id/alias "${model.id}" also used at ${previous}`)
      else seenKeys.set(model.id, `${at}.id`)
    }

    if (model.aliases !== undefined) {
      if (!Array.isArray(model.aliases) || model.aliases.length === 0) {
        fail(`${at}.aliases`, 'must be a non-empty array')
      } else {
        for (const [aliasIndex, alias] of model.aliases.entries()) {
          const aliasPath = `${at}.aliases[${aliasIndex}]`
          if (!checkIdentifier(alias, aliasPath, true)) continue
          modelKeys.add(alias)
          const previous = seenKeys.get(alias)
          if (previous) fail(aliasPath, `duplicate id/alias "${alias}" also used at ${previous}`)
          else seenKeys.set(alias, aliasPath)
        }
      }
    }

    const announcedValid = checkDate(model.announced, `${at}.announced`)
    const shutdownValid = checkDate(model.shutdown, `${at}.shutdown`)
    if (announcedValid && shutdownValid) validDates.push({ at, announced: model.announced, shutdown: model.shutdown })
    if (model.date_precision !== undefined) {
      if (typeof model.date_precision !== 'string' || !DATE_PRECISIONS.has(model.date_precision)) fail(`${at}.date_precision`, 'must be exact, earliest, or tentative')
    }
    if (model.date_precision === 'tentative' && model.announced !== undefined) {
      fail(`${at}.announced`, 'must be absent when date_precision is tentative')
    }
    if (model.date_precision === 'tentative' && model.shutdown === undefined) {
      fail(`${at}.shutdown`, 'is required when date_precision is tentative')
    }
    if (model.replacement !== undefined) checkIdentifier(model.replacement, `${at}.replacement`)
    if (model.replacement_options !== undefined) {
      if (!Array.isArray(model.replacement_options) || model.replacement_options.length === 0) {
        fail(`${at}.replacement_options`, 'must be a non-empty array')
      } else {
        for (const [optionIndex, option] of model.replacement_options.entries()) {
          checkIdentifier(option, `${at}.replacement_options[${optionIndex}]`, true)
        }
      }
      if (model.replacement !== undefined) fail(at, 'replacement and replacement_options are mutually exclusive')
    }
    checkText(model.replacement_note, `${at}.replacement_note`)
    checkText(model.notes, `${at}.notes`)
    checkUrl(model.source, `${at}.source`)
    if (model.announced || model.shutdown) {
      if (!(model.source || feed.source)) fail(at, 'dated entry needs a source (entry- or feed-level)')
    }
    const seenDistributionVias = new Map()
    if (model.distributions !== undefined) {
      if (!Array.isArray(model.distributions)) {
        fail(`${at}.distributions`, 'must be an array')
      } else {
        for (const [distributionIndex, distribution] of model.distributions.entries()) {
          const dAt = `${at}.distributions[${distributionIndex}]`
          if (!checkObjectKeys(distribution, dAt, new Set(['via', 'model_ids', 'announced', 'shutdown', 'date_precision', 'status', 'source']))) continue
          if (!checkString(distribution.via, `${dAt}.via`, MAX_IDENTIFIER_LENGTH) || !distribution.via) fail(`${dAt}.via`, 'must be a non-empty string')
          if (typeof distribution.via === 'string' && distribution.via.length > 0) {
            if (RESERVED_DISTRIBUTION_VIAS.has(distribution.via.toLowerCase())) {
              fail(`${dAt}.via`, 'must not use a reserved publisher clock name')
            }
            const previous = seenDistributionVias.get(distribution.via)
            if (previous) fail(`${dAt}.via`, `duplicate distributor via "${distribution.via}" also used at ${previous}`)
            else seenDistributionVias.set(distribution.via, `${dAt}.via`)
          }
          if (distribution.model_ids !== undefined) checkChannelModelIds(distribution.model_ids, `${dAt}.model_ids`)
          const distributionAnnounced = checkDate(distribution.announced, `${dAt}.announced`)
          const distributionShutdown = checkDate(distribution.shutdown, `${dAt}.shutdown`)
          if (distributionAnnounced && distributionShutdown && distribution.shutdown < distribution.announced) fail(dAt, 'shutdown precedes announced')
          if (distribution.date_precision !== undefined && (typeof distribution.date_precision !== 'string' || !DATE_PRECISIONS.has(distribution.date_precision))) fail(`${dAt}.date_precision`, 'must be exact, earliest, or tentative')
          if (distribution.status !== undefined && (typeof distribution.status !== 'string' || !DISTRIBUTION_STATUSES.has(distribution.status))) fail(`${dAt}.status`, 'has an unsupported status')
          if (distribution.date_precision === 'tentative' && distribution.announced !== undefined) {
            fail(`${dAt}.announced`, 'must be absent when date_precision is tentative')
          }
          if (distribution.date_precision === 'tentative' && distribution.shutdown === undefined) {
            fail(`${dAt}.shutdown`, 'is required when date_precision is tentative')
          }
          if (distribution.date_precision === 'tentative' && distribution.status === 'retired') {
            fail(`${dAt}.status`, 'must not be retired when date_precision is tentative')
          }
          checkUrl(distribution.source, `${dAt}.source`)
          if ((distribution.announced || distribution.shutdown) && !(distribution.source || model.source || feed.source)) fail(dAt, 'dated distribution needs a source')
        }
      }
    }
    if (model.external_ids !== undefined) {
      const extAt = `${at}.external_ids`
      if (!isObject(model.external_ids)) {
        fail(extAt, 'must be an object')
      } else {
        const entries = Object.entries(model.external_ids)
        if (entries.length === 0) {
          fail(extAt, 'must be a non-empty object')
        }
        for (const [channel, ids] of entries) {
          const channelPath = jsonChildPath(extAt, channel)
          if (!checkString(channel, channelPath, MAX_IDENTIFIER_LENGTH) || !channel) {
            fail(channelPath, 'must be a non-empty string')
          } else if (RESERVED_DISTRIBUTION_VIAS.has(channel.toLowerCase())) {
            fail(channelPath, 'must not use a reserved publisher clock name')
          } else if (seenDistributionVias.has(channel)) {
            fail(channelPath, `duplicates distributor channel "${channel}" already listed in distributions`)
          }
          checkChannelModelIds(ids, channelPath)
        }
      }
    }
  }

  for (const date of validDates) {
    if (date.shutdown < date.announced) fail(date.at, 'shutdown precedes announced')
  }
  for (const [index, model] of feed.models.entries()) {
    if (!isObject(model) || typeof model.replacement !== 'string' || !MODEL_ID_PATTERN.test(model.replacement)) continue
    if (!modelKeys.has(model.replacement)) fail(`models[${index}].replacement`, `does not resolve to an id or alias in this feed: ${model.replacement}`)
  }
  return errors
}

export const formatFeedErrors = (feed, errors, label = 'feed') => {
  const models = Array.isArray(feed?.models) ? feed.models : []
  return errors.map(error => {
    const modelIndex = error.path.match(/^models\[(\d+)\]/)?.[1]
    const modelId = modelIndex !== undefined ? models[Number(modelIndex)]?.id : models.find(model => model?.id)?.id
    const context = typeof modelId === 'string' ? ` model ${modelId}` : ''
    return `${label}${context}: ${error.path}: ${error.message}`
  }).join('\n')
}

export const assertValidFeed = (feed, label = 'feed') => {
  const errors = validateFeed(feed)
  if (errors.length) throw new Error(formatFeedErrors(feed, errors, label))
  return feed
}
