import { expect, test } from 'claude-code/testing'
import type { Engine, TestBody } from 'claude-code/testing'

type On = Parameters<TestBody>[1]

declare function setTimeout(callback: (...args: unknown[]) => void, ms: number): unknown

type Scene = {
  now: number
  response: { status: number; text: string }
  reading?: unknown
  attempt?: unknown
  retryAfter?: string
  rivalClaims?: boolean
  saved?: unknown
  ledgerUsd?: number
  others?: Record<string, unknown>
  measureAtStart?: boolean
  rateLimits?: { kind: string; percentUsed: number; resetsAt?: string }[]
  fetchNeverAnswers?: boolean
}

async function start($: Engine, on: On, scene: Scene) {
  const { status, text } = scene.response
  const statuses: (string | undefined)[] = []
  on('ui.status', (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  const clock = { now: scene.now }
  on('clock.now', () => ({ value: clock.now }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  const session = { id: 'this-session' }
  on('session.id', () => ({ value: session.id }))
  on('clock.sleep', async (_, e) => {
    if (e.ms >= 10_000 && !scene.fetchNeverAnswers) await new Promise(resolve => setTimeout(resolve, 50))
    if (scene.rivalClaims) store.set('attempt', { at: NOW, waitMs: 120_000, failure: null, owner: 'other-session' })
    return { value: undefined }
  })
  const store = new Map<string, unknown>([
    ['reading', scene.reading ?? null],
    ['attempt', scene.attempt ?? null],
    ['session:this-session', scene.saved ?? null],
    ...Object.entries(scene.others ?? {}),
  ])
  const ledger = { usd: scene.ledgerUsd ?? 1.25 }
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('store.delete', (_, e) => {
    store.delete(e.key)
    return { value: undefined }
  })
  const seen = { queries: 0 }
  on('store.get', (_, e) => ({ value: store.get(e.key) ?? null }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('session.authorize', () => ({ value: { handle: 'h', kind: 'bearer' } }))
  on('http.fetch', () => {
    seen.queries += 1
    if (scene.fetchNeverAnswers) return new Promise<never>(() => {})
    const headers: Record<string, string> = scene.retryAfter ? { 'retry-after': scene.retryAfter } : {}
    return { value: { status, ok: status === 200, headers, text } }
  })
  on('session.usage', () => ({
    value: { startedAt: 0, context: { window: 200000 }, rateLimits: scene.rateLimits ?? [], cost: { usd: ledger.usd } },
  }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise(resolve => setTimeout(resolve, 0))
  }
  const measure = async () => {
    await $.session.measure({ context: { window: 200000 }, rateLimits: [], changed: ['cost'] })
    await settle()
  }
  await settle()
  if (scene.measureAtStart !== false) await measure()
  return { seen, clock, store, ledger, session, measure, status: () => statuses.at(-1), waitMs: () => (store.get('attempt') as { waitMs: number }).waitMs }
}

function startWithExtraUsage($: Engine, on: On, utilization: number | null) {
  const body = {
    five_hour: null,
    seven_day: null,
    extra_usage: { is_enabled: true, monthly_limit: 50000, used_credits: 18750, utilization, currency: 'USD' },
  }
  return start($, on, { now: 0, response: { status: 200, text: JSON.stringify(body) } })
}

const NOW = Date.parse('2026-11-23T04:00:00Z')
const LATER = '2026-11-23T05:00:00Z'
const EARLIER = '2026-11-23T03:00:00Z'

function startWithFailedFetch($: Engine, on: On, fableResetsAt: string) {
  return start($, on, {
    now: NOW,
    response: { status: 429, text: '' },
    reading: {
      at: NOW - 600_000,
      rows: [
        { label: '5h', percent: 10, resetsAt: LATER },
        { label: 'Week Fable', percent: 90, resetsAt: fableResetsAt },
      ],
    },
    rateLimits: [{ kind: 'five_hour', percentUsed: 16, resetsAt: LATER }],
  })
}

test('a fractional percentage is shown as a whole percent next to the session cost', async ($, on) => {
  const { status } = await startWithExtraUsage($, on, 37.5)

  expect(status()).toBe('Extra usage 38% · $187.50 of $500.00 · Cost ~$1.25')
})

test('a row with an amount but no percentage still shows its amount', async ($, on) => {
  const { status } = await startWithExtraUsage($, on, null)

  expect(status()).toBe('Extra usage · $187.50 of $500.00 · Cost ~$1.25')
})

test('a failed usage fetch keeps the stored per-model row and takes the session windows live', async ($, on) => {
  const { status } = await startWithFailedFetch($, on, LATER)

  expect(status()).toBe('5h 16% · Week Fable 90% · Cost ~$1.25')
})

test('a stored row whose window has reset is dropped when the fetch fails', async ($, on) => {
  const { status } = await startWithFailedFetch($, on, EARLIER)

  expect(status()).toBe('5h 16% · Cost ~$1.25')
})

test('a stored row whose window has reset is dropped while the last fetch succeeded', async ($, on) => {
  const { status } = await start($, on, {
    now: NOW,
    response: { status: 200, text: '' },
    attempt: { at: NOW - 60_000, waitMs: 120_000, failure: null },
    reading: {
      at: NOW - 60_000,
      rows: [
        { label: '5h', percent: 95, resetsAt: EARLIER },
        { label: 'Week', percent: 40, resetsAt: LATER },
      ],
    },
    measureAtStart: false,
  })

  expect(status()).toBe('Week 40% · Cost ~$1.25')
})

function startRateLimited($: Engine, on: On, attempt: { sinceMs: number; waitMs: number } | null, retryAfter?: string) {
  return start($, on, {
    now: NOW,
    response: { status: 429, text: '' },
    retryAfter,
    attempt: attempt && { at: NOW - attempt.sinceMs, waitMs: attempt.waitMs, failure: 'HTTP 429' },
  })
}

test('no session queries while a failed attempt is still waiting', async ($, on) => {
  const { seen } = await startRateLimited($, on, { sinceMs: 60_000, waitMs: 120_000 })

  expect(seen.queries).toBe(0)
})

test('a first failed query waits two minutes before the next one', async ($, on) => {
  const { seen, waitMs } = await startRateLimited($, on, null)

  expect(seen.queries).toBe(1)
  expect(waitMs()).toBe(120_000)
})

test('a repeated failure doubles the wait', async ($, on) => {
  const { waitMs } = await startRateLimited($, on, { sinceMs: 300_000, waitMs: 240_000 })

  expect(waitMs()).toBe(480_000)
})

test('the wait stops growing at sixteen minutes', async ($, on) => {
  const { waitMs } = await startRateLimited($, on, { sinceMs: 1_000_000, waitMs: 960_000 })

  expect(waitMs()).toBe(960_000)
})

test('a longer retry-after from the server sets the wait', async ($, on) => {
  const { waitMs } = await startRateLimited($, on, null, '600')

  expect(waitMs()).toBe(600_000)
})

test('starting a session never queries; a measurement queries only once the reading is two minutes old', async ($, on) => {
  const body = { five_hour: { utilization: 20, resets_at: LATER } }
  const { seen, clock, measure } = await start($, on, {
    now: NOW,
    response: { status: 200, text: JSON.stringify(body) },
    attempt: { at: NOW - 60_000, waitMs: 120_000, failure: null },
    measureAtStart: false,
  })
  const afterStart = seen.queries

  await measure()
  const afterEarlyMeasure = seen.queries
  clock.now = NOW + 120_000
  await measure()

  expect([afterStart, afterEarlyMeasure - afterStart, seen.queries - afterEarlyMeasure]).toEqual([0, 0, 1])
})

test('a session that loses the claim to another session does not query', async ($, on) => {
  const { seen } = await start($, on, { now: NOW, response: { status: 429, text: '' }, rivalClaims: true })

  expect(seen.queries).toBe(0)
})

function startResumed($: Engine, on: On, ledgerUsd: number) {
  return start($, on, {
    now: NOW,
    response: { status: 429, text: '' },
    attempt: { at: NOW - 60_000, waitMs: 120_000, failure: null },
    saved: { at: NOW - 3_600_000, usd: 9.98 },
    ledgerUsd,
    measureAtStart: false,
  })
}

test('a resumed session whose ledger restarted at zero keeps its saved cost', async ($, on) => {
  const { status } = await startResumed($, on, 0)

  expect(status()).toBe('Cost ~$9.98')
})

test('spend after resuming adds to the saved cost', async ($, on) => {
  const { ledger, status, measure } = await startResumed($, on, 0)

  ledger.usd = 1.25
  await measure()

  expect(status()).toBe('Cost ~$11.23')
})

test('a ledger the engine already restored is not counted twice', async ($, on) => {
  const { status } = await startResumed($, on, 9.98)

  expect(status()).toBe('Cost ~$9.98')
})

test('a /clear after resuming starts the new session at its own cost', async ($, on) => {
  const { session, ledger, status, measure } = await startResumed($, on, 0)

  session.id = 'cleared-session'
  ledger.usd = 0.5
  await measure()

  expect(status()).toBe('Cost ~$0.50')
})

test('a usage query that never answers does not stop the status from updating', async ($, on) => {
  const { ledger, measure, status } = await start($, on, {
    now: NOW,
    response: { status: 200, text: '' },
    fetchNeverAnswers: true,
  })

  ledger.usd = 2.5
  await measure()

  expect(status()).toBe('Cost ~$2.50')
})

test('saved sessions older than thirty days are dropped', async ($, on) => {
  const { store } = await start($, on, {
    now: NOW,
    response: { status: 429, text: '' },
    others: {
      'session:old': { at: NOW - 31 * 86_400_000, usd: 1 },
      'session:recent': { at: NOW - 86_400_000, usd: 1 },
    },
  })
  expect([store.has('session:old'), store.has('session:recent')]).toEqual([false, true])
})
