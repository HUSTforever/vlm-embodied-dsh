import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm/assistant-stream'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { isRecord, validateSkillCall } from '../dsh-plugin-mujoco-bridge/contracts.ts'
import type { SkillCall } from '../dsh-plugin-mujoco-bridge/contracts.ts'
import { sceneContent } from '../dsh-plugin-mujoco-bridge/index.ts'
import { compactFailedAttempts, compactImages } from './compaction.ts'
import { ExecutionTree } from './execution-tree.ts'
import type { Attempt, Effort, ExecutionNode, RecoveryGoal, Verdict } from './execution-tree.ts'
import { verificationViews, verifySkill, VERIFY_EFFORT } from './verify.ts'
import type { Snapshot } from './verify.ts'
import { TaskProgress } from './task-progress.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'embodied-checkpoint': { kind: 'embodied-checkpoint' }
    'embodied-recovery': { kind: 'embodied-recovery' }
  }
}

export const name = 'dsh-plugin-adaptive-planner'
export const inject = ['agents', 'llm', 'tools', 'attachments', 'mujocoBridge']

function currentEffort(agent: Agent): Effort {
  return agent.model.current()?.reasoningEffort === 'high' ? 'high' : 'low'
}

function selectEffort(agent: Agent, reasoningEffort: Effort): void {
  const selection = agent.model.current()
  if (selection && selection.reasoningEffort !== reasoningEffort) {
    agent.model.select({ ...selection, reasoningEffort: ReasoningEffortId(reasoningEffort) })
  }
}

function summary(node: ExecutionNode) {
  return { ...node.scene, completed_steps: node.completed_steps }
}

function recoveryMessage(node: ExecutionNode, checkpoint: ExecutionNode) {
  const held = node.attempt?.skill_name === 'pick' && node.attempt.bridge_success === true
  return createUserMessage({
    source: { kind: 'embodied-recovery' },
    content: [{ type: 'text', text:
      `VERIFICATION_FAILED. Attempt ${node.id}; last verified checkpoint ${checkpoint.id}. `
      + `Reason: ${node.reason}. Verified checkpoint: ${JSON.stringify(summary(checkpoint))}. `
      + (node.attempt?.bridge_error ? `Simulator result: ${node.attempt.bridge_error}. ` : '')
      + `Observed scene after the failed attempt: ${JSON.stringify(node.scene)}. `
      + 'Replan the failed subgoal against the latest views before advancing. The simulator remains at its current state. '
      + (held ? 'The skill reported the named cube held. If current views support that, a standalone place for the same cube can resolve the pickup. Avoid blindly picking it again. ' : '')
      + 'Give a corrective subplan. A retry of the same skill must address the changed scene or a transient slip.',
    }],
  })
}

function writeTerminal(status: 'completed' | 'incomplete', progress: TaskProgress, pending?: string): void {
  const path = process.env.EMBODIED_TERMINAL_PATH
  if (path) writeFileSync(path, JSON.stringify({
    status, verified_checkpoints: progress.verified, remaining_checkpoints: progress.remaining,
    ...(pending ? { pending_recovery: pending } : {}),
  }) + '\n', { mode: 0o600 })
}

function imageIds(snapshot: Snapshot): string[] {
  return snapshot.content.filter(block => block.type === 'image').map(block => block.attachment.attachmentId)
}

function pendingRecovery(goal: RecoveryGoal) {
  return createUserMessage({
    source: { kind: 'embodied-recovery' },
    content: [{ type: 'text', text: `Recovery still pending for ${JSON.stringify({ skill: goal.skill_name, args: goal.args })}. `
      + 'Any preparatory action is a separate result. Use the live scene to finish and visually verify the original subgoal before advancing.' }],
  })
}

/** Run the visual verifier inside the skill pipeline and manage checkpointed recovery. */
export function apply(ctx: Context, config: { compaction?: boolean; objectives?: string[] } = {}): void {
  const compaction = config.compaction !== false
  const trees = new WeakMap<Agent, ExecutionTree>()
  const pending = new Map<ToolExecutionToken, {
    call: SkillCall; beforeRevision: number; effort: Effort; conclude?: () => void
  }>()
  const progresses = new WeakMap<Agent, TaskProgress>()
  const stepEfforts = new WeakMap<Agent, Effort>()
  const reservedStep = new WeakSet<Agent>()
  const reminded = new WeakMap<Agent, string>()
  const budgetContinuation = new WeakSet<Agent>()
  new TaskProgress(config.objectives)

  function progressFor(agent: Agent): TaskProgress {
    const existing = progresses.get(agent)
    if (existing) return existing
    const progress = new TaskProgress(config.objectives)
    progresses.set(agent, progress)
    return progress
  }

  ctx.provide('adaptivePlanner', {
    bindConclusion(exec) {
      const capture = pending.get(exec.token)
      if (capture) capture.conclude = () => exec.concludeTurn()
    },
    isComplete(agent) { return progressFor(agent).done },
  })

  function treeFor(agent: Agent): ExecutionTree {
    const existing = trees.get(agent)
    if (existing) return existing
    const key = createHash('sha256').update(agent.session.id).digest('hex')
    const tree = new ExecutionTree(join(resolveDshHome(), 'execution-tree', `${key}.jsonl`), agent.session.id)
    trees.set(agent, tree)
    return tree
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision.kind !== 'allow' || exec.name !== 'execute_skill' || !exec.agent) return decision
    if (reservedStep.has(exec.agent)) {
      return { kind: 'deny', reason: 'PLAN_STEP_REQUIRED: Await the previous skill verification and replan before calling another skill.',
        info: { name: 'AdaptivePlanner', code: 'PLAN_STEP_REQUIRED' } }
    }
    reservedStep.add(exec.agent)
    return decision
  })

  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'execute_skill' || !exec.agent) return next()
    const call = validateSkillCall(exec.arguments)
    const before = await ctx.mujocoBridge.robotState(exec.signal)
    exec.signal.throwIfAborted()
    pending.set(exec.token, { call, beforeRevision: before.revision,
      effort: stepEfforts.get(exec.agent) ?? currentEffort(exec.agent) })
    return next()
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    if (exec.name !== 'execute_skill' || !exec.agent || exec.signal.aborted) return next()
    const agent = exec.agent
    const capture = pending.get(exec.token)
    pending.delete(exec.token)
    if (!capture) {
      if (!result.isError || result.error.info?.code !== 'LOOP_DETECTED') return next()
      const call = validateSkillCall(exec.arguments)
      const tree = treeFor(agent)
      const node = tree.record({
        ...call, before_revision: null, after_revision: null,
        reasoning_effort: stepEfforts.get(agent) ?? currentEffort(agent),
        bridge_error: 'LOOP_DETECTED',
      }, { passed: false, reason: 'LOOP_DETECTED: choose a different corrective action.', scene: {} })
      selectEffort(agent, node.next_reasoning_effort)
      return { kind: 'block', feedback: result.content, info: result.error.info,
        additionalContexts: [recoveryMessage(node, tree.checkpoint)] }
    }

    const prior = await next()
    if (prior.kind === 'block') return prior
    const { call, beforeRevision, effort } = capture
    const physical = !result.isError && isRecord(result.value) ? result.value : undefined
    const bridgeSuccess = physical?.success === true
    const bridgeError = result.isError ? result.error.info?.code ?? 'TOOL_ERROR'
      : typeof physical?.error_code === 'string' ? physical.error_code : null
    let after: Snapshot | undefined
    let verdict: Verdict
    let verifierError: string | undefined
    const views = verificationViews(call)
    try {
      after = await sceneContent(ctx.mujocoBridge, ctx.attachments, exec.signal, views)
      verdict = await verifySkill(ctx.llm, call, after, exec.signal)
    } catch (error) {
      exec.signal.throwIfAborted()
      verifierError = error instanceof HarnessError ? error.code
        : error instanceof Error && error.name === 'TimeoutError' ? 'VERIFIER_TIMEOUT' : 'VERIFIER_UNAVAILABLE'
      verdict = { passed: false, reason: 'VERIFICATION_UNAVAILABLE: reevaluate the scene before proceeding.', scene: {} }
    }
    exec.signal.throwIfAborted()
    if (result.isError && verdict.passed) {
      verdict = { passed: false,
        reason: 'The goal appears satisfied in the after frame, but the skill transport did not return a valid result. Reevaluate the live scene.',
        scene: verdict.scene }
    }
    if (verdict.passed && !bridgeSuccess) {
      verdict = { passed: false,
        reason: `The simulator did not verify the skill outcome (${bridgeError ?? 'UNCONFIRMED'}). Correct the subgoal before continuing.`,
        scene: {} }
    }
    const attempt: Attempt = {
      skill_name: call.skill_name,
      args: call.args,
      before_revision: beforeRevision,
      after_revision: after?.revision ?? null,
      reasoning_effort: effort,
      verifier_effort: VERIFY_EFFORT,
      ...(verifierError ? { verifier_error: verifierError } : {}),
      bridge_success: bridgeSuccess,
      bridge_error: bridgeError,
      verifier_views: [...views],
      after_images: after ? imageIds(after) : [],
    }
    const tree = treeFor(agent)
    const progress = progressFor(agent)
    if (bridgeSuccess) progress.notePhysicalSuccess(call)
    const node = tree.record(attempt, verdict)
    selectEffort(agent, node.next_reasoning_effort)
    if (!verdict.passed) {
      return {
        kind: 'block',
        feedback: [{ type: 'text', text: `VERIFICATION_FAILED: ${verdict.reason}`
          + (bridgeError ? ` Simulator result: ${bridgeError}.` : '') }],
        info: { name: 'AdaptivePlanner', code: 'VERIFICATION_FAILED' },
        additionalContexts: [...(prior.additionalContexts ?? []), recoveryMessage(node, tree.checkpoint)],
      }
    }
    if (compaction) compactImages(agent.session, true)
    progress.recordVerified(call)
    if (progress.done && capture.conclude && physical) {
      capture.conclude()
      writeTerminal('completed', progress)
      return { kind: 'accept', value: {
        ...physical, task_complete: true, checkpoint_id: node.id, verified_checkpoints: progress.verified,
      } }
    }
    const checkpoint = createUserMessage({
      source: { kind: 'embodied-checkpoint' },
      content: [{ type: 'text', text: JSON.stringify({
        ...summary(node), ...(progress.next ? { next_checkpoint: progress.next } : {}),
      }) }],
    })
    const additionalContexts = [...(prior.additionalContexts ?? []), checkpoint,
      ...(tree.recovery ? [pendingRecovery(tree.recovery)] : [])]
    return {
      kind: 'accept',
      content: [{ type: 'text', text: JSON.stringify({
        success: true, duration_sec: physical?.duration_sec ?? null, error_code: null,
        visually_verified: true, reason: verdict.reason, checkpoint_id: node.id,
      }) }],
      additionalContexts,
    }
  })

  ctx.on('tools/result', (exec): undefined => {
    pending.delete(exec.token)
    return undefined
  })

  ctx.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
    const decision = await next()
    if (decision.kind === 'enter') {
      reservedStep.delete(agent)
      const effort = modelSelection.reasoningEffort === 'high' ? 'high' : 'low'
      stepEfforts.set(agent, effort)
      // Selection for this step has already been captured. Spend its high pulse exactly once.
      if (effort === 'high') selectEffort(agent, 'low')
      if (compaction) {
        compactFailedAttempts(agent.session)
        const hasCurrent = decision.messages.some(message => message.source.kind === 'embodied-observation')
        compactImages(agent.session, !hasCurrent)
      }
    }
    return decision
  }, { prepend: true })

  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    const progress = progressFor(agent)
    if (progress.done) return
    const goal = trees.get(agent)?.recovery
    const outstanding = progress.next ?? goal?.failure_id
    if (!outstanding) return
    const lastReply = agent.session.surface.nodes.map(seq => agent.session.eventAt(seq))
      .findLast(event => event?.type === 'assistant/message' && event.data.turn === turn)
    if (lastReply?.type === 'assistant/message'
        && lastAssistantStreamChunk(lastReply.data.stream, 'finish')?.reason.kind === 'max-tokens') {
      if (budgetContinuation.has(agent)) {
        writeTerminal('incomplete', progress, goal?.skill_name)
        return
      }
      budgetContinuation.add(agent)
      const omitted = createUserMessage({
        source: { kind: 'embodied-attempt-summary' },
        content: [{ type: 'text', text: '{"status":"planning_budget_capped","actions_dispatched":0}' }],
      })
      agent.session.append('user/message', omitted, {
        surfaceOp: { op: 'replace', startSeq: lastReply.seq, endSeq: lastReply.seq },
        sourceEventSeqs: [lastReply.seq],
      })
      selectEffort(agent, 'low')
      agent.followup(createUserMessage({
        source: { kind: 'embodied-recovery' },
        content: [{ type: 'text', text: 'Continue from the current scene after the capped planning response. '
          + `Next checkpoint: ${progress.next ?? goal?.skill_name}. Choose one concise tool call now.` }],
      }))
      return
    }
    if (reminded.get(agent) === outstanding) {
      writeTerminal('incomplete', progress, goal?.skill_name)
      return
    }
    reminded.set(agent, outstanding)
    agent.steer(progress.next ? createUserMessage({
      source: { kind: 'embodied-recovery' },
      content: [{ type: 'text', text: `Task still pending. Next declared checkpoint: ${progress.next}. Resume from the current scene, or report the task incomplete if blocked.` }],
    }) : pendingRecovery(goal!))
  })

  ctx.on('agent/request-error', async ({ agent }, next) => {
    const action = await next()
    if (compaction && action?.kind === 'retry') {
      compactFailedAttempts(agent.session)
      compactImages(agent.session, true)
    }
    return action
  }, { prepend: true })
}
