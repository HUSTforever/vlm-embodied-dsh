import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { isRecord, skillSignature, validateSkillCall } from '../dsh-plugin-mujoco-bridge/contracts.ts'
import { sceneContent } from '../dsh-plugin-mujoco-bridge/index.ts'
import { FailureStreak } from './failure-streak.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'embodied-observation': { kind: 'embodied-observation' }
  }
}

export const name = 'dsh-plugin-embodied-guard'
export const inject = ['mujocoBridge', 'tools', 'attachments']

/** Attach camera evidence and enforce per-agent skill admission. */
export function apply(ctx: Context): void {
  const streaks = new WeakMap<object, FailureStreak>()
  const observedRevision = new WeakMap<object, number>()
  const dispatched = new Set<ToolExecutionToken>()
  const standalone = new FailureStreak()
  function streak(agent?: object): FailureStreak {
    if (!agent) return standalone
    const tracked = streaks.get(agent)
    if (tracked) return tracked
    const created = new FailureStreak()
    streaks.set(agent, created)
    return created
  }

  ctx.on('agent/pre-step', async ({ agent, messages, signal, step }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    if (decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision
    const { revision, content } = await sceneContent(ctx.mujocoBridge, ctx.attachments, signal)
    signal.throwIfAborted()
    observedRevision.set(agent, revision)
    const observation = createUserMessage({ source: { kind: 'embodied-observation' }, content })
    return { ...decision, messages: [...decision.messages, observation] }
  })

  // A provider retry runs within the same step. Refresh evidence after the
  // retry policy has waited, in case the simulator moved during backoff.
  ctx.on('agent/request-error', async ({ agent, signal }, next) => {
    const action = await next()
    if (action?.kind !== 'retry' || signal.aborted) return action
    const { revision, content } = await sceneContent(ctx.mujocoBridge, ctx.attachments, signal)
    signal.throwIfAborted()
    if (observedRevision.get(agent) !== revision) {
      const observation = createUserMessage({ source: { kind: 'embodied-observation' }, content })
      agent.session.append('user/message', observation, { surfaceOp: 'append' })
      observedRevision.set(agent, revision)
    }
    return action
  }, { prepend: true })

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== 'execute_skill') return next()
    if (exec.agent && ctx.get('adaptivePlanner')?.isComplete(exec.agent)) {
      return {
        kind: 'deny', reason: 'TASK_COMPLETE: All declared checkpoints were verified. No further skill is needed.',
        info: { name: 'EmbodiedGuard', code: 'TASK_COMPLETE' },
      }
    }
    try {
      const call = validateSkillCall(exec.arguments)
      if (streak(exec.agent).blocked(skillSignature(call))) {
        return {
          kind: 'deny',
          reason: 'LOOP_DETECTED: This skill and its arguments failed three times in a row. Reobserve and choose a different plan.',
          info: { name: 'EmbodiedGuard', code: 'LOOP_DETECTED' },
        }
      }
    } catch (error) {
      if (!(error instanceof HarnessError)) throw error
      return { kind: 'deny', reason: error.message, info: { name: 'EmbodiedGuard', code: error.code } }
    }
    return next()
  })

  ctx.on('tools/execute', (exec, next) => {
    if (exec.name === 'execute_skill') dispatched.add(exec.token)
    return next()
  })

  // Record the final tool outcome, including any visual verification block.
  ctx.on('tools/result', (exec, result): undefined => {
    if (dispatched.delete(exec.token) && !exec.signal.aborted) {
      const key = skillSignature(validateSkillCall(exec.arguments))
      const failed = result.isError || (isRecord(result.value) && result.value.success === false)
      streak(exec.agent).record(key, failed)
    }
    return undefined
  })
}
