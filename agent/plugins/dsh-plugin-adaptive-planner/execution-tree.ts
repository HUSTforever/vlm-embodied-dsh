import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

export type Effort = 'low' | 'high'
export type SceneSummary = Record<string, string>

export interface Verdict {
  passed: boolean
  reason: string
  scene: SceneSummary
}

export interface Attempt {
  skill_name: string
  args: Record<string, string>
  before_revision: number | null
  after_revision: number | null
  reasoning_effort: Effort
  verifier_effort?: Effort | 'off'
  verifier_error?: string
  bridge_success?: boolean
  bridge_error?: string | null
  before_images?: string[]
  after_images?: string[]
  verifier_views?: string[]
}

export interface ExecutionNode {
  id: string
  parent_id: string | null
  retry_of: string | null
  kind: 'initial' | 'checkpoint' | 'failure'
  session_id: string
  timestamp: string
  completed_steps: number
  scene: SceneSummary
  next_reasoning_effort: Effort
  attempt?: Attempt
  reason?: string
  pending_recovery?: RecoveryGoal
}

export interface RecoveryGoal {
  failure_id: string
  skill_name: string
  args: Record<string, string>
}

function sameGoal(a: RecoveryGoal, b: Attempt): boolean {
  if (a.skill_name === 'pick' && b.skill_name === 'place' && a.args.obj_name === b.args.obj_name) return true
  const placement = (name: string) => name === 'pick_and_place' ? 'place' : name
  return placement(a.skill_name) === placement(b.skill_name) && Object.keys(a.args).length === Object.keys(b.args).length
    && Object.entries(a.args).every(([key, value]) => b.args[key] === value)
}

/** Append-only execution tree. A failed attempt leaves its parent checkpoint active. */
export class ExecutionTree {
  private readonly filePath: string
  private checkpointNode: ExecutionNode
  private lastFailure: ExecutionNode | undefined
  private recoveryGoal: RecoveryGoal | undefined

  constructor(filePath: string, sessionId: string) {
    this.filePath = filePath
    const previous: ExecutionNode[] = existsSync(filePath)
      ? readFileSync(filePath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
      : []
    const checkpoint = previous.findLast(node => node.kind === 'initial' || node.kind === 'checkpoint')
    if (checkpoint) {
      if (previous.some(node => node.session_id !== sessionId)) throw new Error('Execution tree session mismatch.')
      this.checkpointNode = checkpoint
      const tail = previous.at(-1)
      this.lastFailure = tail?.kind === 'failure' ? tail : undefined
      this.recoveryGoal = tail?.pending_recovery
    } else {
      if (previous.length) throw new Error('Execution tree has no initial checkpoint.')
      this.checkpointNode = {
        id: randomUUID(), parent_id: null, retry_of: null, kind: 'initial', session_id: sessionId,
        timestamp: new Date().toISOString(), completed_steps: 0, scene: {}, next_reasoning_effort: 'low',
      }
      this.append(this.checkpointNode)
    }
  }

  get checkpoint(): ExecutionNode {
    return this.checkpointNode
  }

  get recovery(): RecoveryGoal | undefined {
    return this.recoveryGoal
  }

  record(attempt: Attempt, verdict: Verdict): ExecutionNode {
    const checkpoint = this.checkpointNode
    const id = randomUUID()
    const priorRecovery = this.recoveryGoal
    const recovery = verdict.passed
      ? priorRecovery && !sameGoal(priorRecovery, attempt) ? priorRecovery : undefined
      : priorRecovery ?? { failure_id: id, skill_name: attempt.skill_name, args: attempt.args }
    const node: ExecutionNode = {
      id,
      parent_id: checkpoint.id,
      retry_of: this.lastFailure?.id ?? priorRecovery?.failure_id ?? null,
      kind: verdict.passed ? 'checkpoint' : 'failure',
      session_id: checkpoint.session_id,
      timestamp: new Date().toISOString(),
      completed_steps: checkpoint.completed_steps + Number(verdict.passed),
      scene: { ...checkpoint.scene, ...verdict.scene },
      next_reasoning_effort: !verdict.passed && !priorRecovery ? 'high' : 'low',
      ...(recovery ? { pending_recovery: recovery } : {}),
      attempt,
      reason: verdict.reason,
    }
    this.append(node)
    if (verdict.passed) this.checkpointNode = node
    this.lastFailure = verdict.passed ? undefined : node
    this.recoveryGoal = recovery
    return node
  }

  private append(node: ExecutionNode): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 })
    appendFileSync(this.filePath, JSON.stringify(node) + '\n', { mode: 0o600 })
  }
}
