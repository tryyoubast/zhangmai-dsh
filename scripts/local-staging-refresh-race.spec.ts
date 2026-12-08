/** Refresh acceptance rejects stale families and joins its owned coordinator on failures. */
import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { assertRefreshFamilyCounts, createRefreshRaceBarrier, verifyRefreshReplayAfterRace } from '../deploy/local-test/refresh-race.ts'

const name = 'p0_refresh_race_0123456789abcdef01234567'
const valid = { families: 1, tokens: 2, activeTokens: 0, unrevokedTokens: 0, replayAudits: 1 }

function coordinator(body = '') {
  return spawn(process.execPath, ['-e', `
    const readline = require('node:readline')
    const input = readline.createInterface({ input: process.stdin })
    console.log('READY ${name}')
    input.on('line', command => {
      ${body}
      if (command === 'wait-first') console.log('FIRST_BLOCKED')
      if (command === 'wait-second') console.log('SECOND_BLOCKED')
      if (command === 'release') console.log('RELEASED')
      if (command === 'dispose') { console.log('DISPOSED'); input.close() }
    })
    input.on('close', () => process.exit(0))
  `], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
}

describe('refresh family evidence', () => {
  it('accepts only the complete revocation and single audit result', () => {
    expect(assertRefreshFamilyCounts(valid)).toEqual(valid)
  })

  it('rejects a used or expired token that has never been revoked', () => {
    expect(() => assertRefreshFamilyCounts({ ...valid, unrevokedTokens: 1 })).toThrow('family counts')
  })

  for (const [key, value] of Object.entries({ families: 2, tokens: 3, activeTokens: 1, replayAudits: 2 })) {
    it(`rejects unexpected ${key}`, () => {
      expect(() => assertRefreshFamilyCounts({ ...valid, [key]: value })).toThrow('family counts')
    })
  }

  it('rejects missing or nonnumeric evidence without printing it', () => {
    expect(() => assertRefreshFamilyCounts({ ...valid, unrevokedTokens: 'secret-placeholder' })).toThrow('family counts')
    expect(() => assertRefreshFamilyCounts({})).toThrow('family counts')
  })

  it('checks revocation before extra requests can repair a broken race', async () => {
    let requests = 0
    await expect(verifyRefreshReplayAfterRace(
      async () => ({ ...valid, unrevokedTokens: requests === 0 ? 2 : 0 }),
      async () => { requests++; return { status: 401, body: { error: 'invalid_refresh_token' } } },
    )).rejects.toThrow('family counts')
    expect(requests).toBe(0)
  })

  it('checks the replacement before the ancestor and verifies audit counts again', async () => {
    const order: string[] = []
    const result = await verifyRefreshReplayAfterRace(
      async () => { order.push('inspect'); return valid },
      async (which) => { order.push(which); return { status: 401, body: { error: 'invalid_refresh_token' } } },
    )
    expect(order).toEqual(['inspect', 'replacement', 'original', 'inspect'])
    expect(result).toEqual({ counts: valid, replayStatuses: [401, 401] })
  })

  it('rejects a duplicate audit caused by a later request', async () => {
    let requests = 0
    await expect(verifyRefreshReplayAfterRace(
      async () => ({ ...valid, replayAudits: requests === 0 ? 1 : 2 }),
      async () => { requests++; return { status: 401, body: { error: 'invalid_refresh_token' } } },
    )).rejects.toThrow('family counts')
  })
})

describe('refresh race coordinator lifecycle', () => {
  it('requires both observed lock waits and joins graceful cleanup', async () => {
    const child = coordinator()
    const barrier = await createRefreshRaceBarrier(child)
    try {
      expect(barrier.name).toBe(name)
      await barrier.waitForFirstRequest()
      await barrier.waitForSecondRequest()
      await barrier.release()
      await barrier.release()
    } finally { await barrier.dispose() }
    expect(child.exitCode).toBe(0)
  })

  it('rejects spawn failure without an unhandled error', async () => {
    const child = spawn('dsh-absent-coordinator-command', [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    await expect(createRefreshRaceBarrier(child)).rejects.toThrow('coordinator')
  })

  it('rejects early EOF and joins the exited process', async () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    await expect(createRefreshRaceBarrier(child)).rejects.toThrow('coordinator')
    expect(child.exitCode).toBe(0)
  })

  it('fails if the second request never reaches the family lock', async () => {
    const child = coordinator("if (command === 'wait-second') { console.log('FAILED wait-second'); return }")
    const barrier = await createRefreshRaceBarrier(child)
    await barrier.waitForFirstRequest()
    await expect(barrier.waitForSecondRequest()).rejects.toThrow('coordinator')
    await expect(barrier.dispose()).rejects.toThrow('coordinator')
    expect(child.exitCode).toBe(0)
  })

  it('bounds a silent protocol response and closes stdin on failure', async () => {
    const child = coordinator("if (command === 'wait-second') return")
    const barrier = await createRefreshRaceBarrier(child, { timeoutMs: 1_000 })
    await expect(barrier.waitForSecondRequest()).rejects.toThrow('timed out')
    await expect(barrier.dispose()).rejects.toThrow('coordinator')
    expect(child.exitCode).toBe(0)
  })

  it('reports cleanup failure while still joining the child', async () => {
    const child = coordinator("if (command === 'dispose') { console.log('FAILED cleanup'); return }")
    const barrier = await createRefreshRaceBarrier(child)
    await expect(barrier.dispose()).rejects.toThrow('coordinator')
    expect(child.exitCode).toBe(0)
  })

  for (const rejects of [true, false]) {
    it(`joins a stuck CLI even when container stop ${rejects ? 'fails' : 'does not stop the CLI'}`, async () => {
      const child = spawn(process.execPath, ['-e', `
        process.on('SIGTERM', () => {})
        console.log('READY ${name}')
        process.stdin.on('data', () => console.log('DISPOSED'))
        setInterval(() => {}, 1000)
      `], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      const done = new Promise<void>((resolve) => { child.once('close', () => { resolve() }) })
      let stopped = false
      const barrier = await createRefreshRaceBarrier(child, { cleanupTimeoutMs: 100, stop: async () => {
        stopped = true
        if (rejects) throw new Error('Simulated stop failure')
      } })
      try {
        await expect(barrier.dispose()).rejects.toThrow('coordinator cleanup')
        expect(stopped).toBe(true)
        expect(child.signalCode).not.toBeNull()
      } finally { child.kill('SIGKILL'); await done }
    })
  }
})
