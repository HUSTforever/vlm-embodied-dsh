import type {} from '@deepseek-ai/dsh-compaction-image-offload/projection'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { validateSkillCall } from '../dsh-plugin-mujoco-bridge/contracts.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'embodied-attempt-summary': { kind: 'embodied-attempt-summary' }
  }
}

/** Replace complete failed tool exchanges together so no unmatched tool results remain. */
export function compactFailedAttempts(session: Session): number {
  const surface = [...session.surface.nodes]
  let folded = 0
  for (let start = 0; start < surface.length; start++) {
    const event = session.eventAt(surface[start])
    if (event?.type !== 'assistant/message') continue
    const calls = event.data.message.content.filter(block => block.type === 'tool-call')
    if (!calls.some(call => call.name === 'execute_skill')) continue
    const waiting = new Map(calls.map(call => [call.id, call]))
    const failed = []
    let end = start
    while (end + 1 < surface.length && waiting.size) {
      const result = session.eventAt(surface[end + 1])
      if (result?.type !== 'tool/result') break
      const call = waiting.get(result.data.message.toolCallId)
      if (!call) break
      waiting.delete(call.id)
      end++
      if (call.name === 'execute_skill' && result.data.message.isError) {
        const reason = result.data.message.content
          .filter(block => block.type === 'text').map(block => block.text).join(' ')
          .replace(/\s+/g, ' ').slice(0, 160)
        let action
        try {
          const checked = validateSkillCall(JSON.parse(call.arguments))
          action = { skill: checked.skill_name, args: checked.args }
        } catch {
          action = { skill: 'invalid_skill_arguments' }
        }
        failed.push({ ...action, status: 'failed', reason })
      }
    }
    if (waiting.size || !failed.length) continue
    const message = createUserMessage({
      source: { kind: 'embodied-attempt-summary' },
      content: [{ type: 'text', text: JSON.stringify({ attempts: failed }) }],
    })
    session.append('user/message', message, {
      surfaceOp: { op: 'replace', startSeq: surface[start], endSeq: surface[end] },
      sourceEventSeqs: surface.slice(start, end + 1),
    })
    folded++
    start = end
  }
  return folded
}

/** Omit historical simulator images on the next request through DSH's durable projection. */
export function compactImages(session: Session, keepLatest: boolean): number {
  const targets: { seq: SessionSeq; imageIndexes: number[] }[] = []
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (!event || (event.type !== 'tool/result'
      && (event.type !== 'user/message' || event.data.source.kind !== 'embodied-observation'))) continue
    const message = session.deriveEventMessage(event)
    if (!message) continue
    const imageIndexes: number[] = []
    let index = 0
    for (const block of message.content) {
      if (block.type !== 'image') continue
      if (!block.offloaded) imageIndexes.push(index)
      index++
    }
    if (imageIndexes.length) targets.push({ seq, imageIndexes })
  }
  if (keepLatest) targets.pop()
  if (targets.length) session.append('image/offload', { targets })
  return targets.reduce((sum, entry) => sum + entry.imageIndexes.length, 0)
}
