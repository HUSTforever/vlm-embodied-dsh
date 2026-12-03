import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'

export const name = 'dsh-plugin-eval-metrics'
export const inject = ['llm']

/** Meter all actual requests, including the planner's auxiliary visual verification. */
export function apply(ctx: Context, config: { path: string }): void {
  ctx.on('llm/stream', async function* (options, next) {
    const start = performance.now()
    const request_id = randomUUID()
    let outcome = 'incomplete'
    const purpose = options.purpose ?? 'planning'
    const write = (phase: 'start' | 'usage' | 'end', data: object) => {
      appendFileSync(config.path, JSON.stringify({ request_id, phase, purpose, ...data }) + '\n', { mode: 0o600 })
    }
    write('start', { reasoning_effort: options.reasoningEffort ?? null, max_tokens: options.maxTokens ?? null })
    try {
      for await (const chunk of next()) {
        if (chunk.type === 'usage') {
          const usage = chunk.usage
          const input = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
          write('usage', { input_tokens: input, output_tokens: usage.outputTokens,
            tokens: usage.totalTokens ?? input + usage.outputTokens })
        }
        if (chunk.type === 'finish') outcome = chunk.reason.kind
        yield chunk
      }
    } finally {
      write('end', {
        elapsed_sec: (performance.now() - start) / 1000,
        outcome,
      })
    }
  })
}
