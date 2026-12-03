import type LlmRuntime from '@deepseek-ai/dsh-llm'
import { BlockAssembler, createUserMessage, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { isRecord } from '../dsh-plugin-mujoco-bridge/contracts.ts'
import type { SkillCall } from '../dsh-plugin-mujoco-bridge/contracts.ts'
import type { Verdict } from './execution-tree.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap {
    'embodied-verification': true
  }
}

export interface Snapshot {
  revision: number
  content: ContentBlock[]
}

export const VERIFY_VIEWS = ['third_person', 'wrist'] as const
export const VERIFY_EFFORT = 'off'
export const VERIFY_MAX_TOKENS = 150

export function verificationViews(call: Pick<SkillCall, 'skill_name'>) {
  return call.skill_name === 'stack' ? ['side_view', 'third_person'] as const : VERIFY_VIEWS
}

function expectedState(call: SkillCall): [string, string] {
  switch (call.skill_name) {
    case 'open_drawer': return ['drawer', 'open']
    case 'close_drawer': return ['drawer', 'closed']
    case 'pick': return [call.args.obj_name, 'held']
    case 'place':
    case 'pick_and_place': return [call.args.obj_name, `in_${call.args.target_zone}`]
    case 'stack': return [call.args.top_obj, `on_${call.args.base_obj}`]
    case 'reset_home': return ['robot', 'home']
  }
}

/** Bind a strict, compact visual verdict to the subgoal supplied in the request. */
export function parseVerdict(text: string, call: SkillCall): Verdict {
  const value: unknown = JSON.parse(text.trim())
  if (!isRecord(value) || typeof value.passed !== 'boolean' || typeof value.reason !== 'string'
      || !value.reason.trim() || Object.keys(value).length !== 2) throw new Error('Invalid verifier verdict.')
  const [object, destination] = expectedState(call)
  return { passed: value.passed, reason: value.reason.trim().slice(0, 160),
    scene: value.passed ? { [object]: destination } : {} }
}

export async function verifySkill(
  llm: LlmRuntime, call: SkillCall, after: Snapshot, signal: AbortSignal,
): Promise<Verdict> {
  const [object, destination] = expectedState(call)
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(35_000)])
  const source = { kind: 'user' } as const
  const messages = [createUserMessage({
    source,
    content: [
      { type: 'text', text: `Verify ${JSON.stringify({ skill: call.skill_name, args: call.args })}. Required after-state: ${object}=${destination}. The two labeled images are AFTER execution.` },
      ...after.content,
    ],
  })]
  const system = [
    'You are an independent visual verifier for a MuJoCo tabletop. Judge the exact requested outcome from the two AFTER views.',
    'A pick passes only if the named cube is visibly lifted and between the fingers.',
    'For target_zone, the released cube center must be inside or on the dark 25 mm ring. A centered cube can hide the cross and inner ring. Use the midpoint of the opposite outer marks to infer the ring center in that case, and judge the position of the cube footprint, not its shadow. Overlap with the outer yellow pad is insufficient.',
    'parking_zone is the separate cyan pad. For arm home, use the public proprioception.',
    'The public gripper opening is measured in meters. At 0.08 m or above the jaws are open wider than a 50 mm cube and cannot be clamping it. Do not mistake a finger projection or shadow for holding.',
    call.skill_name === 'stack'
      ? 'Use side_view as primary evidence: named top color vertically above the named base, horizontally aligned, bottom touching the base top with no visible gap. Use third_person to confirm the color pair. If the 0.08 m or wider open jaws only overlap in projection while these contact criteria hold, this is released, not held.'
      : 'Confirm the requested after-state using the labeled images.',
    'If the evidence is uncertain, set passed=false. Output only JSON {"passed":boolean,"reason":"short visual fact"}, no markdown or joint angles.',
  ].join(' ')
  for (const retry of [false, true]) {
    const assembler = new BlockAssembler()
    const stream = llm.stream({
      provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: ReasoningEffortId(VERIFY_EFFORT),
      purpose: 'embodied-verification', signal: requestSignal,
      maxTokens: VERIFY_MAX_TOKENS,
      messages, system: retry ? system + ' Return the short JSON verdict immediately.' : system,
    })
    for await (const chunk of stream) assembler.push(chunk)
    requestSignal.throwIfAborted()
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') throw LlmError.fromFailure(finish.failure)
    if (finish.kind === 'max-tokens') {
      if (!retry) continue
      throw new HarnessError('The visual verifier exhausted its response budget.', 'VERIFIER_MAX_TOKENS')
    }
    const text = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('')
    try {
      return parseVerdict(text, call)
    } catch (error) {
      if (retry) throw new HarnessError('The visual verifier returned an invalid verdict.', 'VERIFIER_INVALID_VERDICT', { cause: error })
    }
  }
  throw new Error('Visual verification attempts exhausted.')
}
