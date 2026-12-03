import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { agentDir, projectDir } from '../runtime.mjs'

const real = process.env.BIARM_WAYPOINT_REAL_URL
const seed = Number(process.env.BIARM_WAYPOINT_TEST_SEED ?? 3)
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGOcoSHHgA0wYRUdtBIAszYA7gV1kJcAAAAASUVORK5CYII='
const privateMarker = 'SIM_PRIVATE_POSE'
const sides = ['right', 'left']
const colors = { right: 'red', left: 'blue' }

async function listen(handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  } }
}

async function read(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
}

function json(response, payload) {
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify(payload))
}

function toolReply(response, index, name, input) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const [event, data] of [
    ['message_start', { message: { id: 'waypoint-fixture', model: 'deepseek-flash', usage: { input_tokens: 1, output_tokens: 0 } } }],
    ['content_block_start', { index: 0, content_block: { type: 'tool_use', id: `waypoint_${index}`, name, input: {} } }],
    ['content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } }],
    ['message_stop', {}],
  ]) response.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`)
  response.end()
}

function fixtureBridge() {
  let previous
  const arm = y => ({ tcp_m: [.207, y, .346], joint_rad: Array(7).fill(0), opening: 1,
    bilateral_contact: false, lifted: false })
  const state = { revision: 1, seed, step: 0, hold_steps: 0, table_z: .30, sim_time_sec: 0,
    policy: 'waypoint_flow', arms: { left: arm(.125), right: arm(-.125) }, private_pose: privateMarker }
  return async (request, response) => {
    const args = await read(request)
    if (request.url === '/waypoint/obs') {
      const frames = ['top', 'wrist_left', 'wrist_right'].map(view =>
        ({ view, revision: state.revision, png_base64: png }))
      if (previous < state.revision) frames.push({ view: 'previous_top', revision: previous, png_base64: png })
      previous = state.revision
      return json(response, { state, frames, rgb_targets: Object.fromEntries(
        sides.map(side => [colors[side], { xy_m: [.28, side === 'left' ? .095 : -.095],
          pixel_uv: [92, 100], private_pose: privateMarker }]),
      ) })
    }
    assert.equal(args.revision, state.revision)
    state.revision++
    state.step += 50
    state.sim_time_sec = state.step / 30
    const hand = state.arms[args.arm]
    if (request.url === '/waypoint/move') {
      hand.tcp_m = [args.x, args.y, args.z]
      if (hand.bilateral_contact && args.z > .40) hand.lifted = true
    } else if (request.url === '/waypoint/gripper') {
      assert.ok(hand.tcp_m[2] < .36)
      hand.opening = args.opening
      hand.bilateral_contact = args.opening === 0
    } else {
      assert.equal(request.url, '/waypoint/verify')
      assert.ok(sides.every(side => state.arms[side].lifted && state.arms[side].bilateral_contact))
      state.hold_steps = 50
    }
    return json(response, { state, success: true, chunk_count: 1, frames_per_chunk: 50, pi05_calls: 0,
      private_pose: privateMarker })
  }
}

function lastTool(messages) {
  const parts = messages.flatMap(message => message.content).filter(block => block.type === 'tool_result')
  const last = parts.at(-1)?.content
  if (typeof last === 'string') return { data: JSON.parse(last), images: 0 }
  assert.ok(Array.isArray(last))
  const data = JSON.parse(last.find(item => item.type === 'text').text)
  return { data, images: last.filter(item => item.type === 'image').length }
}

test('DSH plans one waypoint at a time from photos, previous frames and robot state', {
  timeout: real ? 110_000 : 20_000,
}, async () => {
  const bridge = real ? null : await listen(fixtureBridge())
  const url = real ?? bridge.url
  if (real) {
    const response = await fetch(`${url}/waypoint/reset`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seed }) })
    assert.ok(response.ok)
    await response.json()
  }
  const plan = sides.flatMap(arm => ['clear', 'above', 'descend', 'close', 'lift'].flatMap(phase =>
    [{ arm, phase: 'observe' }, { arm, phase }],
  ))
  plan.push({ phase: 'observe' }, { phase: 'verify' })
  const xy = new Map()
  const observed = []
  let calls = 0
  const model = await listen(async (request, response) => {
    if (!request.url.endsWith('/messages')) return response.writeHead(404).end()
    const body = await read(request)
    assert.ok(!JSON.stringify(body).includes(privateMarker))
    if (!body.tools.length) return response.writeHead(422).end(JSON.stringify({
      calls, system: JSON.stringify(body.system)?.slice(0, 220),
    }))
    assert.deepEqual(body.tools.map(tool => tool.name).sort(),
      ['biarm_gripper', 'biarm_move_to', 'biarm_observe', 'biarm_verify_hold'])
    const action = plan[calls]
    if (!action) return response.writeHead(422).end()
    const { arm, phase } = action
    const previous = calls > 0 ? lastTool(body.messages) : null
    calls++
    if (phase === 'observe') {
      if (previous && previous.data.success === false) {
        return response.writeHead(422).end(JSON.stringify(previous.data))
      }
      return toolReply(response, calls, 'biarm_observe', {})
    }
    const { state, rgb_targets } = previous.data
    const imageCount = previous.images
    assert.equal(imageCount, observed.length ? 4 : 3)
    const allImages = body.messages.flatMap(message => message.content).filter(block => block.type === 'tool_result')
      .flatMap(block => Array.isArray(block.content) ? block.content : []).filter(block => block.type === 'image')
    assert.equal(allImages.length, imageCount, 'only the latest observation window survives projection')
    observed.push(imageCount)
    const revision = state.revision
    if (phase === 'verify') {
      assert.ok(sides.every(side => state.arms[side].bilateral_contact && state.arms[side].lifted))
      return toolReply(response, calls, 'biarm_verify_hold', { revision })
    }
    if (phase === 'close') return toolReply(response, calls, 'biarm_gripper', { revision, arm, opening: 0 })
    if (phase === 'clear') {
      xy.set(arm, rgb_targets[colors[arm]].xy_m)
      const [x, y, z] = state.arms[arm].tcp_m
      return toolReply(response, calls, 'biarm_move_to', { revision, arm, x, y, z: z + .09, orientation: 'keep' })
    }
    if (phase === 'lift') assert.ok(state.arms[arm].bilateral_contact)
    const [x, y] = xy.get(arm)
    return toolReply(response, calls, 'biarm_move_to', {
      revision, arm, x, y, z: state.table_z + (phase === 'descend' ? .04 : .14),
      orientation: 'down', yaw_deg: arm === 'right' ? 90 : -90,
    })
  })
  const home = await mkdtemp(join(tmpdir(), 'waypoint-agent-'))
  try {
    const child = spawn(process.execPath, [join(agentDir, 'run-biarm.mjs'), '--json',
      '观察当前和历史照片，用右手夹起红块、左手夹起蓝块并同时保持。'], {
      cwd: projectDir, env: { ...process.env, DEEPSEEK_API_KEY: 'local-fixture',
        DEEPSEEK_BASE_URL: model.url, BIARM_BACKEND: 'waypoint', BIARM_BRIDGE_URL: url, BIARM_DSH_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = '', errors = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { errors += chunk })
    const timer = setTimeout(() => child.kill('SIGTERM'), real ? 100_000 : 15_000)
    try {
      const [code] = await once(child, 'close')
      assert.equal(code, 0, output + '\n' + errors)
    } finally {
      clearTimeout(timer)
    }
    const events = output.trim().split('\n').map(line => JSON.parse(line))
    const outcomes = events.filter(event => event.type === 'tool_result').map(event => JSON.parse(event.result))
    const final = outcomes.at(-1)
    assert.equal(final.verified, true, output)
    assert.equal(events.find(event => event.type === 'final')?.reason?.kind, 'completed', output)
    assert.equal(calls, plan.length)
    if (real) console.log(JSON.stringify({
      seed, chunks: outcomes.reduce((sum, x) => sum + (x.chunk_count ?? 0), 0),
      pi05_calls: outcomes.reduce((sum, x) => sum + (x.pi05_calls ?? 0), 0),
      hold_steps: final.state.hold_steps, sim_time_sec: final.state.sim_time_sec, success: final.success,
    }))
  } finally {
    await Promise.all([bridge?.close(), model.close(), rm(home, { recursive: true, force: true })])
  }
})

for (const [profile, prefix, capturePath] of [
  ['uni-robot', '/waypoint/clean', 'capture'],
  ['openarm-tools', '/api/openarm/v1/tools', 'capture_scene'],
]) test(`${profile} exposes four tools and uses motion receipts to finish`, { timeout: 15_000 }, async () => {
  const armState = y => ({ tcp_m: [.28, y, .34], joint_rad: Array(7).fill(0),
    opening: 1, bilateral_contact: false, lifted: false })
  const state = { arms: { left: armState(.09), right: armState(-.09) }, revision: 1, table_z: .30,
    seed: 3, step: 0, hold_steps: 0, sim_time_sec: 0, policy: 'waypoint_flow', private_pose: privateMarker }
  const paths = []
  const bridge = await listen(async (request, response) => {
    const args = await read(request)
    const path = request.url
    paths.push(path)
    const rgb_targets = { red: { xy_m: [.28, -.09], pixel_uv: [80, 90],
      source: 'current_rgb', anchor_revision: 1 } }
    const cameras = ['top', 'wrist_left', 'wrist_right']
    const viewFrames = (names = cameras) => names.map(view => ({ view, revision: state.revision, png_base64: png }))
    const receipt = (values = {}) => ({ state, frames: viewFrames(), rgb_targets,
      chunk_count: 0, pi05_calls: 0, frames_per_chunk: 50, success: true, ...values })
    if (path === `${prefix}/${capturePath}`) return json(response, { state, rgb_targets, frames: viewFrames() })
    assert.equal(args.revision, state.revision)
    if (path.endsWith('/move')) {
      assert.deepEqual(args, { revision: 1, arm: 'right', x: .28, y: -.09, z: .34,
        orientation: 'down', yaw_deg: 90, gripper: 0 })
      state.revision += 2
      return json(response, receipt({ frames: viewFrames(['top', 'wrist_right']), chunk_count: 3,
        pose_reached: true, gripper_attempted: true }))
    }
    if (path.endsWith('/hold')) {
      state.revision++
      state.hold_steps = 50
      for (const arm of Object.values(state.arms)) { arm.lifted = true; arm.bilateral_contact = true }
      return json(response, receipt({ hold_verified: true, chunk_count: 1 }))
    }
    assert.equal(path, `${prefix}/finish`)
    return json(response, receipt({ verified: true }))
  })
  let calls = 0
  const model = await listen(async (request, response) => {
    if (!request.url.endsWith('/messages')) return response.writeHead(404).end()
    const body = await read(request)
    assert.ok(!JSON.stringify(body).includes(privateMarker))
    assert.deepEqual(body.tools.map(tool => tool.name).sort(), ['capture_scene', 'finish', 'hold', 'move'])
    if (calls++ === 0) return toolReply(response, calls, 'capture_scene', {})
    const previous = lastTool(body.messages)
    const revision = previous.data.state.revision
    if (calls === 2) {
      assert.equal(previous.images, 3)
      const [x, y] = previous.data.rgb_targets.red.xy_m
      return toolReply(response, calls, 'move', { revision, arm: 'right', x, y, z: .34,
        orientation: 'down', yaw_deg: 90, gripper: 0 })
    }
    if (calls === 3) {
      assert.equal(previous.images, 2)
      assert.equal(previous.data.gripper_attempted, true)
      assert.equal(previous.data.pose_reached, true)
      assert.equal(previous.data.state.arms.right.joint_rad, undefined)
      return toolReply(response, calls, 'hold', { revision })
    }
    assert.equal(previous.data.hold_verified, true)
    return toolReply(response, calls, 'finish', { revision })
  })
  const home = await mkdtemp(join(tmpdir(), 'uni-robot-agent-'))
  try {
    const child = spawn(process.execPath, [join(agentDir, 'run-biarm.mjs'), '--json', '抓起方块并保持'], {
      cwd: projectDir, env: { ...process.env, DEEPSEEK_API_KEY: 'local-fixture',
        DEEPSEEK_BASE_URL: model.url, BIARM_BACKEND: profile, BIARM_BRIDGE_URL: bridge.url, BIARM_DSH_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = '', errors = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { errors += chunk })
    const timer = setTimeout(() => child.kill('SIGTERM'), 9_000)
    try {
      const [code] = await once(child, 'close')
      assert.equal(code, 0, output + '\n' + errors)
    } finally {
      clearTimeout(timer)
    }
    const events = output.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(events.at(-1).reason.kind, 'completed', output)
    assert.equal(JSON.parse(events.filter(event => event.type === 'tool_result').at(-1).result).verified, true)
    assert.deepEqual(paths, [capturePath, 'move', 'hold', 'finish'].map(path => `${prefix}/${path}`))
  } finally {
    await Promise.all([bridge.close(), model.close(), rm(home, { recursive: true, force: true })])
  }
})
