import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Attachments from '@deepseek-ai/dsh-attachment-local'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolsService from '@deepseek-ai/dsh-tools'
import { apply as applyVla } from '../plugins/dsh-plugin-vla-policy/index.ts'

const smallPng = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGOcoSHHgA0wYRUdtBIAszYA7gV1kJcAAAAASUVORK5CYII='

const baseState = {
  revision: 4,
  simulation_time: 1.2,
  steps: 30,
  joint_positions_rad: [0.1, -0.2, 0.3, 1.1, -0.1, -0.2, -1.5],
  gripper_opening: 0.8,
  policy_state: [21.6, -0.9, 0.2, 67.1, -0.8, -9.0, -88.8, -65],
  cube_lift_m: 0.004,
  gripper: 0.8,
  contacts: 0,
  lifted: false,
  success: false,
  limit_events: 2,
}

test('OpenArm VLA plugin exposes the policy tool and admits only selected frames', async () => {
  const requests: Array<{ url: string; body: string }> = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      requests.push({ url: request.url ?? '', body })
      response.setHeader('Content-Type', 'application/json')
      if (request.url === '/policy/rollout') {
        response.end(JSON.stringify({
          ...baseState,
          success: true,
          reason: 'success',
          max_lift_m: 0.061,
          contact_steps: 47,
          infer_calls: 6,
          infer_p50_ms: 257.4,
          infer_p95_ms: 289.1,
          elapsed_sec: 9.4,
          instruction: 'Pick and place the blue sponge.',
          policy_mode: 'policy',
          policy_error: '',
          frames: [
            { view: 'top', step: 0, png_base64: smallPng },
            { view: 'wrist', step: 0, png_base64: smallPng },
            { view: 'top', step: 180, png_base64: smallPng },
            { view: 'wrist', step: 180, png_base64: smallPng },
          ],
        }))
        return
      }
      const frames = request.url === '/obs?frames=false'
        ? undefined
        : [{ view: 'top', step: 30, png_base64: smallPng },
           { view: 'wrist', step: 30, png_base64: smallPng }]
      response.end(JSON.stringify({ ...baseState, ...(frames ? { frames } : {}) }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const home = await mkdtemp(join(tmpdir(), 'openarm-tools-'))
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(Attachments, { dshHome: home })
    applyVla(ctx, { baseUrl: `http://127.0.0.1:${address.port}` })
    assert.deepEqual(ctx.tools.schemas().map(tool => tool.name).sort(),
      ['openarm_act', 'openarm_observe', 'openarm_state'])

    async function call(name: string, args: object) {
      const { results } = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: ToolCallId(name), name, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal,
      })
      return results[0].result
    }

    const observed = await call('openarm_observe', {})
    assert.equal(observed.isError, false, JSON.stringify(observed.error))
    assert.deepEqual(observed.content.filter(block => block.type === 'image').map(block => block.attachment.width), [8, 8])
    assert.ok(observed.content.some(block => block.type === 'text' && block.text === 'Camera: top (step 30)'))

    const state = await call('openarm_state', {})
    assert.equal(state.isError, false, JSON.stringify(state.error))
    assert.ok(!state.content.some(block => block.type === 'image'))

    const acted = await call('openarm_act', { max_steps: 180, replan_steps: 5, time_budget_sec: 60 })
    assert.equal(acted.isError, false, JSON.stringify(acted.error))
    const body = JSON.parse(requests.at(-1)?.body ?? '{}')
    assert.deepEqual(body, {
      instruction: 'Pick and place the blue sponge.',
      max_steps: 180,
      replan_steps: 5,
      capture_every: 60,
      time_budget_sec: 60,
    })
    assert.equal((acted.value as { success: boolean }).success, true)
    const images = acted.content.filter(block => block.type === 'image')
    assert.equal(images.length, 2, 'only the newest frame per camera is rendered')
    assert.ok(acted.content.some(block => block.type === 'text' && block.text.includes('rollout succeeded')))

    const invalid = await call('openarm_act', { max_steps: 0 })
    assert.equal(invalid.isError, true)
  } finally {
    await ctx.fiber.dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(home, { recursive: true, force: true })
  }
})
