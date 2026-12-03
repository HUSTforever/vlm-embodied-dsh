import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { agentDir, projectDir } from '../runtime.mjs'

async function listen(handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  } }
}

const realBridge = process.env.BIARM_TEST_REAL_URL
const seed = Number(process.env.BIARM_TEST_SEED ?? 76000)
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGOcoSHHgA0wYRUdtBIAszYA7gV1kJcAAAAASUVORK5CYII='

test('the DSH launcher dispatches a π0.5 grasp and concludes the native turn', {
  timeout: realBridge ? 520_000 : 15_000,
}, async () => {
  let modelCalls = 0
  let bridgeCalls = 0
  let modelTools = []
  const bridge = realBridge ? null : await listen(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    ++bridgeCalls
    assert.equal(request.url, '/policy/dual-pick')
    assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { seed })
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ backend: 'pi05', checkpoint_sha256: 'a'.repeat(64),
      attempt_id: `seed-${seed}-fixture`, seed, success: true, reason: 'success',
      steps: 50, duration_sim_s: 1, policy_responses: 2,
      left_blue_lifted: true, right_red_lifted: true, last_frame_png_base64: png }))
  })
  const model = await listen(async (request, response) => {
    if (!request.url.endsWith('/messages')) {
      response.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    modelCalls++
    modelTools = body.tools.map(tool => tool.name).sort()
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const [event, data] of [
      ['message_start', { message: { id: 'model-fixture', model: 'deepseek-flash', usage: { input_tokens: 1, output_tokens: 0 } } }],
      ['content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'dual_grasp', name: 'biarm_pick_both', input: {} } }],
      ['content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ seed }) } }],
      ['content_block_stop', { index: 0 }],
      ['message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } }],
      ['message_stop', {}],
    ]) response.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`)
    response.end()
  })
  const home = await mkdtemp(join(tmpdir(), 'biarm-runtime-'))
  try {
    const child = spawn(process.execPath, [join(agentDir, 'run-biarm.mjs'), '--json',
      `左臂夹起蓝色方块，右臂夹起红色方块并同时保持。仿真 seed: ${seed}`], {
      cwd: projectDir,
      env: { ...process.env, DEEPSEEK_API_KEY: 'local-model-fixture',
        DEEPSEEK_BASE_URL: model.url, BIARM_BACKEND: 'pi05',
        BIARM_BRIDGE_URL: realBridge ?? bridge.url, BIARM_DSH_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => child.kill('SIGTERM'), realBridge ? 510_000 : 10_000)
    try {
      const [code] = await once(child, 'close')
      assert.equal(code, 0, stdout + '\n' + stderr)
    } finally {
      clearTimeout(timer)
    }
    const events = stdout.trim().split('\n').map(line => JSON.parse(line))
    const results = events.filter(event => event.type === 'tool_result')
    assert.equal(results.length, 1, stdout)
    assert.equal(results[0].status, 'completed', stdout)
    const verdict = JSON.parse(results[0].result)
    assert.equal(verdict.backend, 'pi05')
    assert.equal(verdict.seed, seed)
    assert.ok(verdict.policy_responses > 0, stdout)
    if (!realBridge) {
      assert.equal(verdict.success, true)
      assert.equal(bridgeCalls, 1)
    }
    assert.equal(events.find(event => event.type === 'final')?.reason?.kind, 'completed', stdout)
    assert.deepEqual(modelTools, ['biarm_pick_both', 'biarm_policy_status'])
    assert.equal(modelCalls, 1)
    if (realBridge) console.log(JSON.stringify(verdict))
  } finally {
    await Promise.all([bridge?.close(), model.close(), rm(home, { recursive: true, force: true })])
  }
})
