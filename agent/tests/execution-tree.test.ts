import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { ExecutionTree } from '../plugins/dsh-plugin-adaptive-planner/execution-tree.ts'

type ReasoningEffort = 'low' | 'high'

type Attempt = {
  skill_name: string
  args: Record<string, string>
  before_revision: number
  after_revision: number
  reasoning_effort: ReasoningEffort
}

type Verdict = {
  passed: boolean
  reason: string
  scene: Record<string, string>
}

type TreeNode = {
  id: string | number
  parent_id: string | number | null
  retry_of: string | number | null
  kind: 'initial' | 'checkpoint' | 'failure'
  completed_steps: number
  scene: Record<string, unknown>
  next_reasoning_effort: ReasoningEffort
}

function attempt(reasoning_effort: ReasoningEffort, before_revision: number): Attempt {
  return {
    skill_name: 'open_drawer',
    args: {},
    before_revision,
    after_revision: before_revision + 1,
    reasoning_effort,
  }
}

test('a verified preparation keeps the original recovery active after reopening the ledger', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-execution-recovery-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const filePath = join(directory, 'tree.jsonl')
  let tree = new ExecutionTree(filePath, 'test-session')
  const failed = tree.record(attempt('low', 1), { passed: false, reason: 'closed', scene: { drawer: 'closed' } })
  const preparation = tree.record({ ...attempt('high', 2), skill_name: 'reset_home' },
    { passed: true, reason: 'arm home', scene: { robot: 'home' } })
  assert.equal(preparation.next_reasoning_effort, 'low')
  tree = new ExecutionTree(filePath, 'test-session')
  assert.equal(tree.recovery?.failure_id, failed.id)
  const recovered = tree.record(attempt('high', 3), { passed: true, reason: 'open', scene: { drawer: 'open' } })
  assert.equal(recovered.parent_id, preparation.id)
  assert.equal(recovered.retry_of, failed.id)
  assert.equal(recovered.next_reasoning_effort, 'low')
  assert.equal(tree.recovery, undefined)
})

test('a split place can recover the same goal as a failed combined transfer', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-equivalent-goal-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const tree = new ExecutionTree(join(directory, 'tree.jsonl'), 'test-session')
  const args = { obj_name: 'blue_cube', target_zone: 'parking_zone' }
  const failed = tree.record({ ...attempt('low', 1), skill_name: 'pick_and_place', args },
    { passed: false, reason: 'slipped', scene: { blue_cube: 'dropped' } })
  tree.record({ ...attempt('high', 2), skill_name: 'pick', args: { obj_name: 'blue_cube' } },
    { passed: true, reason: 'held', scene: { blue_cube: 'held' } })
  const placed = tree.record({ ...attempt('high', 3), skill_name: 'place', args },
    { passed: true, reason: 'parked', scene: { blue_cube: 'in_parking_zone' } })
  assert.equal(placed.retry_of, failed.id)
  assert.equal(placed.next_reasoning_effort, 'low')
  assert.equal(tree.recovery, undefined)
})

async function record(tree: ExecutionTree, input: Attempt, verdict: Verdict): Promise<TreeNode> {
  return await tree.record(input, verdict) as TreeNode
}

async function readNodes(filePath: string): Promise<TreeNode[]> {
  const text = await readFile(filePath, 'utf8')
  return text
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as TreeNode)
}

const opened: Verdict = {
  passed: true,
  reason: 'drawer visible open',
  scene: { drawer: 'open' },
}

const slipped: Verdict = {
  passed: false,
  reason: 'handle slipped',
  scene: { handle: 'slipped' },
}

const openedOnRetry: Verdict = {
  passed: true,
  reason: 'drawer opened after retry',
  scene: { handle: 'grasped', drawer_position: 'open' },
}

test('records checkpoints and failures around the last successful checkpoint', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-execution-tree-'))
  t.after(async () => {
    await rm(directory, { recursive: true, force: true })
  })
  const filePath = join(directory, 'tree.jsonl')
  const tree = new ExecutionTree(filePath, 'test-session')

  const first = await record(tree, attempt('low', 1), opened)
  const failure = await record(tree, attempt('low', 2), slipped)
  const retry = await record(tree, attempt('high', 3), openedOnRetry)

  const nodes = await readNodes(filePath)
  assert.deepEqual(nodes.map(node => node.kind), ['initial', 'checkpoint', 'failure', 'checkpoint'])

  const initial = nodes[0]
  assert.equal(initial.kind, 'initial')
  assert.ok(initial.parent_id == null)
  assert.ok(initial.retry_of == null)
  assert.equal(initial.completed_steps, 0)
  assert.equal(initial.id, first.parent_id)

  assert.equal(first.id, nodes[1].id)
  assert.equal(first.kind, 'checkpoint')
  assert.equal(first.parent_id, initial.id)
  assert.ok(first.retry_of == null)
  assert.equal(first.completed_steps, 1)
  assert.equal(first.scene.drawer, 'open')
  assert.equal(first.next_reasoning_effort, 'low')

  assert.equal(failure.id, nodes[2].id)
  assert.equal(failure.kind, 'failure')
  assert.equal(failure.parent_id, first.id)
  assert.ok(failure.retry_of == null)
  assert.equal(failure.completed_steps, 1)
  assert.equal(failure.scene.handle, 'slipped')
  assert.equal(failure.next_reasoning_effort, 'high')

  assert.equal(retry.id, nodes[3].id)
  assert.equal(retry.kind, 'checkpoint')
  assert.equal(retry.parent_id, first.id)
  assert.equal(retry.retry_of, failure.id)
  assert.equal(retry.completed_steps, 2)
  assert.equal(retry.scene.drawer, 'open')
  assert.equal(retry.scene.handle, 'grasped')
  assert.equal(retry.scene.drawer_position, 'open')
  assert.equal(retry.next_reasoning_effort, 'low')

  assert.equal(new Set([initial.id, first.id, failure.id, retry.id]).size, 4)
})

test('reopening the same JSONL resumes the persisted tree', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-execution-tree-'))
  t.after(async () => {
    await rm(directory, { recursive: true, force: true })
  })
  const filePath = join(directory, 'tree.jsonl')

  const tree = new ExecutionTree(filePath, 'test-session')
  await record(tree, attempt('low', 1), opened)
  const failure = await record(tree, attempt('low', 2), slipped)
  const retry = await record(tree, attempt('high', 3), openedOnRetry)

  const persisted = await readNodes(filePath)
  assert.deepEqual(persisted.map(node => node.kind), ['initial', 'checkpoint', 'failure', 'checkpoint'])

  const resumed = new ExecutionTree(filePath, 'test-session')
  const next = await record(resumed, attempt('low', 4), {
    passed: true,
    reason: 'drawer stayed open',
    scene: { settled: 'yes' },
  })

  assert.equal(next.kind, 'checkpoint')
  assert.equal(next.parent_id, retry.id)
  assert.ok(next.retry_of == null)
  assert.equal(next.completed_steps, 3)
  assert.equal(next.scene.drawer, 'open')
  assert.equal(next.scene.handle, 'grasped')
  assert.equal(next.scene.settled, 'yes')
  assert.equal(next.next_reasoning_effort, 'low')
  assert.notEqual(next.id, failure.id)

  const continued = await readNodes(filePath)
  assert.equal(continued.length, persisted.length + 1)
  assert.equal(continued[0].id, persisted[0].id)
  assert.equal(continued[0].kind, 'initial')
  assert.deepEqual(continued.map(node => node.kind), ['initial', 'checkpoint', 'failure', 'checkpoint', 'checkpoint'])
  assert.equal(continued[4].id, next.id)
  assert.equal(continued[4].parent_id, retry.id)
})
