import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { agentDir, projectDir } from '../runtime.mjs'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGOcoSHHgA0wYRUdtBIAszYA7gV1kJcAAAAASUVORK5CYII='

function json(response, data) {
  response.setHeader('Content-Type', 'application/json')
  response.end(JSON.stringify(data))
}

function stream(response, block, value, extra, reasoning, stopReason) {
  const text = block.type === 'text'
  const blocks = [...(reasoning ? [[{ type: 'thinking', thinking: '' }, reasoning]] : []),
    [block, value], ...(extra ? [extra] : [])]
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const events = [
    { type: 'message_start', message: { id: 'mock', model: 'deepseek-flash', usage: { input_tokens: 1, output_tokens: 0 } } },
    ...blocks.flatMap(([item, content], index) => [
      { type: 'content_block_start', index, content_block: item },
      { type: 'content_block_delta', index, delta: item.type === 'thinking'
        ? { type: 'thinking_delta', thinking: content } : item.type === 'text'
        ? { type: 'text_delta', text: content }
        : { type: 'input_json_delta', partial_json: JSON.stringify(content) } },
      { type: 'content_block_stop', index },
    ]),
    { type: 'message_delta', delta: { stop_reason: stopReason ?? (text ? 'end_turn' : 'tool_use'), stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]
  for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  response.end()
}

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}

test('Cordis rejects false placement success, guards repeats and uses only two cheap verifier views', async () => {
  let moves = 0
  let verifications = 0
  const verificationImages = []
  const verificationSettings = []
  const placement = { obj_name: 'red_cube', target_zone: 'target_zone' }
  const efforts = []
  const planningImages = []
  const planningBudgets = []
  const summaries = []
  const oldThought = 'mock failed attempt thought kept only in the raw audit log'
  const bridge = createServer((request, response) => {
    request.resume()
    if (request.url === '/exec_skill') {
      moves++
      return json(response, { success: moves > 2, duration_sec: 0.01,
        error_code: moves === 1 ? 'PLACE_OFFSET' : moves === 2 ? 'GRIP_SLIP' : null })
    }
    const frame = { mime_type: 'image/png', data: png }
    return json(response, {
      revision: moves, simulation_time: moves,
      joint_positions: { base_yaw: 0, shoulder_pitch: 0, elbow_pitch: 0, wrist_pitch: 0, wrist_yaw: 0 },
      gripper: { left_slide_m: 0, right_slide_m: 0, opening_m: 0.084 },
      images: { third_person: frame, wrist: frame, side_view: frame },
    })
  })
  const api = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (!request.url.endsWith('/messages')) {
      response.statusCode = 404
      return json(response, { type: 'error', error: { type: 'not_found_error', message: 'No Files API' } })
    }
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if ((JSON.stringify(body.system) ?? '').includes('independent visual verifier')) {
      ++verifications
      const passed = verifications <= 2 || verifications >= 4
      verificationImages.push(body.messages.flatMap(message => message.content).filter(block => block.type === 'image').length)
      verificationSettings.push([body.thinking?.type, body.max_tokens])
      return stream(response, { type: 'text', text: '' }, JSON.stringify({
        passed, reason: passed ? 'The required after state is visible.' : 'Red center is outside the 25 mm ring.',
      }))
    }
    const step = efforts.push(body.output_config?.effort)
    const history = body.messages.flatMap(message => message.content)
    planningImages.push(history.filter(block => block.type === 'image').length)
    planningBudgets.push(body.max_tokens)
    summaries.push(history.some(block => block.type === 'text' && block.text.startsWith('{"attempts":')))
    assert.ok(!JSON.stringify(history).includes(oldThought))
    if (step === 6) return stream(response, { type: 'text', text: '' }, 'Premature completion.')
    if (step === 8) return stream(response, { type: 'text', text: '' }, 'Verified recovery.')
    const skill = step === 5 ? 'reset_home' : 'pick_and_place'
    return stream(response, { type: 'tool_use', id: `tool_${step}`, name: 'execute_skill', input: {} },
      { skill_name: skill, args: skill === 'reset_home' ? {} : placement, timeout_sec: 2 }, step === 1 ? [
        { type: 'tool_use', id: 'batched_second_skill', name: 'execute_skill', input: {} },
        { skill_name: 'pick_and_place', args: { obj_name: 'red_cube', target_zone: 'target_zone' }, timeout_sec: 2 },
      ] : undefined, step === 1 ? oldThought : undefined)
  })
  const home = await mkdtemp(join(tmpdir(), 'adaptive-planner-test-'))
  try {
    const [bridgeUrl, apiUrl] = await Promise.all([listen(bridge), listen(api)])
    const child = spawn(process.execPath, [join(agentDir, 'run.mjs'), '--json', 'Place the red cube in the target zone.'], {
      cwd: projectDir,
      env: { ...process.env, DEEPSEEK_API_KEY: 'local-adaptive-test',
        DEEPSEEK_BASE_URL: apiUrl, MUJOCO_BRIDGE_URL: bridgeUrl, EMBODIED_DSH_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => child.kill('SIGTERM'), 30_000)
    try {
      const [code] = await once(child, 'close')
      assert.equal(code, 0, stdout + '\n' + stderr)
      const events = stdout.trim().split('\n').map(line => JSON.parse(line))
      assert.ok(events.some(event => event.type === 'thinking' && event.text === oldThought))
      const errors = events.filter(event => event.type === 'tool_result' && event.status === 'error')
      assert.deepEqual(errors.map(event => event.error?.code), [
        'VERIFICATION_FAILED', 'PLAN_STEP_REQUIRED', 'VERIFICATION_FAILED', 'VERIFICATION_FAILED', 'LOOP_DETECTED',
      ])
      assert.match(errors[0].result, /PLACE_OFFSET/)
      assert.match(errors[2].result, /GRIP_SLIP/)
      assert.equal(moves, 5)
      assert.equal(verifications, 5)
      assert.deepEqual(verificationImages, [2, 2, 2, 2, 2])
      assert.deepEqual(verificationSettings, Array.from({ length: 5 }, () => ['disabled', 150]))
      assert.deepEqual(efforts, ['low', 'high', 'low', 'low', 'low', 'low', 'low', 'low'])
      assert.deepEqual(planningImages, Array(8).fill(3))
      assert.deepEqual(planningBudgets, Array(8).fill(1400))
      assert.equal(summaries[0], false)
      assert.equal(summaries[1], true)
      assert.equal(events.find(event => event.type === 'final')?.text, 'Verified recovery.')
    } finally {
      clearTimeout(timer)
    }
  } finally {
    await Promise.all([bridge, api].map(server => new Promise(resolve => {
      server.closeAllConnections()
      server.close(resolve)
    })))
    await rm(home, { recursive: true, force: true })
  }
})

test('Baseline submits an enum-constrained plan in one response and journals its usage', async () => {
  const bridge = createServer((request, response) => {
    const frame = { mime_type: 'image/png', data: png }
    json(response, {
      revision: 1, simulation_time: 0,
      joint_positions: { base_yaw: 0, shoulder_pitch: 0, elbow_pitch: 0, wrist_pitch: 0, wrist_yaw: 0 },
      gripper: { left_slide_m: 0, right_slide_m: 0, opening_m: 0.084 },
      images: { third_person: frame, wrist: frame, side_view: frame },
    })
  })
  const requests = []
  const api = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (!request.url.endsWith('/messages')) {
      response.statusCode = 404
      return json(response, { type: 'error', error: { type: 'not_found_error', message: 'No Files API' } })
    }
    requests.push(JSON.parse(Buffer.concat(chunks).toString()))
    stream(response, { type: 'tool_use', id: 'plan-submit', name: 'submit_plan', input: {} }, {
      plan: [
        { skill_name: 'open_drawer', args: {}, timeout_sec: 10 },
        { skill_name: 'pick_and_place', args: { obj_name: 'red_cube', target_zone: 'target_zone' }, timeout_sec: 10 },
        { skill_name: 'close_drawer', args: {}, timeout_sec: 10 },
      ],
    })
  })
  const home = await mkdtemp(join(tmpdir(), 'baseline-plan-test-'))
  try {
    const [bridgeUrl, apiUrl] = await Promise.all([listen(bridge), listen(api)])
    const metrics = join(home, 'usage.jsonl')
    const child = spawn(process.execPath, [join(agentDir, 'run.mjs'), '--json', 'Perform the tabletop plan.'], {
      cwd: projectDir,
      env: { ...process.env, EMBODIED_MODE: 'baseline_open_loop', EMBODIED_METRICS_PATH: metrics,
        DEEPSEEK_API_KEY: 'local-baseline-test', DEEPSEEK_BASE_URL: apiUrl,
        MUJOCO_BRIDGE_URL: bridgeUrl, EMBODIED_DSH_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => child.kill('SIGTERM'), 15_000)
    try {
      const [code] = await once(child, 'close')
      assert.equal(code, 0, stdout + '\n' + stderr)
      const events = stdout.trim().split('\n').map(line => JSON.parse(line))
      const result = events.find(event => event.type === 'tool_result')
      assert.equal(result?.status, 'completed')
      assert.equal(JSON.parse(result.result).plan.length, 3)
      assert.equal(requests.length, 1)
      assert.deepEqual(requests[0].tools.map(tool => tool.name), ['submit_plan'])
      const fields = requests[0].tools[0].input_schema.properties.plan.items.properties.args.properties
      assert.deepEqual(fields.target_zone.enum, ['target_zone', 'parking_zone'])
      assert.deepEqual(fields.obj_name.enum, ['red_cube', 'green_cube', 'blue_cube'])
      const ledger = (await readFile(metrics, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      assert.deepEqual(ledger.map(row => row.phase), ['start', 'usage', 'end'])
      assert.equal(new Set(ledger.map(row => row.request_id)).size, 1)
      assert.equal(ledger[1].tokens, 2)
    } finally {
      clearTimeout(timer)
    }
  } finally {
    await Promise.all([bridge, api].map(server => new Promise(resolve => {
      server.closeAllConnections()
      server.close(resolve)
    })))
    await rm(home, { recursive: true, force: true })
  }
})

test('a capped recovery restarts once at low, then verified placement and close end the native task', async () => {
  const dispatched = []
  const requests = []
  const objectives = ['drawer:open', 'red_cube:held', 'red_cube:target_zone', 'drawer:closed']
  const sequence = [
    ['open_drawer', {}], ['pick', { obj_name: 'red_cube' }],
    ['place', { obj_name: 'red_cube', target_zone: 'target_zone' }], ['close_drawer', {}],
  ]
  const bridge = createServer(async (request, response) => {
    if (request.url === '/exec_skill') {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      dispatched.push(JSON.parse(Buffer.concat(chunks).toString()).skill)
      return json(response, { success: true, duration_sec: 0.01, error_code: null })
    }
    assert.equal(request.url, '/obs')
    const frame = { mime_type: 'image/png', data: png }
    return json(response, {
      revision: dispatched.length, simulation_time: dispatched.length,
      joint_positions: { base_yaw: 0, shoulder_pitch: 0, elbow_pitch: 0, wrist_pitch: 0, wrist_yaw: 0 },
      gripper: { left_slide_m: 0, right_slide_m: 0, opening_m: 0.084 },
      images: { third_person: frame, wrist: frame, side_view: frame },
    })
  })
  const api = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (!request.url.endsWith('/messages')) {
      response.statusCode = 404
      return json(response, { type: 'error', error: { type: 'not_found_error', message: 'No Files API' } })
    }
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if ((JSON.stringify(body.system) ?? '').includes('independent visual verifier')) {
      return stream(response, { type: 'text', text: '' }, JSON.stringify({
        passed: dispatched.length !== 2, reason: 'Mock observation of current checkpoint.',
      }))
    }
    const step = requests.push(body.output_config?.effort)
    if (step === 3) return stream(response, { type: 'text', text: '' }, 'Capped response', undefined, undefined, 'max_tokens')
    const actionIndex = step < 3 ? step - 1 : step - 2
    if (actionIndex >= sequence.length) return stream(response, { type: 'text', text: '' }, 'Redundant planner call.')
    const [skill_name, args] = sequence[actionIndex]
    return stream(response, { type: 'tool_use', id: `checkpoint-${step}`, name: 'execute_skill', input: {} },
      { skill_name, args, timeout_sec: 2 }, step === 5 ? [
        { type: 'tool_use', id: 'extra-motion', name: 'execute_skill', input: {} },
        { skill_name: 'reset_home', args: {}, timeout_sec: 2 },
      ] : undefined)
  })
  const home = await mkdtemp(join(tmpdir(), 'terminal-checkpoints-test-'))
  try {
    const [bridgeUrl, apiUrl] = await Promise.all([listen(bridge), listen(api)])
    const child = spawn(process.execPath, [join(agentDir, 'run.mjs'), '--json', 'Perform the drawer task.'], {
      cwd: projectDir,
      env: { ...process.env, EMBODIED_MODE: 'full_system', EMBODIED_TASK_OBJECTIVES: JSON.stringify(objectives),
        DEEPSEEK_API_KEY: 'local-terminal-test', DEEPSEEK_BASE_URL: apiUrl,
        MUJOCO_BRIDGE_URL: bridgeUrl, EMBODIED_DSH_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => child.kill('SIGTERM'), 15_000)
    try {
      const [code] = await once(child, 'close')
      assert.equal(code, 0, stdout + '\n' + stderr)
      const events = stdout.trim().split('\n').map(line => JSON.parse(line))
      assert.deepEqual(requests, ['low', 'low', 'high', 'low', 'low'])
      assert.deepEqual(dispatched, sequence.map(([name]) => name))
      assert.equal(events.find(event => event.type === 'tool_result' && event.callId === 'extra-motion')?.error?.code, 'TASK_COMPLETE')
      assert.deepEqual(events.find(event => event.type === 'final')?.task_outcome,
        { status: 'completed', verified_checkpoints: objectives, remaining_checkpoints: [] })
      assert.deepEqual(events.filter(event => event.type === 'status' && event.phase === 'turn_end')
        .map(event => event.reason.kind), ['max-tokens', 'completed'])
      assert.equal(events.find(event => event.type === 'final')?.reason?.kind, 'completed')
    } finally {
      clearTimeout(timer)
    }
  } finally {
    await Promise.all([bridge, api].map(server => new Promise(resolve => {
      server.closeAllConnections()
      server.close(resolve)
    })))
    await rm(home, { recursive: true, force: true })
  }
})
