import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout } from 'node:timers/promises'
import { agentDir, projectDir } from '../runtime.mjs'

const adaptive = process.argv.includes('--adaptive')
const task = adaptive ? '依次打开抽屉、把红色方块放到目标区、把蓝色方块叠在红块上。'
  : '打开抽屉并把红色方块放到目标区'
const base = new URL(process.env.MUJOCO_BRIDGE_URL ?? 'http://127.0.0.1:8000')
const cameras = ['third_person', 'wrist', 'side_view']
const evalToken = randomBytes(24).toString('hex')
const headers = { 'X-Eval-Token': evalToken }

if (!process.env.DEEPSEEK_API_KEY) throw new Error('Export DEEPSEEK_API_KEY to run the live model smoke test.')
if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.username || base.password
    || base.pathname !== '/' || base.search || base.hash) {
  throw new Error('MUJOCO_BRIDGE_URL must be an HTTP origin on 127.0.0.1.')
}
const outputs = join(projectDir, 'outputs', 'agent_smoke')
await mkdir(outputs, { recursive: true })
const output = await mkdtemp(join(outputs, 'run-'))
console.log('Run evidence:', output)

async function request(path, options = {}) {
  const response = await fetch(new URL(path, base), { ...options, signal: AbortSignal.timeout(2_000) })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Bridge returned HTTP ${response.status} for ${path}.`)
  }
  return response.json()
}

async function waitForBridge(process) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (process.exitCode !== null || process.signalCode !== null) throw new Error('The temporary Bridge exited.')
    try {
      // Only the Bridge we started knows this token.
      await request('/eval_state', { headers })
      return
    } catch {
      await setTimeout(100)
    }
  }
  throw new Error('The temporary Bridge did not start. Check whether its port is in use.')
}

const childEnvironment = { ...process.env, MUJOCO_GL: 'egl', SIM_EVAL_TOKEN: evalToken }
delete childEnvironment.DEEPSEEK_API_KEY
const bridge = spawn(join(projectDir, '.venv/bin/python'),
  ['-m', 'uvicorn', 'sim_bridge.server:app', '--host', '127.0.0.1', '--port', base.port || '80'],
  { cwd: projectDir, env: childEnvironment, stdio: ['ignore', 'ignore', 'inherit'] })

function childExit(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
}

async function readVisualSteps(home) {
  const folder = join(home, 'sessions')
  const entries = await readdir(folder, { recursive: true })
  const snapshots = []
  const checkpoints = []
  let offloaded = 0
  for (const entry of entries.filter(name => name.endsWith('.jsonl'))) {
    const lines = (await readFile(join(folder, entry), 'utf8')).split('\n')
    const images = new Map()
    let effort
    let step
    for (const line of lines.filter(Boolean)) {
      const event = JSON.parse(line)
      if (event.type === 'step/start') {
        assert.equal(step, undefined)
        step = { number: event.data.step, revisions: [] }
      } else if (event.type === 'request/header') {
        effort = event.data.header.config.reasoningEffort
      } else if (event.type === 'image/offload') {
        for (const { seq, imageIndexes } of event.data.targets) {
          for (const index of imageIndexes) if (images.get(seq)?.delete(index)) offloaded++
        }
      } else if (event.type === 'assistant/message' && step) {
        step.effort = effort
        step.rawImages = [...images.values()].reduce((sum, indexes) => sum + indexes.size, 0)
        step.compacted = checkpoints.length > 0
      } else if (event.type === 'user/message' || event.type === 'tool/result') {
        const data = event.data?.message ?? event.data
        const indexes = data?.content?.filter(block => block.type === 'image').map((_image, index) => index) ?? []
        if (indexes.length) images.set(event.seq, new Set(indexes))
        if (data?.source?.kind === 'embodied-checkpoint') checkpoints.push(JSON.parse(data.content[0].text))
        if (data?.source?.kind !== 'embodied-observation') continue
        assert.ok(step, 'Observation occurred outside a model step.')
        const [state, ...frames] = data.content
        assert.ok(state.type === 'text' && state.text.startsWith('MuJoCo observation: '))
        assert.equal(frames.length, cameras.length * 2)
        for (const [index, camera] of cameras.entries()) {
          assert.deepEqual(frames[index * 2], { type: 'text', text: `Camera: ${camera}` })
          assert.equal(frames[index * 2 + 1].type, 'image')
        }
        step.revisions.push(JSON.parse(state.text.slice('MuJoCo observation: '.length)).revision)
      } else if (event.type === 'step/end') {
        assert.equal(step?.number, event.data.step)
        assert.ok(step.revisions.length > 0, `Missing three-view snapshot at step ${step.number}.`)
        snapshots.push({ step: step.number, revision: step.revisions.at(-1), cameras,
          effort: step.effort, rawImages: step.rawImages, compacted: step.compacted })
        step = undefined
      }
    }
    assert.equal(step, undefined)
  }
  return { snapshots, checkpoints, offloaded }
}

async function readExecutionTree(home) {
  const folder = join(home, 'execution-tree')
  const files = (await readdir(folder)).filter(name => name.endsWith('.jsonl'))
  assert.equal(files.length, 1, 'Expected one persisted execution tree.')
  return (await readFile(join(folder, files[0]), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
}

const bridgeExit = childExit(bridge)
void bridgeExit.catch(() => {})
try {
  await waitForBridge(bridge)
  await request('/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ layout: 'default', seed: adaptive ? 3 : 0, task: adaptive ? 'stack' : 'place',
      faults: adaptive ? { enabled: true, probability: 0.3, kind: 'grip_slip' } : { enabled: false } }),
  })
  const home = join(agentDir, '.dsh-embodied', 'smoke-' + basename(output))
  const agent = spawn(process.execPath, [join(agentDir, 'run.mjs'), '--json', task], {
    cwd: projectDir,
    env: { ...process.env, EMBODIED_DSH_HOME: home, MUJOCO_BRIDGE_URL: base.origin },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const agentExit = childExit(agent)
  void agentExit.catch(() => {})
  const timer = globalThis.setTimeout(() => agent.kill('SIGTERM'), adaptive ? 300_000 : 150_000)
  const events = []
  let drained = false
  try {
    for await (const line of createInterface({ input: agent.stdout })) {
      const event = JSON.parse(line)
      events.push(event)
      if (event.type === 'tool_call') {
        console.log('Tool', event.tool, JSON.stringify(event.input))
      }
    }
    drained = true
  } finally {
    globalThis.clearTimeout(timer)
    if (!drained && agent.exitCode === null && agent.signalCode === null) agent.kill('SIGTERM')
    await writeFile(join(output, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n')
  }
  const exit = await agentExit
  const final = events.find(event => event.type === 'final')
  assert.equal(exit.code, 0, JSON.stringify(final?.reason ?? exit))
  assert.equal(final?.reason?.kind, 'completed', JSON.stringify(final))

  const calls = events.filter(event => event.type === 'tool_call' && event.tool === 'execute_skill')
  const expected = [
    ['open_drawer', {}], ['pick_and_place', { obj_name: 'red_cube', target_zone: 'target_zone' }],
  ]
  if (adaptive) expected.push(['stack', { top_obj: 'blue_cube', base_obj: 'red_cube' }])
  for (const [skill, args] of expected) {
    const call = calls.find(event => event.input.skill_name === skill && events.some(result =>
      result.type === 'tool_result' && result.callId === event.callId && result.status === 'completed'
        && JSON.parse(result.result).success === true))
    assert.ok(call, `Missing model call for ${skill}.`)
    assert.deepEqual(call.input.args, args)
    const result = events.find(event => event.type === 'tool_result' && event.callId === call.callId)
    assert.equal(result?.status, 'completed')
    assert.equal(JSON.parse(result.result).success, true)
  }
  const state = await request('/eval_state', { headers })
  assert.equal(state.checks.drawer_open, true)
  assert.ok(state.placed_objects.includes('red_cube'))
  assert.equal(state.completed, true)
  const { snapshots: visualSteps, checkpoints, offloaded } = await readVisualSteps(home)
  assert.ok(visualSteps.length >= 3, 'Expected visual steps before, between and after both skills.')
  assert.equal(visualSteps.at(-1).revision, state.revision)
  const evidence = { task, answer: final.text, visualSteps, checks: state.checks, placedObjects: state.placed_objects }
  if (adaptive) {
    assert.ok(state.stacks.some(stack => stack.top_obj === 'blue_cube' && stack.base_obj === 'red_cube'))
    const tree = await readExecutionTree(home)
    const slip = tree.find(node => node.kind === 'failure' && node.attempt.bridge_error === 'GRIP_SLIP')
    assert.ok(slip, 'A physical slip must fail visual verification.')
    assert.notEqual(slip.reason.split(':')[0], 'VERIFICATION_UNAVAILABLE')
    assert.equal(slip.next_reasoning_effort, 'high')
    assert.equal(slip.attempt.verifier_effort, 'off')
    assert.equal(slip.attempt.after_images.length, 2)
    const branch = tree.find(node => node.retry_of === slip.id)
    assert.ok(branch && branch.parent_id === slip.parent_id)
    const equivalent = skill => skill === 'pick_and_place' ? 'place' : skill
    const retry = tree.find(node => node.kind === 'checkpoint' && node.retry_of === slip.id
      && equivalent(node.attempt.skill_name) === equivalent(slip.attempt.skill_name))
    assert.ok(retry && retry.attempt.reasoning_effort === 'high')
    assert.deepEqual(retry.attempt.args, slip.attempt.args)
    const high = visualSteps.findIndex(step => step.effort === 'high')
    assert.ok(high > 0 && visualSteps.slice(high + 1).some(step => step.effort === 'low'),
      'Expected persisted low → high → low requests.')
    assert.ok(checkpoints.length >= 3 && offloaded > 0)
    const latest = checkpoints.at(-1)
    assert.equal(latest.drawer, 'open')
    assert.equal(latest.red_cube, 'in_target_zone')
    assert.equal(latest.blue_cube, 'on_red_cube')
    assert.equal(latest.completed_steps, checkpoints.length)
    assert.ok(visualSteps.filter(step => step.compacted).every(step => step.rawImages === 3),
      'Each post-checkpoint request must keep only the current three-view snapshot.')
    await writeFile(join(output, 'execution-tree.jsonl'), tree.map(node => JSON.stringify(node)).join('\n') + '\n')
    Object.assign(evidence, { faultProbability: 0.3, seed: 3, offloaded, checkpoints, slip, retry, stacks: state.stacks })
  }
  await writeFile(join(output, 'verification.json'), JSON.stringify(evidence, null, 2) + '\n')
  console.log(`Passed: drawer open, red cube in target zone, ${visualSteps.length} three-view model steps.`)
} finally {
  bridge.kill('SIGTERM')
  await bridgeExit
}
