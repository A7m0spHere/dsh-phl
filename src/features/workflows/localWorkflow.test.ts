import { describe, expect, it, vi } from 'vitest'
import {
  runLocalWorkflow,
  validateLocalWorkflow,
  WORKFLOW_LIMITS,
  type WorkflowInstanceStatus,
  type WorkflowStep,
} from './localWorkflow'

const managed = new Set(['north', 'south'])

const status = (id: string, instanceId: string, ...dependsOn: string[]): WorkflowStep =>
  ({ kind: 'status', id, instanceId, dependsOn })
const summary = (id: string, ...dependsOn: string[]): WorkflowStep =>
  ({ kind: 'summary', id, dependsOn })

function deferred<T>() {
  let settle!: (value: T) => void
  const promise = new Promise<T>((resolve) => { settle = resolve })
  return { promise, settle }
}

describe('local PHL status workflow', () => {
  it('requires explicit opt-in and validates the entire plan before reading', async () => {
    const read = vi.fn(() => 'running' as const)
    const graph = [status('ok', 'north'), status('external', 'unmanaged')]
    const disabled = await runLocalWorkflow(graph, managed, read, { enabled: false })
    expect(disabled).toEqual({ state: 'disabled', outcomes: [], logs: [] })
    expect(await runLocalWorkflow(graph, managed, read)).toEqual(disabled)
    const invalid = await runLocalWorkflow(graph, managed, read, { enabled: true })
    expect(invalid).toMatchObject({ state: 'invalid', problem: { code: 'unmanaged-instance', stepId: 'external' } })
    expect(read).not.toHaveBeenCalled()
  })

  it('honors an allowed PHL instance key without requiring a graph-node spelling', async () => {
    const id = '_alpha.2'
    const read = vi.fn(() => 'stopped' as const)
    const result = await runLocalWorkflow([status('read', id)], new Set([id]), read, { enabled: true })
    expect(result.outcomes).toMatchObject([{ state: 'completed', artifact: { sample: { instanceId: id, status: 'stopped' } } }])
  })

  it('returns a deterministically ordered serial report and hands artifacts into a summary', async () => {
    const read = vi.fn((id: string): WorkflowInstanceStatus => id === 'north' ? 'running' : 'unknown')
    const graph = [summary('total', 'second', 'first'), status('second', 'south', 'first'), status('first', 'north')]
    const result = await runLocalWorkflow(graph, managed, read, { enabled: true })
    expect(read.mock.calls).toEqual([['north', expect.any(AbortSignal)], ['south', expect.any(AbortSignal)]])
    expect(result.state).toBe('completed')
    expect(result.outcomes.map((node) => node.stepId)).toEqual(['first', 'second', 'total'])
    expect(result.outcomes.at(-1)?.artifact).toMatchObject({
      kind: 'summary',
      samples: [
        { stepId: 'first', instanceId: 'north', status: 'running' },
        { stepId: 'second', instanceId: 'south', status: 'unknown' },
      ],
      counts: { running: 1, stopped: 0, unknown: 1 },
    })
  })

  it('starts independent reads together and preserves graph order when the later one resolves first', async () => {
    const a = deferred<WorkflowInstanceStatus>()
    const b = deferred<WorkflowInstanceStatus>()
    const read = vi.fn((id: string) => id === 'north' ? a.promise : b.promise)
    const graph = [status('b', 'south'), summary('join', 'left', 'right'), summary('left', 'a', 'b'),
      summary('right', 'a'), status('a', 'north')]

    const run = runLocalWorkflow(graph, managed, read, { enabled: true })
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    b.settle('stopped')
    a.settle('running')

    const result = await run
    expect(result.outcomes.map((node) => node.stepId)).toEqual(['a', 'b', 'left', 'right', 'join'])
    expect(result.outcomes.at(-1)?.artifact).toMatchObject({
      kind: 'summary',
      counts: { running: 1, stopped: 1 },
    })
    expect(result.logs.slice(0, 4)).toEqual([
      { stepId: 'a', state: 'started' }, { stepId: 'b', state: 'started' },
      { stepId: 'a', state: 'completed' }, { stepId: 'b', state: 'completed' },
    ])
  })

  it('blocks only descendants on failure, keeps private error text out, and allows a fresh explicit retry', async () => {
    const read = vi.fn()
      .mockRejectedValueOnce(new Error('private raw error'))
      .mockResolvedValue('starting')
    const graph = [status('a', 'north'), status('b', 'south'), summary('dependent', 'a'), summary('independent', 'b')]
    const failed = await runLocalWorkflow(graph, managed, read, { enabled: true })
    expect(failed.state).toBe('failed')
    expect(failed.outcomes).toMatchObject([
      { stepId: 'a', state: 'failed', reason: 'status-read-failed' },
      { stepId: 'b', state: 'completed' },
      { stepId: 'dependent', state: 'blocked', reason: 'dependency-not-completed' },
      { stepId: 'independent', state: 'completed' },
    ])
    expect(JSON.stringify(failed)).not.toContain('private raw error')
    expect(read).toHaveBeenCalledTimes(2)
    const retried = await runLocalWorkflow(graph, managed, read, { enabled: true })
    expect(retried.state).toBe('completed')
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('cancels a pending reader promptly and never schedules descendants or publishes late values', async () => {
    const hold = deferred<WorkflowInstanceStatus>()
    const read = vi.fn(() => hold.promise)
    const onUpdate = vi.fn()
    const controller = new AbortController()
    const run = runLocalWorkflow(
      [status('a', 'north'), status('b', 'south', 'a')],
      managed,
      read,
      { enabled: true, signal: controller.signal, onUpdate },
    )
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith('north', controller.signal))
    controller.abort()
    const result = await run
    expect(result.state).toBe('cancelled')
    expect(result.outcomes).toMatchObject([
      { stepId: 'a', state: 'cancelled', reason: 'cancelled' },
      { stepId: 'b', state: 'cancelled', reason: 'cancelled' },
    ])
    hold.settle('running')
    await hold.promise
    expect(read).toHaveBeenCalledTimes(1)
    expect(onUpdate.mock.calls.flat()).not.toContainEqual({ stepId: 'a', state: 'completed' })
  })

  it('bounds concurrency and the in-memory log, even at the graph size limit', async () => {
    const pool = Array.from({ length: WORKFLOW_LIMITS.steps }, () => deferred<WorkflowInstanceStatus>())
    let next = 0
    let outstanding = 0
    let peak = 0
    const read = vi.fn(async () => {
      outstanding += 1
      peak = Math.max(peak, outstanding)
      const result = await pool[next++].promise
      outstanding -= 1
      return result
    })
    const graph = pool.map((_, i) => status('step-' + i, 'north'))
    const run = runLocalWorkflow(graph, managed, read, { enabled: true })
    for (let i = 0; i < pool.length; i += WORKFLOW_LIMITS.concurrent) {
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(i + WORKFLOW_LIMITS.concurrent))
      for (const item of pool.slice(i, i + WORKFLOW_LIMITS.concurrent)) item.settle('running')
    }
    const result = await run
    expect(peak).toBe(WORKFLOW_LIMITS.concurrent)
    expect(result.outcomes).toHaveLength(WORKFLOW_LIMITS.steps)
    expect(result.logs.length).toBeLessThanOrEqual(WORKFLOW_LIMITS.logEntries)
  })

  it('refuses a fabricated status instead of carrying it into a summary', async () => {
    const read = () => 'private input' as WorkflowInstanceStatus
    const run = await runLocalWorkflow([status('a', 'north')], managed, read, { enabled: true })
    expect(run.outcomes).toEqual([{ stepId: 'a', state: 'failed', reason: 'invalid-status' }])
    expect(JSON.stringify(run)).not.toContain('private input')
  })

  const invalid: Array<[string, WorkflowStep[]]> = [
    ['duplicate-step', [status('a', 'north'), status('a', 'south')]],
    ['invalid-step', [status('not/valid', 'north')]],
    ['invalid-dependency', [status('a', 'north', 'missing')]],
    ['invalid-dependency', [status('a', 'north', 'a')]],
    ['invalid-dependency', [status('a', 'north'), status('b', 'south', 'a', 'a')]],
    ['missing-summary-input', [summary('a')]],
    ['cycle', [status('a', 'north', 'b'), status('b', 'south', 'a')]],
    ['step-limit', Array.from({ length: WORKFLOW_LIMITS.steps + 1 }, (_, i) => status('s-' + i, 'north'))],
    ['dependency-limit', Array.from({ length: WORKFLOW_LIMITS.steps }, (_, i) =>
      status('s-' + i, 'north', ...Array.from({ length: i }, (_, j) => 's-' + j)))],
  ]

  it.each(invalid)('rejects %s plans', (code, graph) => {
    expect(validateLocalWorkflow(graph, managed)?.code).toBe(code)
  })
})
