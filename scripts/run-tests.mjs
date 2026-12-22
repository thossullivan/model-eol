#!/usr/bin/env node
// Parallel test runner for the repository's independent Node test suites.
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')

// Slowest suites start first so they do not form a long tail at the end of a parallel run.
const SUITES = [
  'test/run.mjs',
  'bot/test/run.mjs',
  'bot/test/package.mjs',
  'scripts/test-e2e-changed.mjs',
  'refresh/test/run.mjs',
  'scripts/test-verify.mjs',
  'scripts/test-document-validation.mjs',
  'scripts/test-receipts.mjs',
  'scripts/test-public-site.mjs',
  'scripts/test-action-contract.mjs',
  'scripts/test-native-scanner.mjs',
  'scripts/test-release-feeds.mjs',
  'scripts/test-eval-harness.mjs',
  'scripts/test-feed-changelog.mjs',
  'refresh/test/markdown.mjs',
  'refresh/test/vertex-markdown.mjs',
  'refresh/test/mistral-html.mjs',
  'refresh/test/representations.mjs',
  'refresh/test/azure-markdown.mjs',
  'refresh/test/azure-models-api.mjs',
  'refresh/test/bedrock-models-api.mjs',
  'refresh/test/shapes.mjs',
]

function parseJobs(argv, env) {
  let raw = env.MODEL_EOL_TEST_JOBS
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--serial') return 1
    if (arg === '--jobs' || arg === '-j') {
      raw = argv[++index]
      continue
    }
    if (arg.startsWith('--jobs=')) {
      raw = arg.slice('--jobs='.length)
      continue
    }
    throw new Error(`unknown option: ${arg}`)
  }
  if (raw === undefined || raw === '') return Math.max(1, Math.min(os.availableParallelism(), SUITES.length))
  if (!/^[1-9]\d*$/.test(String(raw))) throw new Error(`--jobs must be a positive integer, got: ${raw}`)
  return Math.min(Number(raw), SUITES.length)
}

function runSuite(suite) {
  return new Promise(resolve => {
    const started = performance.now()
    const child = spawn(process.execPath, [path.join(ROOT, suite)], {
      cwd: ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout = []
    const stderr = []
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.on('error', error => {
      resolve({
        suite,
        code: 1,
        seconds: (performance.now() - started) / 1000,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: `${Buffer.concat(stderr).toString('utf8')}\n${error.message}`.trim(),
      })
    })
    child.on('close', (code, signal) => {
      resolve({
        suite,
        code: code ?? 1,
        signal,
        seconds: (performance.now() - started) / 1000,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      })
    })
  })
}

let jobs
try {
  jobs = parseJobs(process.argv.slice(2), process.env)
} catch (error) {
  console.error(`run-tests failed: ${error.message}`)
  process.exit(2)
}

const started = performance.now()
let cursor = 0
const failed = []

async function worker() {
  while (cursor < SUITES.length) {
    const suite = SUITES[cursor++]
    const result = await runSuite(suite)
    if (result.code === 0) {
      console.log(`ok: ${suite} (${result.seconds.toFixed(1)}s)`)
    } else {
      failed.push(result)
      const status = result.signal ? `signal ${result.signal}` : `exit ${result.code}`
      console.error(`FAIL: ${suite} (${status}, ${result.seconds.toFixed(1)}s)`)
      if (result.stdout.trim()) console.error(result.stdout.trimEnd())
      if (result.stderr.trim()) console.error(result.stderr.trimEnd())
    }
  }
}

await Promise.all(Array.from({ length: jobs }, () => worker()))

const elapsed = ((performance.now() - started) / 1000).toFixed(1)
if (failed.length) {
  console.error(`\n${failed.length} of ${SUITES.length} test suites failed in ${elapsed}s (jobs=${jobs}): ${failed.map(item => item.suite).join(', ')}`)
  process.exit(1)
}
console.log(`\nAll ${SUITES.length} test suites passed in ${elapsed}s (jobs=${jobs}).`)
