import { atom, read, update } from 'claude-code'
import type { EngineInterface, HttpResponse, Register, SessionRateLimit } from 'claude-code'

import type { Row } from '../types'

const TICK_MS = 30_000
const READING_FRESH_MS = 120_000
const RETRY_FIRST_MS = 120_000
const RETRY_MAX_MS = 960_000
const READING_KEY = 'reading'
const ATTEMPT_KEY = 'attempt'
const CLAIM_SETTLE_MS = 300
const SESSION_KEY_PREFIX = 'session:'
const SESSION_KEEP_MS = 30 * 86_400_000
const CLAIM_JITTER_MS = 700
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const FETCH_WAIT_MS = 30_000

const costUsd = atom({ plugin: 'plan-limits', key: 'costUsd' } as const, null)

const WINDOW_LABELS: Record<string, string> = {
  five_hour: '5h',
  seven_day: 'Week',
  seven_day_opus: 'Week Opus',
  seven_day_sonnet: 'Week Sonnet',
  seven_day_oauth_apps: 'Week apps',
  spend_limit: 'Credits',
}

type Json = Record<string, unknown>

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined
}

function money(amount: number, currency: string): string {
  return currency === 'USD' ? `$${amount.toFixed(2)}` : `${amount.toFixed(2)} ${currency}`
}

function fromUsage(body: Json): Row[] {
  const out: Row[] = []
  for (const [key, label] of Object.entries(WINDOW_LABELS)) {
    const w = body[key]
    if (!isObject(w)) continue
    const percent = num(w.utilization)
    if (percent === null) continue
    out.push({ label, percent, resetsAt: str(w.resets_at) })
  }

  const limits = Array.isArray(body.limits) ? body.limits : []
  for (const l of limits) {
    if (!isObject(l)) continue
    const scope = isObject(l.scope) ? l.scope : {}
    const model = isObject(scope.model) ? str(scope.model.display_name) : undefined
    const surface = isObject(scope.surface) ? str(scope.surface.display_name) : undefined
    const period = str(l.group)
    const name = model ?? surface
    let label: string | undefined
    if (name) label = period === 'weekly' ? `Week ${name}` : name
    else if (str(l.kind) === 'spend') label = `Credits${period ? ` · ${period}` : ''}`
    if (!label) continue
    out.push({ label, percent: num(l.percent), resetsAt: str(l.resets_at) })
  }

  for (const value of Object.values(body)) {
    if (!isObject(value)) continue
    const limit = num(value.limit_dollars)
    const used = num(value.used_dollars)
    if (limit === null && used === null) continue
    const detail =
      used !== null && limit !== null
        ? `${money(used, 'USD')} of ${money(limit, 'USD')}`
        : used !== null
          ? `${money(used, 'USD')} used`
          : undefined
    out.push({
      label: str(value.label) ?? 'Credits',
      percent: num(value.utilization) ?? (used !== null && limit ? (used / limit) * 100 : null),
      resetsAt: str(value.resets_at),
      detail,
    })
  }

  const extra = body.extra_usage
  if (isObject(extra) && extra.is_enabled === true) {
    const currency = str(extra.currency) ?? 'USD'
    const limit = num(extra.monthly_limit)
    const used = num(extra.used_credits)
    const detail =
      used !== null && limit !== null
        ? `${money(used / 100, currency)} of ${money(limit / 100, currency)}`
        : used !== null
          ? `${money(used / 100, currency)} used this month`
          : undefined
    out.push({ label: 'Extra usage', percent: num(extra.utilization), detail })
  }

  return out
}

function fromSession(list: readonly SessionRateLimit[]): Row[] {
  return list.map(l => ({
    label: WINDOW_LABELS[l.kind] ?? l.kind.replace(/_/g, ' '),
    percent: l.percentUsed,
    resetsAt: l.resetsAt,
  }))
}

type Fetched = { rows: Row[] } | { failure: string; retryAfterMs?: number }

async function fetchWithin($: EngineInterface, handle: string): Promise<HttpResponse | null> {
  const giveUp = new AbortController()
  const deadline = $.clock.sleep(FETCH_WAIT_MS, { signal: giveUp.signal }).then(
    () => null,
    () => null,
  )
  try {
    return await Promise.race([
      $.http.fetch(USAGE_URL, { auth: handle, headers: { 'anthropic-beta': 'oauth-2025-04-20' } }),
      deadline,
    ])
  } finally {
    giveUp.abort()
  }
}

async function fetchUsage($: EngineInterface, handle: string): Promise<Fetched> {
  try {
    const res = await fetchWithin($, handle)
    if (!res) return { failure: 'no response' }
    if (!res.ok) {
      const seconds = Number(res.headers['retry-after'])
      return {
        failure: `HTTP ${res.status}`,
        retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined,
      }
    }
    const body: unknown = JSON.parse(res.text)
    const parsed = isObject(body) ? fromUsage(body) : []
    return parsed.length > 0 ? { rows: parsed } : { failure: 'no limits in response' }
  } catch {
    return { failure: 'no response' }
  }
}

type Reading = { at: number; rows: Row[] }

function toReading(v: unknown): Reading | null {
  if (!isObject(v) || !Array.isArray(v.rows)) return null
  const at = num(v.at)
  if (at === null) return null
  const kept: Row[] = []
  for (const r of v.rows) {
    if (!isObject(r)) continue
    const label = str(r.label)
    if (!label) continue
    kept.push({ label, percent: num(r.percent), resetsAt: str(r.resetsAt), detail: str(r.detail) })
  }
  return { at, rows: kept }
}

type Attempt = { at: number; waitMs: number; failure: string | null; owner?: string }

function toAttempt(v: unknown): Attempt | null {
  if (!isObject(v)) return null
  const at = num(v.at)
  const waitMs = num(v.waitMs)
  if (at === null || waitMs === null) return null
  return { at, waitMs, failure: str(v.failure) ?? null, owner: str(v.owner) }
}

async function claim($: EngineInterface, previous: Attempt | null, at: number): Promise<boolean> {
  await $.clock.sleep(Math.floor(Math.random() * CLAIM_JITTER_MS))
  const current = toAttempt(await $.store.get(ATTEMPT_KEY))
  if (current && current.at !== previous?.at) return false
  const owner = await $.session.id()
  await $.store.set(ATTEMPT_KEY, {
    at,
    waitMs: previous?.waitMs ?? READING_FRESH_MS,
    failure: previous?.failure ?? null,
    owner,
  })
  await $.clock.sleep(CLAIM_SETTLE_MS)
  return toAttempt(await $.store.get(ATTEMPT_KEY))?.owner === owner
}

function waitAfterFailure(previous: Attempt | null, retryAfterMs: number | undefined): number {
  const doubled = previous?.failure ? previous.waitMs * 2 : RETRY_FIRST_MS
  return Math.min(RETRY_MAX_MS, Math.max(doubled, retryAfterMs ?? 0))
}

function unexpired(rows: Row[], at: number): Row[] {
  return rows.filter(r => !r.resetsAt || new Date(r.resetsAt).getTime() > at)
}

function withSessionWindows(stored: Row[], session: Row[], at: number): Row[] {
  const fresh = new Map(session.map(r => [r.label, r]))
  const current = unexpired(stored, at)
    .map(r => {
      const live = fresh.get(r.label)
      fresh.delete(r.label)
      return live ?? r
    })
  return [...current, ...fresh.values()]
}

type Saved = { at: number; usd: number }

function toSaved(v: unknown): Saved | null {
  if (!isObject(v)) return null
  const at = num(v.at)
  const usd = num(v.usd)
  if (at === null || usd === null) return null
  return { at, usd }
}

let costBase = 0
let costSessionId: string | null = null

async function sessionKey($: EngineInterface): Promise<string> {
  return `${SESSION_KEY_PREFIX}${await $.session.id()}`
}

async function saveSession($: EngineInterface, usd: number | null): Promise<void> {
  await $.store.set(await sessionKey($), {
    at: await $.clock.now(),
    usd: usd ?? 0,
  })
}

async function restoreSession($: EngineInterface): Promise<void> {
  const at = await $.clock.now()
  for (const key of await $.store.keys()) {
    if (!key.startsWith(SESSION_KEY_PREFIX)) continue
    const old = toSaved(await $.store.get(key))
    if (!old || at - old.at > SESSION_KEEP_MS) await $.store.delete(key)
  }
  costSessionId = await $.session.id()
  const saved = toSaved(await $.store.get(await sessionKey($)))
  const ledger = (await $.session.usage()).cost?.usd ?? 0
  costBase = Math.max(0, (saved?.usd ?? 0) - ledger)
}

let refreshing: Promise<void> = Promise.resolve()

type Source = 'stored' | 'due'

function refresh($: EngineInterface, source: Source): Promise<void> {
  refreshing = refreshing.then(() => readLimits($, source)).catch(() => undefined)
  return refreshing
}

async function readLimits($: EngineInterface, source: Source): Promise<void> {
  const at = await $.clock.now()
  let attempt = toAttempt(await $.store.get(ATTEMPT_KEY))
  const isDue = !attempt || at - attempt.at >= attempt.waitMs
  if (source === 'due' && isDue) {
    const auth = await $.session.authorize()
    if (!auth || auth.kind !== 'bearer') {
      attempt = { at, waitMs: 0, failure: 'no credential' }
    } else if (!(await claim($, attempt, at))) {
      attempt = toAttempt(await $.store.get(ATTEMPT_KEY))
    } else {
      const fetched = await fetchUsage($, auth.handle)
      if ('rows' in fetched) {
        attempt = { at, waitMs: READING_FRESH_MS, failure: null }
        await $.store.set(READING_KEY, { at, rows: fetched.rows })
      } else {
        attempt = { at, waitMs: waitAfterFailure(attempt, fetched.retryAfterMs), failure: fetched.failure }
      }
      await $.store.set(ATTEMPT_KEY, attempt)
    }
  }
  const stored = toReading(await $.store.get(READING_KEY))
  const failure = attempt?.failure ?? null
  if ((await $.session.id()) !== costSessionId) await restoreSession($)
  const usage = await $.session.usage()
  const ledger = usage.cost?.usd
  const total = ledger === undefined && costBase === 0 ? null : costBase + (ledger ?? 0)
  if (total !== (await read($, costUsd))) {
    await update($, costUsd, () => total)
    await saveSession($, total)
  }
  const shown =
    stored && failure === null
      ? unexpired(stored.rows, at)
      : withSessionWindows(stored?.rows ?? [], fromSession(usage.rateLimits), at)
  const parts = shown
    .filter(r => r.percent !== null || r.detail)
    .flatMap(r => [
      r.percent === null ? r.label : `${r.label} ${Math.round(r.percent)}%`,
      ...(r.detail ? [r.detail] : []),
    ])
  if (total !== null) parts.push(`Cost ~${money(total, 'USD')}`)
  await $.ui.status(parts.length > 0 ? parts.join(' · ') : undefined)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await restoreSession($)
    $.clock.every(TICK_MS, () => {
      void refresh($, 'stored')
    })
    void refresh($, 'stored')

    return started
  })

  on('session.measure', async ($, e, next) => {
    void refresh($, 'due')

    return next(e)
  })
}
