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
import { apply as applyBridge } from '../plugins/dsh-plugin-mujoco-bridge/index.ts'

const smallPng = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGOcoSHHgA0wYRUdtBIAszYA7gV1kJcAAAAASUVORK5CYII='

test('Cordis bridge admits only selected images and exposes proprioception without ground truth', async () => {
  const requests: string[] = []
  const server = createServer((request, response) => {
    requests.push(request.url ?? '')
    const frame = { mime_type: 'image/png', data: smallPng }
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({
      revision: 9,
      simulation_time: 0.5,
      joint_positions: { base_yaw: 0.1, shoulder_pitch: 0.2, elbow_pitch: 0.3, wrist_pitch: 0.4, wrist_yaw: 0.5 },
      gripper: { left_slide_m: 0, right_slide_m: 0, opening_m: 0.084 },
      images: { third_person: frame, wrist: frame, side_view: frame },
      objects: { red_cube: { position: [1, 2, 3] } },
    }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const home = await mkdtemp(join(tmpdir(), 'embodied-tools-'))
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(Attachments, { dshHome: home })
    applyBridge(ctx, { baseUrl: `http://127.0.0.1:${address.port}` })
    assert.deepEqual(ctx.tools.schemas().map(tool => tool.name).sort(), ['execute_skill', 'get_robot_state', 'observe_scene'])

    async function call(name: string, args: object) {
      const { results } = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: ToolCallId(name), name, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal,
      })
      return results[0].result
    }

    const observed = await call('observe_scene', { views: ['wrist', 'third_person'] })
    assert.equal(observed.isError, false, JSON.stringify(observed.error))
    assert.deepEqual(observed.content.filter(block => block.type === 'image').map(block => block.attachment.width), [8, 8])
    assert.ok(observed.content.some(block => block.type === 'text' && block.text === 'Camera: wrist'))
    assert.ok(!observed.content.some(block => block.type === 'text' && block.text.includes('Camera: side_view')))

    const state = await call('get_robot_state', {})
    assert.equal(state.isError, false, JSON.stringify(state.error))
    assert.ok(!state.content.some(block => block.type === 'image'))
    assert.ok(!JSON.stringify(state.value).includes('red_cube'))
    assert.ok(JSON.stringify(state.value).includes('opening_m'))
    assert.deepEqual(requests, ['/obs', '/obs'])
  } finally {
    await ctx.fiber.dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(home, { recursive: true, force: true })
  }
})
