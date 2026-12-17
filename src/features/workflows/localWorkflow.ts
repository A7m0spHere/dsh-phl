/**
 * On-demand PHL status checks, not a DSH task executor. The only host
 * capability is a read-only status adapter for a selected managed instance.
 * Nothing persists a graph or log, starts a process, or reads raw diagnostics.
 */
export const WORKFLOW_STATUSES = ['running', 'stopped', 'starting', 'stopping', 'error', 'unknown'] as const
export type WorkflowInstanceStatus = (typeof WORKFLOW_STATUSES)[number]

export const WORKFLOW_LIMITS = {
  steps: 16,
  dependencies: 48,
  concurrent: 4,
  logEntries: 32,
} as const

export type WorkflowStep =
  | { id: string; kind: 'status'; instanceId: string; dependsOn: readonly string[] }
  | { id: string; kind: 'summary'; dependsOn: readonly string[] }

export interface WorkflowSample {
  stepId: string
  instanceId: string
  status: WorkflowInstanceStatus
}

export type WorkflowArtifact =
  | { kind: 'status'; sample: WorkflowSample }
  | {
      kind: 'summary'
      samples: readonly WorkflowSample[]
      counts: Readonly<Record<WorkflowInstanceStatus, number>>
    }

export type WorkflowReason = 'status-read-failed' | 'invalid-status' | 'dependency-not-completed' | 'cancelled'

export type WorkflowOutcome =
  | { stepId: string; state: 'completed'; artifact: WorkflowArtifact; reason?: never }
  | { stepId: string; state: 'failed' | 'blocked' | 'cancelled'; artifact?: never; reason: WorkflowReason }

export interface WorkflowEvent {
  stepId: string
  state: 'started' | WorkflowOutcome['state']
}

export type WorkflowProblem =
  | 'step-limit'
  | 'dependency-limit'
  | 'invalid-step'
  | 'duplicate-step'
  | 'unmanaged-instance'
  | 'missing-summary-input'
  | 'invalid-dependency'
  | 'cycle'

export interface WorkflowValidationError {
  code: WorkflowProblem
  stepId?: string
}

export interface WorkflowRunResult {
  state: 'completed' | 'failed' | 'cancelled' | 'invalid' | 'disabled'
  outcomes: readonly WorkflowOutcome[]
  logs: readonly WorkflowEvent[]
  problem?: WorkflowValidationError
}

export type WorkflowStatusReader = (
  instanceId: string,
  signal: AbortSignal,
) => WorkflowInstanceStatus | Promise<WorkflowInstanceStatus>

interface RunOptions {
  enabled: boolean
  signal?: AbortSignal
  onUpdate?: (event: WorkflowEvent) => void
}

type Plan = { frontiers: WorkflowStep[][]; problem?: never } | { frontiers?: never; problem: WorkflowValidationError }

const plainId = (id: unknown): id is string =>
  typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function plan(steps: readonly WorkflowStep[], managedIds: ReadonlySet<string>): Plan {
  if (!Array.isArray(steps) || !steps.length || steps.length > WORKFLOW_LIMITS.steps) {
    return { problem: { code: 'step-limit' } }
  }
  const byId = new Map<string, WorkflowStep>()
  let edges = 0
  for (const input of steps as readonly WorkflowStep[]) {
    if (
      !input ||
      !plainId(input.id) ||
      !Array.isArray(input.dependsOn) ||
      (input.kind !== 'status' && input.kind !== 'summary')
    ) return { problem: { code: 'invalid-step' } }

    const { id } = input
    if (byId.has(id)) return { problem: { code: 'duplicate-step', stepId: id } }

    edges += input.dependsOn.length
    if (edges > WORKFLOW_LIMITS.dependencies) return { problem: { code: 'dependency-limit' } }
    const dependsOn = [...input.dependsOn]
    if (dependsOn.some((dep) => !plainId(dep) || dep === id) || new Set(dependsOn).size !== dependsOn.length) {
      return { problem: { code: 'invalid-dependency', stepId: id } }
    }

    if (input.kind === 'status') {
      // Instance IDs are opaque keys, not graph IDs or filesystem paths.
      // Their authority comes from the caller's current managed allowlist.
      if (
        typeof input.instanceId !== 'string' || !input.instanceId || input.instanceId.length > 64 ||
        !managedIds.has(input.instanceId)
      ) {
        return { problem: { code: 'unmanaged-instance', stepId: id } }
      }
      // Copy exactly the typed descriptor; no external payload reaches the reader.
      byId.set(id, { id, kind: 'status', instanceId: input.instanceId, dependsOn })
    } else {
      if (!dependsOn.length) return { problem: { code: 'missing-summary-input', stepId: id } }
      byId.set(id, { id, kind: 'summary', dependsOn })
    }
  }

  const ordered = [...byId.values()].sort((a, b) => compare(a.id, b.id))
  for (const step of ordered) {
    if (step.dependsOn.some((dep) => !byId.has(dep))) {
      return { problem: { code: 'invalid-dependency', stepId: step.id } }
    }
  }
  const done = new Set<string>()
  const frontiers: WorkflowStep[][] = []
  while (done.size < ordered.length) {
    const ready = ordered.filter((step) => !done.has(step.id) && step.dependsOn.every((id) => done.has(id)))
    if (!ready.length) return { problem: { code: 'cycle' } }
    frontiers.push(ready)
    ready.forEach((step) => done.add(step.id))
  }
  return { frontiers }
}

export function validateLocalWorkflow(
  steps: readonly WorkflowStep[],
  managedIds: ReadonlySet<string>,
): WorkflowValidationError | undefined {
  return plan(steps, managedIds).problem
}

function summarize(inputs: readonly WorkflowArtifact[]): WorkflowArtifact {
  // A diamond graph must not count the same original sample twice.
  const samplesByStep = new Map<string, WorkflowSample>()
  for (const input of inputs) {
    for (const sample of input.kind === 'status' ? [input.sample] : input.samples) {
      samplesByStep.set(sample.stepId, sample)
    }
  }
  const samples = [...samplesByStep.values()].sort((a, b) => compare(a.stepId, b.stepId))
  const counts: Record<WorkflowInstanceStatus, number> = {
    running: 0, stopped: 0, starting: 0, stopping: 0, error: 0, unknown: 0,
  }
  samples.forEach((sample) => { counts[sample.status] += 1 })
  return { kind: 'summary', samples, counts }
}

type ReadOutcome =
  | { ok: true; status: WorkflowInstanceStatus }
  | { ok: false; reason: 'status-read-failed' | 'invalid-status' | 'cancelled' }

function readOne(readStatus: WorkflowStatusReader, id: string, signal: AbortSignal): Promise<ReadOutcome> {
  return new Promise((resolve) => {
    const abort = () => finish({ ok: false, reason: 'cancelled' })
    const finish = (result: ReadOutcome) => {
      signal.removeEventListener('abort', abort)
      resolve(result)
    }
    if (signal.aborted) {
      abort()
      return
    }
    signal.addEventListener('abort', abort, { once: true })

    // Observe both resolutions even if cancellation wins. Late values/errors
    // are discarded and never become artifacts or unhandled rejections.
    Promise.resolve()
      .then(() => signal.aborted ? undefined : readStatus(id, signal))
      .then(
        (status) => {
          if (signal.aborted) abort()
          else if (status !== undefined && WORKFLOW_STATUSES.includes(status)) finish({ ok: true, status })
          else finish({ ok: false, reason: 'invalid-status' })
        },
        () => finish({ ok: false, reason: 'status-read-failed' }),
      )
  })
}

/**
 * Run dependency frontiers in order with at most four concurrent snapshots.
 * A failed/blocked dependency blocks its downstream only; other branches
 * continue. Retry is another explicit call with a fresh signal, never a replay
 * or implicit retry. The caller supplies the current managed-instance allowlist.
 */
export async function runLocalWorkflow(
  steps: readonly WorkflowStep[],
  managedIds: ReadonlySet<string>,
  readStatus: WorkflowStatusReader,
  options: RunOptions = { enabled: false },
): Promise<WorkflowRunResult> {
  if (options.enabled !== true) return { state: 'disabled', outcomes: [], logs: [] }
  const compiled = plan(steps, managedIds)
  if (compiled.problem) return { state: 'invalid', outcomes: [], logs: [], problem: compiled.problem }

  const signal = options.signal ?? new AbortController().signal
  const logs: WorkflowEvent[] = []
  const outcomes = new Map<string, WorkflowOutcome>()
  const log = (stepId: string, state: WorkflowEvent['state']) => {
    const event = { stepId, state }
    logs.push(event)
    if (logs.length > WORKFLOW_LIMITS.logEntries) logs.shift()
    options.onUpdate?.({ ...event })
  }
  const record = (outcome: WorkflowOutcome) => {
    outcomes.set(outcome.stepId, outcome)
    log(outcome.stepId, outcome.state)
  }
  const cancelled = (stepId: string): WorkflowOutcome => ({ stepId, state: 'cancelled', reason: 'cancelled' })

  for (const frontier of compiled.frontiers) {
    for (let offset = 0; offset < frontier.length && !signal.aborted; offset += WORKFLOW_LIMITS.concurrent) {
      const batch = frontier.slice(offset, offset + WORKFLOW_LIMITS.concurrent)
      const results = await Promise.all(batch.map(async (step): Promise<WorkflowOutcome> => {
        if (signal.aborted) return cancelled(step.id)
        const inputs: WorkflowArtifact[] = []
        for (const dependency of step.dependsOn) {
          const outcome = outcomes.get(dependency)
          if (!outcome || outcome.state !== 'completed') {
            return { stepId: step.id, state: 'blocked', reason: 'dependency-not-completed' }
          }
          inputs.push(outcome.artifact)
        }
        log(step.id, 'started')
        if (signal.aborted) return cancelled(step.id)
        if (step.kind === 'summary') {
          return { stepId: step.id, state: 'completed', artifact: summarize(inputs) }
        }
        const result = await readOne(readStatus, step.instanceId, signal)
        if (signal.aborted || (!result.ok && result.reason === 'cancelled')) return cancelled(step.id)
        if (!result.ok) return { stepId: step.id, state: 'failed', reason: result.reason }
        return {
          stepId: step.id,
          state: 'completed',
          artifact: { kind: 'status', sample: { stepId: step.id, instanceId: step.instanceId, status: result.status } },
        }
      }))
      // Record each frontier chunk in its stable graph order, not in response
      // order (a fast later sibling should not reorder the report).
      results.forEach(record)
    }
    if (signal.aborted) break
  }

  const order = compiled.frontiers.flat()
  for (const step of order) {
    if (!outcomes.has(step.id)) record(cancelled(step.id))
  }
  const finalized = order.flatMap((step) => {
    const outcome = outcomes.get(step.id)
    return outcome ? [outcome] : []
  })
  return {
    state: signal.aborted ? 'cancelled' : finalized.every((outcome) => outcome.state === 'completed') ? 'completed' : 'failed',
    outcomes: finalized,
    logs,
  }
}
