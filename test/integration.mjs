import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

async function waitFor(description, predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  let lastValue
  while (Date.now() < deadline) {
    lastValue = await predicate()
    if (lastValue) return lastValue
    await sleep(250)
  }
  throw new Error(`Timed out waiting for ${description}; last=${JSON.stringify(lastValue)}`)
}

const testDir = mkdtempSync(join(tmpdir(), 'dsh-keep-awake-test-'))
const cleanups = []
let tool
const ctx = {
  tools: {
    register(definition) {
      tool = definition
      return () => {}
    },
  },
  effect(callback) {
    const disposer = callback()
    if (typeof disposer === 'function') cleanups.push(disposer)
    return () => {}
  },
  logger: { info() {}, warn() {} },
}

try {
  apply(ctx, {
    autoStart: false,
    dataDir: testDir,
    pollSeconds: 1,
    idleThresholdSeconds: 2,
    minActionIntervalSeconds: 1,
  })

  assert.equal(tool.name, 'keep_awake')
  assert.deepEqual(tool.parameters.required, ['action'])
  assert.equal(typeof tool.output.render, 'function')

  let status = await tool.execute({ action: 'status' }, {})
  assert.equal(status.control, 'paused')
  assert.equal(status.workerRunning, false)
  assert.match(tool.output.render({}, status)[0].text, /paused/i)

  status = await tool.execute({ action: 'resume' }, {})
  assert.equal(status.control, 'running')
  const firstPid = status.workerPid
  assert.ok(Number.isInteger(firstPid))
  const startingText = tool.output.render({}, {
    ...status,
    state: 'Starting',
    updatedAt: null,
    onAc: null,
    locked: null,
    idleSeconds: null,
    nudgeCount: null,
  })[0].text
  assert.match(startingText, /waiting for the worker's first status report/)
  assert.doesNotMatch(startingText, /battery|nudges: 0/)

  status = await waitFor('worker heartbeat', async () => {
    const current = await tool.execute({ action: 'status' }, {})
    return current.state === 'Active' ? current : null
  })
  assert.equal(status.onAc, true)
  assert.equal(status.locked, false)
  assert.equal(status.lastError, null)
  assert.match(tool.output.render({}, status)[0].text, /nudges: \d+/)
  assert.ok(existsSync(join(testDir, 'status.json')))
  assert.ok(existsSync(join(testDir, 'keep-awake.log')))
  assert.ok(readFileSync(join(testDir, 'config.json'), 'utf8').includes('"PollSeconds": 1'))

  status = await tool.execute({ action: 'pause' }, {})
  assert.equal(status.control, 'paused')
  assert.equal(status.workerRunning, false)
  await sleep(500)
  assert.equal((await tool.execute({ action: 'status' }, {})).workerRunning, false)

  status = await tool.execute({ action: 'resume' }, {})
  assert.equal(status.control, 'running')
  assert.ok(Number.isInteger(status.workerPid))
  assert.notEqual(status.workerPid, firstPid)
  const secondPid = status.workerPid

  status = await waitFor('second worker heartbeat', async () => {
    const current = await tool.execute({ action: 'status' }, {})
    return current.workerRunning && current.state === 'Active' ? current : null
  })
  assert.equal(status.workerPid, secondPid)
  assert.equal(status.lastError, null)
  const observedNudges = status.nudgeCount

  for (const cleanup of cleanups.reverse()) cleanup()
  await sleep(1000)
  status = await tool.execute({ action: 'status' }, {})
  assert.equal(status.workerRunning, false)
  assert.equal(status.control, 'stopped')

  console.log('integration test passed')
  console.log(JSON.stringify({
    firstPid,
    secondPid,
    nudgesObserved: observedNudges,
    lastState: status.state,
  }))
} finally {
  for (const cleanup of cleanups.reverse()) {
    try { cleanup() } catch {}
  }
  await sleep(500)
  try {
    rmSync(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  } catch (error) {
    console.warn(`Could not remove test directory ${testDir}: ${error}`)
  }
}
