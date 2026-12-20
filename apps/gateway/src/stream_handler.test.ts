import { describe, test, expect, afterAll } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { AgentEventStream } from './stream_handler'
import type { StreamEvent } from './types'

type TestEvent = { type: 'custom'; name: 'chunk'; value: number; AgentId: string }

const ev = (value: number): StreamEvent =>
  ({ type: 'custom', name: 'chunk', value, AgentId: 'agent-1' } as unknown as StreamEvent)

const valueOf = (event: StreamEvent): number => (event as unknown as TestEvent).value

const isHeartbeat = (event: StreamEvent): boolean => event.type === 'heartbeat'

/** Let pending microtasks and waits settle. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const tmpRoot = await mkdtemp(join(import.meta.dir, '.stream-handler-test-'))
let fileCounter = 0

/** Short heartbeat so a test never waits 5s for an idle subscriber. */
const newStream = (): AgentEventStream =>
  new AgentEventStream(join(tmpRoot, `run-${fileCounter++}.log`), 50)

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

describe('AgentEventStream absolute indexing across trims', () => {
  test('replays a >MAX_LOG run coherently: event 0 first, tail contiguous, count exact', async () => {
    const TOTAL = 9000
    const stream = newStream()
    for (let i = 0; i < TOTAL; i++) stream.push(ev(i))
    await stream.finish('finished')

    expect(stream.count).toBe(TOTAL)

    const got: StreamEvent[] = []
    for await (const e of stream.iterate(0)) got.push(e)

    // Never a hole.
    expect(got.some((e) => e === undefined)).toBe(false)
    expect(got.length).toBeGreaterThan(1)
    expect(got.length).toBeLessThanOrEqual(1 + 4000)

    // Event 0 is the turn's first event, still available to a late subscriber.
    expect(valueOf(got[0]!)).toBe(0)

    // The rest is the retained window: contiguous, ascending, ending on the
    // last pushed event, i.e. exactly the last N pushed events in order.
    const tail = got.slice(1).map(valueOf)
    const n = tail.length
    expect(tail).toEqual(Array.from({ length: n }, (_, i) => TOTAL - n + i))
    expect(tail[n - 1]).toBe(TOTAL - 1)
    // Event 0 is not repeated inside the window.
    expect(tail).not.toContain(0)
  })

  test('a live subscriber crosses trim boundaries with no gap, duplicate or wrong index', async () => {
    const stream = newStream()
    for (let i = 0; i < 3000; i++) stream.push(ev(i))
    expect(stream.count).toBe(3000)

    const got: StreamEvent[] = []
    const consumer = (async () => {
      for await (const e of stream.iterate(3000)) {
        if (isHeartbeat(e)) continue
        got.push(e)
        if (got.length === 6000) break
      }
    })()

    await tick() // subscriber is attached and waiting

    // 6000 more pushes: the window slides three times while it is attached.
    for (let i = 3000; i < 9000; i++) {
      stream.push(ev(i))
      if (i % 250 === 0) await tick() // let it drain live, mid-window
    }
    await consumer
    await stream.finish('finished')

    expect(got.some((e) => e === undefined)).toBe(false)
    expect(got.map(valueOf)).toEqual(Array.from({ length: 6000 }, (_, i) => 3000 + i))
  })

  test('cursor below the retained window clamps forward; cursor past the end restarts at 0', async () => {
    const stream = newStream()
    for (let i = 0; i < 9000; i++) stream.push(ev(i))
    await stream.finish('finished')

    const fromZero: number[] = []
    for await (const e of stream.iterate(0)) fromZero.push(valueOf(e))
    expect(fromZero[0]).toBe(0)
    const windowStart = fromZero[1]!
    expect(windowStart).toBeGreaterThan(0)

    // A non-zero cursor below the window is clamped to the window's first
    // retained event; the dropped events are gone.
    const clamped: number[] = []
    for await (const e of stream.iterate(10)) clamped.push(valueOf(e))
    expect(clamped[0]).toBe(windowStart)
    expect(clamped).toEqual(fromZero.slice(1))

    // A cursor past the end is meaningless: replay from the start.
    const past: number[] = []
    for await (const e of stream.iterate(stream.count + 500)) past.push(valueOf(e))
    expect(past).toEqual(fromZero)
  })
})

describe('AgentEventStream reset under an attached subscriber', () => {
  test('a subscriber waiting across reset() gets the new turn from its start', async () => {
    const stream = newStream()
    stream.push(ev(0))
    stream.push(ev(1))
    expect(stream.count).toBe(2)

    const got: StreamEvent[] = []
    const consumer = (async () => {
      for await (const e of stream.iterate(2)) {
        if (isHeartbeat(e)) continue
        got.push(e)
        if (got.length === 3) break
      }
    })()

    await tick() // attached and waiting at cursor 2

    stream.reset() // new turn on the same session
    await tick()

    stream.push(ev(100))
    stream.push(ev(101))
    stream.push(ev(102))
    await consumer

    expect(got.some((e) => e === undefined)).toBe(false)
    // The new turn from its start: no stale events from the previous turn.
    expect(got.map(valueOf)).toEqual([100, 101, 102])
  })

  test('a subscriber attached mid-turn restarts at the new turn after reset()', async () => {
    const stream = newStream()
    for (let i = 0; i < 5; i++) stream.push(ev(i))

    const got: StreamEvent[] = []
    const consumer = (async () => {
      // Starts by replaying the old turn, then keeps following.
      for await (const e of stream.iterate(0)) {
        if (isHeartbeat(e)) continue
        got.push(e)
        if (got.length === 7) break
      }
    })()

    await tick()
    stream.reset()
    await tick()
    for (let i = 0; i < 2; i++) stream.push(ev(200 + i))
    await consumer

    expect(got.some((e) => e === undefined)).toBe(false)
    expect(got.map(valueOf)).toEqual([0, 1, 2, 3, 4, 200, 201])
  })
})

describe('AgentEventStream terminal semantics', () => {
  test('terminal + drained ends the generator and late transitions are no-ops', async () => {
    const stream = newStream()
    stream.push(ev(0))
    stream.push(ev(1))
    await stream.finish('finished')

    stream.reset()
    stream.setStatus('running')
    stream.push(ev(2))
    expect(stream.status).toBe('finished')
    expect(stream.count).toBe(2)

    const got: StreamEvent[] = []
    for await (const e of stream.iterate(0)) got.push(e)

    expect(got.map(valueOf)).toEqual([0, 1])
  })
})
