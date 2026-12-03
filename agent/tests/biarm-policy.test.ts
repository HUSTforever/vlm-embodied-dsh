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
import { apply } from '../plugins/dsh-plugin-biarm/index.ts'

const image = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGOcoSHHgA0wYRUdtBIAszYA7gV1kJcAAAAASUVORK5CYII='

test('the pi05 profile admits only the semantic dual grasp and redacts privileged fields', async () => {
  const paths: string[] = []
  const bodies: unknown[] = []
  const sha = 'a'.repeat(64)
  const secretMarker = 'PRIVATE_CUBE_POSE'
  const server = createServer(async (request, response) => {
    paths.push(request.url ?? '')
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (chunks.length) bodies.push(JSON.parse(Buffer.concat(chunks).toString()))
    response.setHeader('content-type', 'application/json')
    const common = { backend: 'pi05', checkpoint_sha256: sha, cube_xyz: [secretMarker, 2, 3] }
    const run = { ...common, attempt_id: 'seed-76000-fixture', seed: 76000, success: true,
      reason: 'success', steps: 60, duration_sim_s: 1.2, policy_responses: 3,
      left_blue_lifted: true, right_red_lifted: true, last_frame_png_base64: image }
    response.end(JSON.stringify(request.url === '/policy/status'
      ? { ...common, ready: true, default_seed: 76000 }
      : run))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const ctx = new Context()
  const home = await mkdtemp(join(tmpdir(), 'biarm-policy-test-'))
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(Attachments, { dshHome: home })
    apply(ctx, { baseUrl: `http://127.0.0.1:${address.port}`, backend: 'pi05' })
    assert.deepEqual(ctx.tools.schemas().map(tool => tool.name).sort(),
      ['biarm_pick_both', 'biarm_policy_status'])

    async function call(name: string, args: object) {
      const { results } = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: ToolCallId(name), name, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal,
      })
      return results[0].result
    }

    const status = await call('biarm_policy_status', {})
    assert.equal(status.isError, false)
    assert.ok(!JSON.stringify(status).includes(secretMarker))
    const invalid = await call('biarm_pick_both', { seed: 76000, joints: [0] })
    assert.equal(invalid.isError, true)
    assert.deepEqual(paths, ['/policy/status'])

    const run = await call('biarm_pick_both', {})
    assert.equal(run.isError, false, JSON.stringify(run.error))
    assert.deepEqual(paths, ['/policy/status', '/policy/dual-pick'])
    assert.deepEqual(bodies, [{}])
    assert.match(JSON.stringify(run.value), /"success":true/)
    assert.ok(!JSON.stringify(run).includes(secretMarker))
    assert.deepEqual(run.content.filter(block => block.type === 'image').map(block => block.attachment.width), [8])
    assert.ok(!JSON.stringify(run).includes(image))
    const repeated = await call('biarm_pick_both', { seed: 76001 })
    assert.equal(repeated.isError, true)
    assert.deepEqual(paths, ['/policy/status', '/policy/dual-pick'])
  } finally {
    await ctx.fiber.dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(home, { recursive: true, force: true })
  }
})
