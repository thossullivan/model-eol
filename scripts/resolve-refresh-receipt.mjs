#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { parseCliArgs } from '../lib/cli.mjs'
import { readFeedRefreshReceipt } from './feed-refresh-receipt.mjs'
import { readMarkerDirectory } from './feed-refresh-marker.mjs'

const RECEIPT_ARTIFACT = 'feed-refresh-receipt'
const RECEIPT_FILE = 'feed-refresh-receipt.json'
const MARKER_ARTIFACT = 'feed-refresh-outcome'

const usage = 'Usage: node scripts/resolve-refresh-receipt.mjs --runs-file FILE --repo-dir DIR --work-dir DIR --out FILE'

export class Refusal extends Error {}

const refuse = message => {
  throw new Refusal(message)
}

function checkReceipt({ run, file, repoDir, heldBack }) {
  let result
  try {
    result = readFeedRefreshReceipt(file, { repoDir, expectedRunUrl: run.url, expectedRefreshSha: run.headSha })
  } catch (error) {
    throw new Error(`invalid feed refresh receipt from run ${run.databaseId}: ${error.message}`)
  }
  if (heldBack) {
    const sources = result.receipt.held_back?.map(item => item.source) ?? []
    if (result.receipt.state !== 'pending' || JSON.stringify(sources) !== JSON.stringify(heldBack)) {
      refuse(`refresh run ${run.databaseId} has a held-back outcome marker for ${heldBack.join(', ')}, but its receipt holds back ${sources.join(', ') || 'nothing'}; refusing fallback`)
    }
  }
  if (result.matches) return result
  if (result.receipt.state === 'pending') refuse(`newest receipt-era run ${run.databaseId} has pending feed changes that are not on main; refusing stale receipt fallback`)
  refuse(`newest receipt-era run ${run.databaseId} verified different feeds; refusing stale receipt fallback until feed-refresh runs again`)
}

function receiptFrom({ run, io, workDir, repoDir, heldBack }) {
  const dir = path.join(workDir, `${run.databaseId}-receipt`)
  fs.mkdirSync(dir, { recursive: true })
  if (!io.download(run.databaseId, RECEIPT_ARTIFACT, dir)) {
    refuse(heldBack
      ? `held-back refresh run ${run.databaseId} changed feeds but has no downloadable receipt; refusing fallback`
      : `successful receipt-era refresh run ${run.databaseId} has no downloadable receipt; refusing fallback`)
  }
  const file = path.join(dir, RECEIPT_FILE)
  const result = checkReceipt({ run, file, repoDir, heldBack })
  return { file, run, receipt: result.receipt }
}

export function resolveRefreshReceipt({ runs, repoDir, workDir, io, log = () => {} }) {
  if (!Array.isArray(runs)) throw new Error('refresh run list must be an array')
  for (const run of runs) {
    if (!run || typeof run !== 'object') throw new Error('refresh run list holds a non-object')
    if (run.databaseId === undefined || run.databaseId === null || run.databaseId === '') continue
    if (!/^[1-9][0-9]*$/.test(String(run.databaseId))) throw new Error(`refresh run id ${JSON.stringify(run.databaseId)} is not a run id`)
    const sha = run.headSha
    if (typeof sha !== 'string' || !/^[0-9a-f]{40,64}$/.test(sha) || !io.commitExists(sha)) {
      refuse(`refresh run ${run.databaseId} names unavailable commit ${sha}; refusing receipt fallback`)
    }
    if (!io.hasReceiptScript(sha)) continue
    if (typeof run.url !== 'string' || !run.url) refuse(`refresh run ${run.databaseId} has no run URL; refusing receipt fallback`)
    if (run.status === 'completed' && run.conclusion === 'success') return receiptFrom({ run, io, workDir, repoDir })
    if (run.status !== 'completed' || run.conclusion !== 'failure') {
      refuse(`newest receipt-era refresh run ${run.databaseId} is ${run.status}/${run.conclusion}; refusing fallback until a newer refresh succeeds`)
    }
    const markerDir = path.join(workDir, `${run.databaseId}-outcome`)
    fs.mkdirSync(markerDir, { recursive: true })
    if (!io.download(run.databaseId, MARKER_ARTIFACT, markerDir)) {
      refuse(`newest receipt-era refresh run ${run.databaseId} failed without a held-back outcome marker; refusing fallback until a newer refresh succeeds`)
    }
    let marker
    try {
      marker = readMarkerDirectory(markerDir)
    } catch (error) {
      refuse(`refresh run ${run.databaseId} has an invalid held-back outcome marker (${error.message}); refusing fallback`)
    }
    if (marker.run_id !== String(run.databaseId) || marker.refresh_commit !== sha) {
      refuse(`refresh run ${run.databaseId} has a held-back outcome marker for run ${marker.run_id} at ${marker.refresh_commit}; refusing fallback`)
    }
    if (!Number.isSafeInteger(run.attempt) || marker.run_attempt !== String(run.attempt)) {
      refuse(`refresh run ${run.databaseId} attempt ${run.attempt} failed, but its held-back outcome marker is from attempt ${marker.run_attempt}; refusing fallback`)
    }
    const hasReceipt = io.listArtifacts(run.databaseId).includes(RECEIPT_ARTIFACT)
    if (!marker.changed) {
      if (hasReceipt) refuse(`refresh run ${run.databaseId} says it changed no feeds but uploaded a receipt; refusing fallback`)
      log(`refresh run ${run.databaseId} held back ${marker.held_back.join(', ')} and changed no feeds; looking at older runs`)
      continue
    }
    if (!hasReceipt) refuse(`held-back refresh run ${run.databaseId} changed feeds but has no receipt; refusing fallback`)
    return receiptFrom({ run, io, workDir, repoDir, heldBack: marker.held_back })
  }
  refuse('no successful or held-back feed-refresh receipt matches every feed currently on main')
}

export function githubIo({ repoDir, repository }) {
  const run = (command, args) => spawnSync(command, args, { cwd: repoDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  return {
    commitExists: sha => run('git', ['cat-file', '-e', `${sha}^{commit}`]).status === 0,
    hasReceiptScript: sha => run('git', ['cat-file', '-e', `${sha}:scripts/feed-refresh-receipt.mjs`]).status === 0,
    download: (runId, name, dir) => run('gh', ['run', 'download', String(runId), '--repo', repository, '--name', name, '--dir', dir]).status === 0,
    listArtifacts: runId => {
      const result = run('gh', ['api', '--paginate', `repos/${repository}/actions/runs/${runId}/artifacts`, '--jq', '.artifacts[] | select(.expired == false) | .name'])
      if (result.status !== 0) throw new Error(`cannot list the artifacts of refresh run ${runId}: ${result.stderr.trim()}`)
      return result.stdout.split('\n').filter(Boolean)
    },
  }
}

function main(argv) {
  const { values } = parseCliArgs({
    args: argv,
    options: {
      'runs-file': { type: 'string' },
      'repo-dir': { type: 'string' },
      'work-dir': { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    help: usage,
  })
  if (values.help) {
    console.log(usage)
    return 0
  }
  for (const name of ['runs-file', 'repo-dir', 'work-dir', 'out']) {
    if (!values[name]) throw Object.assign(new Error(`--${name} is required\n${usage}`), { exitCode: 2 })
  }
  const repository = process.env.GITHUB_REPOSITORY
  if (!repository || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repository)) throw new Error('GITHUB_REPOSITORY must name OWNER/REPO')
  const repoDir = path.resolve(values['repo-dir'])
  const runs = JSON.parse(fs.readFileSync(values['runs-file'], 'utf8'))
  const resolved = resolveRefreshReceipt({
    runs,
    repoDir,
    workDir: path.resolve(values['work-dir']),
    io: githubIo({ repoDir, repository }),
    log: message => console.error(message),
  })
  fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true })
  fs.copyFileSync(resolved.file, values.out)
  const held = resolved.receipt.held_back ? `, holding back ${resolved.receipt.held_back.map(item => item.source).join(', ')}` : ''
  console.log(`using the ${resolved.receipt.state} receipt of refresh run ${resolved.run.databaseId}${held}`)
  return 0
}

if (path.resolve(process.argv[1] ?? '') === path.resolve(import.meta.filename)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Refusal ? error.message : `receipt fallback failed: ${error.message}`)
    process.exitCode = error.exitCode ?? 1
  }
}
