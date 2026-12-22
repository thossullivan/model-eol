#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { parseCliArgs } from '../lib/cli.mjs'
import { SHA_PATTERN } from '../lib/receipts.mjs'
import { assertValidFeedDocument } from '../lib/validate-document.mjs'

const DEFAULT_REPO = 'thossullivan/model-eol'
const DEFAULT_ROOT = path.resolve(import.meta.dirname, '..')
const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

const usage = () =>
  'Usage: node scripts/build-release-feeds.mjs --out-dir DIR --version X.Y.Z --release-sha SHA [--tag vX.Y.Z] [--repo OWNER/REPO] [--repo-dir DIR]'

const fail = message => {
  const error = new Error(`${message}\n${usage()}`)
  error.exitCode = 2
  throw error
}

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')

export function buildReleaseFeeds({
  repoDir = DEFAULT_ROOT,
  outDir,
  version,
  tag = version ? `v${version}` : null,
  releaseSha,
  repo = DEFAULT_REPO,
}) {
  if (!outDir) fail('--out-dir is required')
  if (!version || !SEMVER_PATTERN.test(version)) {
    fail(`--version must be a stable semver X.Y.Z, got ${JSON.stringify(version)}`)
  }
  if (!tag || tag !== `v${version}`) {
    fail(`--tag must match v${version}, got ${JSON.stringify(tag)}`)
  }
  const commit = String(releaseSha ?? '').toLowerCase()
  if (!SHA_PATTERN.test(commit)) {
    fail('--release-sha must be a 40-64 character hexadecimal Git commit')
  }
  if (!repo || !REPO_PATTERN.test(repo)) {
    fail(`--repo must be OWNER/REPO, got ${JSON.stringify(repo)}`)
  }

  const root = path.resolve(repoDir)
  const feedsDir = path.join(root, 'feeds')
  if (!fs.existsSync(feedsDir) || !fs.statSync(feedsDir).isDirectory()) {
    fail(`feeds directory not found: ${feedsDir}`)
  }

  const names = fs.readdirSync(feedsDir).filter(name => name.endsWith('.json')).sort()
  if (!names.length) fail(`no JSON feeds found in ${feedsDir}`)

  const outputDir = path.resolve(outDir)
  fs.mkdirSync(outputDir, { recursive: true })

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-eol-release-feeds-'))
  try {
    const stageFeedsDir = path.join(stageDir, 'feeds')
    fs.mkdirSync(stageFeedsDir, { recursive: true })

    const feedRecords = []
    for (const name of names) {
      const sourcePath = path.join(feedsDir, name)
      const bytes = fs.readFileSync(sourcePath)
      const document = JSON.parse(bytes.toString('utf8'))
      assertValidFeedDocument(document, sourcePath)
      fs.writeFileSync(path.join(stageFeedsDir, name), bytes)
      feedRecords.push({
        publisher: document.publisher,
        generated: document.generated,
        url: `https://raw.githubusercontent.com/${repo}/${commit}/feeds/${name}`,
        sha256: sha256(bytes),
      })
    }

    const publication = {
      schema: 'model-eol/publication@0.1',
      version,
      tag,
      published_commit: commit,
      feeds: feedRecords,
    }
    const publicationText = `${JSON.stringify(publication, null, 2)}\n`
    const publicationBytes = Buffer.from(publicationText, 'utf8')
    const publicationName = `model-eol-publication-${tag}.json`
    const publicationOut = path.join(outputDir, publicationName)
    fs.writeFileSync(publicationOut, publicationBytes)
    fs.writeFileSync(path.join(stageDir, 'publication.json'), publicationBytes)

    const archiveName = `model-eol-feeds-${tag}.tar.gz`
    const archiveOut = path.join(outputDir, archiveName)
    const tarResult = spawnSync('tar', ['-czf', archiveOut, '-C', stageDir, 'publication.json', 'feeds'], {
      encoding: 'utf8',
    })
    if (tarResult.error || tarResult.status !== 0) {
      const detail = (tarResult.stderr || tarResult.error?.message || '').trim() || `exit ${tarResult.status}`
      throw new Error(`tar failed while building ${archiveName}: ${detail}`)
    }

    const archiveBytes = fs.readFileSync(archiveOut)
    const checksumsName = `model-eol-feeds-${tag}-SHA256SUMS.txt`
    const checksumsOut = path.join(outputDir, checksumsName)
    const checksumLines = [
      `${sha256(archiveBytes)}  ${archiveName}`,
      `${sha256(publicationBytes)}  ${publicationName}`,
    ].sort()
    fs.writeFileSync(checksumsOut, `${checksumLines.join('\n')}\n`)

    return {
      publicationPath: publicationOut,
      archivePath: archiveOut,
      checksumsPath: checksumsOut,
      feedsCount: feedRecords.length,
    }
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true })
  }
}

function main(argv) {
  const { values, positionals } = parseCliArgs({
    args: argv,
    options: {
      'out-dir': { type: 'string' },
      version: { type: 'string' },
      tag: { type: 'string' },
      'release-sha': { type: 'string' },
      repo: { type: 'string' },
      'repo-dir': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    help: usage(),
  })
  if (values.help) {
    console.log(usage())
    return 0
  }
  if (positionals.length) fail(`unexpected positional argument: ${positionals[0]}`)

  const result = buildReleaseFeeds({
    repoDir: values['repo-dir'] ?? DEFAULT_ROOT,
    outDir: values['out-dir'],
    version: values.version,
    tag: values.tag,
    releaseSha: values['release-sha'],
    repo: values.repo ?? DEFAULT_REPO,
  })
  console.log(`built release feed bundle (${result.feedsCount} feeds): ${path.basename(result.archivePath)}, ${path.basename(result.publicationPath)}`)
  return 0
}

if (path.resolve(process.argv[1] ?? '') === path.resolve(import.meta.filename)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`release feed bundle failed: ${error.message}`)
    process.exitCode = error.exitCode ?? 1
  }
}
