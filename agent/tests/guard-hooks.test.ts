import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import { apply as applyGuard } from '../plugins/dsh-plugin-embodied-guard/index.ts'

test('native Cordis policy blocks repeats and invalid calls before dispatch', async () => {
  const ctx = new Context()
  let dispatched = 0
  let sequence = 0
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(NativeToolExecutor)
    applyGuard(ctx)
    ctx.tools.register(defineTool({
      name: 'execute_skill',
      description: 'Record one test physical attempt.',
      parameters: {
        skill_name: { type: 'string', required: true },
        args: { type: 'object', required: true, additionalProperties: true },
        timeout_sec: { type: 'number', required: true },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {
          success: { type: 'boolean', required: true },
        } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute({ skill_name }) {
        dispatched++
        return { success: skill_name === 'reset_home' }
      },
    }))

    async function call(skill_name: string, args: object, timeout_sec = 3) {
      const results = await ctx.tools.execute({
        calls: [{
          type: 'tool-call', id: ToolCallId(String(++sequence)), name: 'execute_skill',
          arguments: JSON.stringify({ skill_name, args, timeout_sec }),
        }],
        signal: new AbortController().signal,
      })
      return results.results[0].result
    }
    const place = { obj_name: 'red_cube', target_zone: 'target_zone' }
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await call('pick_and_place', place)
      assert.equal(result.isError, false)
      assert.deepEqual(result.value, { success: false })
    }
    const blocked = await call('pick_and_place', { target_zone: 'target_zone', obj_name: 'red_cube' }, 7)
    assert.equal(blocked.error?.info?.code, 'LOOP_DETECTED')
    assert.ok(blocked.content.some(block => block.type === 'text' && block.text.includes('LOOP_DETECTED')))
    assert.equal((await call('open_drawer', {}, 15.1)).error?.info?.code, 'INVALID_TIMEOUT')
    assert.equal((await call('stack', { top_obj: 'unknown_cube', base_obj: 'red_cube' })).error?.info?.code, 'INVALID_TARGET')
    assert.equal((await call('invalid_skill', {})).error?.info?.code, 'INVALID_SKILL')
    assert.equal(dispatched, 3)

    assert.equal((await call('reset_home', {}, 15)).isError, false)
    assert.equal((await call('pick_and_place', place)).isError, false)
    assert.equal(dispatched, 5)
  } finally {
    await ctx.fiber.dispose()
  }
})
