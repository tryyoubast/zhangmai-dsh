/** Coordinate one refresh replay through the isolated staging database lock table. */
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { setTimeout as pause } from 'node:timers/promises'
import { readFile } from 'node:fs/promises'

const { Client } = createRequire(new URL('../../packages/database/database-postgres/package.json', import.meta.url))('pg')
const host = process.env.DSH_NOVEL_DATABASE_HOST ?? 'postgres'
const secretDirectory = process.env.DSH_NOVEL_SECRET_DIRECTORY ?? '/run/secrets'
const [userId, sessionId] = process.argv.slice(2)
const uuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value ?? '')
if (host !== 'postgres' || !uuid(userId) || !uuid(sessionId)) throw new Error('Refresh race coordination requires isolated staging UUID locators')

const client = new Client({
  host, port: Number(process.env.DSH_NOVEL_DATABASE_PORT ?? '5432'), database: 'dsh_staging_test', user: 'staging_migrator',
  password: (await readFile(`${secretDirectory}/migrator-password`, 'utf8')).trim(),
  connectionTimeoutMillis: 5_000, statement_timeout: 5_000, lock_timeout: 5_000,
})
const suffix = randomBytes(12).toString('hex')
const functionName = `p0_refresh_race_${suffix}`
const barrierKey = BigInt(`0x${randomBytes(6).toString('hex')}`)
const input = createInterface({ input: process.stdin })
const abort = new AbortController()
const stop = () => { process.exitCode = 1; abort.abort(); input.close() }
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
const watchdog = setTimeout(stop, 120_000)
watchdog.unref()
let lockHeld = false
let functionCreated = false
let triggerCreated = false

async function lockIsWaiting(key) {
  const result = await client.query(`SELECT EXISTS (
    SELECT 1 FROM pg_stat_activity activity JOIN pg_locks lock ON lock.pid=activity.pid
    CROSS JOIN LATERAL (SELECT $1::bigint AS key) target
    WHERE activity.application_name='dsh-novel-api-auth' AND NOT lock.granted AND lock.locktype='advisory'
      AND lock.classid::bigint=((target.key >> 32) & 4294967295)
      AND lock.objid::bigint=(target.key & 4294967295) AND lock.objsubid=1
  ) AS blocked`, [key.toString()])
  return result.rows[0]?.blocked === true
}

async function waitForLock(key) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    abort.signal.throwIfAborted()
    if (await lockIsWaiting(key)) return
    await pause(25, undefined, { signal: abort.signal })
  }
  throw new Error('Refresh race database lock wait timed out')
}

async function release() {
  if (!lockHeld) return
  await client.query('SELECT pg_advisory_unlock($1::bigint)', [barrierKey.toString()])
  lockHeld = false
}

async function cleanup() {
  const failures = []
  try { await release() } catch (error) { failures.push(error) }
  if (triggerCreated) {
    try {
      await client.query(`DROP TRIGGER IF EXISTS ${functionName} ON auth.refresh_tokens`)
      triggerCreated = false
    } catch (error) { failures.push(error) }
  }
  if (functionCreated) {
    try {
      await client.query(`DROP FUNCTION IF EXISTS auth.${functionName}()`)
      functionCreated = false
    } catch (error) { failures.push(error) }
  }
  if (failures.length > 0) throw new Error('Refresh race fixture cleanup failed')
}

try {
  await client.connect()
  const login = (await client.query(`SELECT rolsuper,rolbypassrls,
    ARRAY(SELECT rolname::text FROM pg_roles WHERE rolname<>session_user AND pg_has_role(session_user,oid,'MEMBER')) AS memberships
    FROM pg_roles WHERE rolname=session_user`)).rows[0]
  if (login.rolsuper || login.rolbypassrls || login.memberships.length !== 1 || login.memberships[0] !== 'dsh_migrator') {
    throw new Error('Refresh race coordination requires the restricted staging migrator')
  }
  await client.query('SET ROLE dsh_migrator')
  const rows = await client.query(`SELECT id,family_id FROM auth.refresh_tokens
    WHERE user_id=$1 AND session_id=$2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at>now()
    ORDER BY created_at DESC LIMIT 2`, [userId, sessionId])
  if (rows.rows.length !== 1) throw new Error('Refresh race requires exactly one active session token')
  const tokenId = rows.rows[0].id
  const familyId = rows.rows[0].family_id
  const familyLock = (await client.query("SELECT hashtextextended('dsh:auth:refresh-family:' || $1::text,0)::text AS key", [familyId])).rows[0].key
  await client.query('SELECT pg_advisory_lock($1::bigint)', [barrierKey.toString()])
  lockHeld = true
  await client.query(`CREATE FUNCTION auth.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.id='${tokenId}'::uuid THEN PERFORM pg_advisory_xact_lock(${barrierKey.toString()}::bigint); END IF;
    RETURN NEW; END $$`)
  functionCreated = true
  await client.query(`CREATE TRIGGER ${functionName} BEFORE UPDATE ON auth.refresh_tokens
    FOR EACH ROW EXECUTE FUNCTION auth.${functionName}()`)
  triggerCreated = true
  console.log(`READY ${functionName}`)

  for await (const command of input) {
    if (command === 'wait-first') {
      await waitForLock(barrierKey)
      console.log('FIRST_BLOCKED')
    } else if (command === 'wait-second') {
      await waitForLock(familyLock)
      console.log('SECOND_BLOCKED')
    } else if (command === 'release') {
      await release()
      console.log('RELEASED')
    } else if (command === 'dispose') {
      await cleanup()
      console.log('DISPOSED')
      break
    } else {
      throw new Error('Unknown refresh race coordination command')
    }
  }
} catch {
  console.log('FAILED coordinator')
  process.exitCode = 1
} finally {
  try { await cleanup() } catch { process.exitCode = 1 }
  await client.end().catch(() => { process.exitCode = 1 })
  clearTimeout(watchdog)
  input.close()
  process.removeListener('SIGTERM', stop)
  process.removeListener('SIGINT', stop)
}
