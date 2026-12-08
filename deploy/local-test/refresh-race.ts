/** Verify refresh replay evidence and own the test coordinator's bounded lifecycle. */
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'

/** Only aggregate test-family counts can enter acceptance evidence. */
export interface RefreshFamilyCounts {
  readonly families: number
  readonly tokens: number
  readonly activeTokens: number
  readonly unrevokedTokens: number
  readonly replayAudits: number
}

/** Validate complete family revocation independently of token expiry or consumption.
 * @param value - Read-only inspector result.
 * @returns Whitelisted counts matching the contested-token fixture.
 */
export function assertRefreshFamilyCounts(value: Record<string, unknown>): RefreshFamilyCounts {
  const expected = { families: 1, tokens: 2, activeTokens: 0, unrevokedTokens: 0, replayAudits: 1 }
  for (const [key, count] of Object.entries(expected)) {
    if (value[key] !== count) throw new Error('Refresh replay family counts do not prove complete revocation')
  }
  return expected
}

/** Verify revocation before follow-up requests could mask a broken concurrent replay.
 * @param inspect - Read the contested family's current aggregate state.
 * @param replay - Send one credential selected by its role, without exposing its value.
 * @returns Whitelisted counts and HTTP statuses after both rejected follow-up requests.
 */
export async function verifyRefreshReplayAfterRace(
  inspect: () => Promise<Record<string, unknown>>,
  replay: (which: 'replacement' | 'original') => Promise<{ status: number; body: unknown }>,
): Promise<{ counts: RefreshFamilyCounts; replayStatuses: number[] }> {
  assertRefreshFamilyCounts(await inspect())
  const replayStatuses: number[] = []
  for (const which of ['replacement', 'original'] as const) {
    const response = await replay(which)
    const body = response.body
    if (response.status !== 401 || body === null || typeof body !== 'object' || Array.isArray(body)
      || !('error' in body) || body.error !== 'invalid_refresh_token') {
      throw new Error('Refresh replay response must be 401 invalid_refresh_token')
    }
    replayStatuses.push(response.status)
  }
  return { counts: assertRefreshFamilyCounts(await inspect()), replayStatuses }
}

/** Lock observations and cleanup belong to one isolated coordinator process. */
export interface RefreshRaceBarrier {
  readonly name: string
  waitForFirstRequest(): Promise<void>
  waitForSecondRequest(): Promise<void>
  release(): Promise<void>
  dispose(): Promise<void>
}

/** Establish the coordinator protocol and join cleanup on every failure.
 * @param child - Owned coordinator with piped stdin/stdout/stderr.
 * @param options - Bounded protocol waits and an owner-supplied container stop fallback.
 * @returns A single barrier whose disposal waits for process exit.
 */
export async function createRefreshRaceBarrier(child: ChildProcessWithoutNullStreams, options: {
  timeoutMs?: number
  cleanupTimeoutMs?: number
  stop?: () => Promise<void>
} = {}): Promise<RefreshRaceBarrier> {
  const timeoutMs = options.timeoutMs ?? 30_000
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 10_000
  const lines = createInterface({ input: child.stdout })
  const iterator = lines[Symbol.asyncIterator]()
  let fault: Error | undefined
  let closed = false
  let released = false
  let rejectFault!: (error: Error) => void
  const failed = new Promise<never>((_, reject) => { rejectFault = reject })
  // Failure may arrive between protocol commands; the next command still observes it.
  void failed.catch(() => {})
  function fail(): void {
    fault ??= new Error('Refresh race coordinator failed')
    rejectFault(fault)
  }
  const done = new Promise<number>(resolve => {
    child.once('close', code => { closed = true; resolve(code ?? 1) })
  })
  child.once('error', fail)
  child.stdin.on('error', fail)
  child.stdout.on('error', fail)
  child.stderr.resume()

  async function bounded<T>(work: Promise<T>, milliseconds: number, observeFailure = true): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([work, ...(observeFailure ? [failed] : []), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Refresh race coordinator timed out')), milliseconds)
      })])
    } catch (error) {
      fault ??= new Error('Refresh race coordinator failed')
      throw error
    } finally { clearTimeout(timer) }
  }

  async function line(deadline = timeoutMs): Promise<string> {
    if (fault) throw fault
    const value = await bounded(iterator.next(), deadline)
    if (value.done || value.value.startsWith('FAILED ')) {
      fail()
      throw fault
    }
    return value.value
  }

  async function send(command: string, expected: string): Promise<void> {
    if (fault || closed) throw fault ?? new Error('Refresh race coordinator exited early')
    await bounded(new Promise<void>((resolve, reject) => {
      child.stdin.write(`${command}\n`, error => error ? reject(new Error('Refresh race coordinator input closed')) : resolve())
    }), timeoutMs)
    if (await line() !== expected) {
      fail()
      throw fault
    }
  }

  async function join(): Promise<void> {
    child.stdin.end()
    try {
      if (await bounded(done, cleanupTimeoutMs, false) !== 0) throw new Error('Refresh race coordinator cleanup failed')
    } catch {
      if (!closed) {
        try {
          if (options.stop) await bounded(options.stop(), cleanupTimeoutMs, false)
        } catch {
          // Stop may fail before Docker created the named container; the owned CLI still needs joining.
        } finally {
          if (!closed) child.kill('SIGKILL')
        }
        await bounded(done, cleanupTimeoutMs, false)
      }
      throw new Error('Refresh race coordinator cleanup failed')
    } finally { lines.close() }
  }

  let name: string
  try {
    const ready = await line(30_000)
    if (!/^READY p0_refresh_race_[0-9a-f]{24}$/u.test(ready)) throw new Error('Refresh race coordinator sent an invalid fixture name')
    name = ready.slice(6)
  } catch (error) {
    await join()
    throw error
  }
  let disposal: Promise<void> | undefined
  return {
    name,
    waitForFirstRequest: () => send('wait-first', 'FIRST_BLOCKED'),
    waitForSecondRequest: () => send('wait-second', 'SECOND_BLOCKED'),
    async release() {
      if (released) return
      await send('release', 'RELEASED')
      released = true
    },
    dispose() {
      disposal ??= (async () => {
        try {
          if (fault) throw fault
          await send('dispose', 'DISPOSED')
        } finally { await join() }
      })()
      return disposal
    },
  }
}
