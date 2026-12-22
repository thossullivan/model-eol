#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildReleaseFeeds } from './build-release-feeds.mjs'

const root = path.resolve(import.meta.dirname, '..')
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg)
  console.log(`ok: ${msg}`)
}
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'model-eol-release-feeds-test-'))
try {
  // Build a synthetic repo directory so assertions never depend on live feed values.
  const synthRepo = path.join(tempRoot, 'synth-repo')
  fs.mkdirSync(path.join(synthRepo, 'feeds'), { recursive: true })
  const synthFeed = `${JSON.stringify({
    spec: 'model-eol/0.1',
    publisher: 'openai',
    generated: '2026-06-01T00:00:00Z',
    source: 'https://example.invalid/deprecations',
    models: [
      { id: 'synth-old', shutdown: '2026-07-01', replacement: 'synth-new' },
      { id: 'synth-new' },
    ],
  }, null, 2)}\n`
  fs.writeFileSync(path.join(synthRepo, 'feeds', 'openai.json'), synthFeed)

  const commit = 'a'.repeat(40)
  const outDir = path.join(tempRoot, 'dist')
  const built = buildReleaseFeeds({
    repoDir: synthRepo,
    outDir,
    version: '1.2.3',
    releaseSha: commit,
    repo: 'example/model-eol',
  })
  assert(built.feedsCount === 1, 'synthetic bundle packaged 1 feed')

  const pubBytes = fs.readFileSync(built.publicationPath)
  const pub = JSON.parse(pubBytes.toString('utf8'))
  assert(pub.schema === 'model-eol/publication@0.1', 'publication manifest uses model-eol/publication@0.1 schema')
  assert(pub.version === '1.2.3' && pub.tag === 'v1.2.3', 'publication manifest records version and tag')
  assert(pub.published_commit === commit, 'publication manifest records release commit')
  assert(pub.feeds.length === 1 && pub.feeds[0].url === `https://raw.githubusercontent.com/example/model-eol/${commit}/feeds/openai.json`, 'feed URL points to immutable release commit')
  assert(pub.feeds[0].sha256 === sha256(Buffer.from(synthFeed, 'utf8')), 'feed sha256 matches exact bytes')

  // Extract tarball and verify offline publication.json + feeds/ layout matches downstream expectations.
  const extractDir = path.join(tempRoot, 'extracted')
  fs.mkdirSync(extractDir)
  const untar = spawnSync('tar', ['-xzf', built.archivePath, '-C', extractDir], { encoding: 'utf8' })
  assert(untar.status === 0, 'release feeds tarball extracts cleanly')
  const bundledPub = fs.readFileSync(path.join(extractDir, 'publication.json'))
  assert(bundledPub.equals(pubBytes), 'tarball publication.json matches standalone manifest byte-for-byte')
  const bundledFeed = fs.readFileSync(path.join(extractDir, 'feeds', 'openai.json'))
  assert(sha256(bundledFeed) === pub.feeds[0].sha256, 'tarball feeds/openai.json matches manifest sha256')

  // Verify SHA256SUMS.txt covers both artifacts accurately.
  const sums = fs.readFileSync(built.checksumsPath, 'utf8').trim().split('\n')
  assert(sums.length === 2, 'SHA256SUMS.txt lists both bundle assets')
  for (const line of sums) {
    const [digest, filename] = line.split('  ')
    const actual = sha256(fs.readFileSync(path.join(outDir, filename)))
    assert(digest === actual, `SHA256SUMS matches ${filename}`)
  }

  // Verify committed feeds bundle cleanly without asserting live feed counts or dates.
  const committedOut = path.join(tempRoot, 'committed-dist')
  const committedBuilt = buildReleaseFeeds({
    repoDir: root,
    outDir: committedOut,
    version: '0.16.0',
    releaseSha: 'b'.repeat(40),
  })
  const committedPub = JSON.parse(fs.readFileSync(committedBuilt.publicationPath, 'utf8'))
  assert(committedPub.feeds.length > 0, 'committed feeds bundle builds with at least one feed')

  // Invalid inputs are refused.
  for (const [label, opts] of [
    ['non-semver version', { repoDir: synthRepo, outDir, version: 'v1.2.3', releaseSha: commit }],
    ['mismatched tag', { repoDir: synthRepo, outDir, version: '1.2.3', tag: 'v1.2.4', releaseSha: commit }],
    ['short sha', { repoDir: synthRepo, outDir, version: '1.2.3', releaseSha: 'abc' }],
    ['invalid repo', { repoDir: synthRepo, outDir, version: '1.2.3', releaseSha: commit, repo: 'bad repo' }],
  ]) {
    let threw = false
    try {
      buildReleaseFeeds(opts)
    } catch {
      threw = true
    }
    assert(threw, `refuses ${label}`)
  }
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
