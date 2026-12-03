import assert from 'node:assert/strict'
import { test } from 'node:test'

import { TaskProgress } from '../plugins/dsh-plugin-adaptive-planner/task-progress.ts'

const T1 = ['drawer:open', 'red_cube:held', 'red_cube:target_zone', 'drawer:closed']
const T2 = ['red_cube:target_zone', 'green_cube:on_red_cube', 'blue_cube:on_green_cube']

test('T1 consumes drawer, hold, placement, and close objectives in order', () => {
  const progress = new TaskProgress(T1)

  assert.equal(progress.declared, true)
  assert.equal(progress.next, 'drawer:open')
  assert.equal(progress.completed, 0)
  assert.equal(progress.done, false)

  progress.recordVerified({ skill_name: 'open_drawer', args: {} })
  assert.equal(progress.completed, 1)
  assert.equal(progress.next, 'red_cube:held')
  assert.equal(progress.done, false)

  // The red pick was physically successful, but the visual verifier rejected it.
  progress.notePhysicalSuccess({ skill_name: 'pick', args: { obj_name: 'red_cube' } })
  assert.equal(progress.next, 'red_cube:held')
  progress.recordVerified({ skill_name: 'place', args: { obj_name: 'red_cube', target_zone: 'target_zone' } })
  assert.equal(progress.completed, 3)
  assert.equal(progress.next, 'drawer:closed')
  assert.equal(progress.done, false)

  progress.recordVerified({ skill_name: 'close_drawer', args: {} })
  assert.equal(progress.completed, 4)
  assert.equal(progress.next, undefined)
  assert.equal(progress.done, true)
})

test('standalone place needs a recorded physical pickup to reconcile a rejected held checkpoint', () => {
  const progress = new TaskProgress(T1)
  progress.recordVerified({ skill_name: 'open_drawer', args: {} })
  progress.recordVerified({ skill_name: 'place', args: { obj_name: 'red_cube', target_zone: 'target_zone' } })
  assert.equal(progress.next, 'red_cube:held')
})

test('moving a verified stack layer invalidates the dependent terminal sequence', () => {
  const progress = new TaskProgress(T2)
  progress.recordVerified({ skill_name: 'pick_and_place', args: { obj_name: 'red_cube', target_zone: 'target_zone' } })
  progress.recordVerified({ skill_name: 'stack', args: { top_obj: 'green_cube', base_obj: 'red_cube' } })
  progress.recordVerified({ skill_name: 'pick_and_place', args: { obj_name: 'green_cube', target_zone: 'parking_zone' } })
  progress.recordVerified({ skill_name: 'stack', args: { top_obj: 'blue_cube', base_obj: 'green_cube' } })
  assert.equal(progress.done, false)
  assert.equal(progress.next, 'green_cube:on_red_cube')
})

test('T1 does not let a combined pick_and_place replace the independent hold', () => {
  const progress = new TaskProgress(T1)

  progress.recordVerified({ skill_name: 'open_drawer', args: {} })
  progress.recordVerified({
    skill_name: 'pick_and_place',
    args: { obj_name: 'red_cube', target_zone: 'target_zone' },
  })

  assert.equal(progress.completed, 1)
  assert.equal(progress.next, 'red_cube:held')
  assert.equal(progress.done, false)

  progress.recordVerified({ skill_name: 'pick', args: { obj_name: 'red_cube' } })
  assert.equal(progress.completed, 2)
  assert.equal(progress.next, 'red_cube:target_zone')

  progress.recordVerified({ skill_name: 'place', args: { obj_name: 'red_cube', target_zone: 'target_zone' } })
  assert.equal(progress.completed, 3)
  assert.equal(progress.next, 'drawer:closed')

  progress.recordVerified({ skill_name: 'close_drawer', args: {} })
  assert.equal(progress.done, true)
})

test('T2 advances through placement, green on red, then blue on green', () => {
  const progress = new TaskProgress(T2)

  assert.equal(progress.declared, true)
  assert.equal(progress.next, 'red_cube:target_zone')
  assert.equal(progress.completed, 0)

  progress.recordVerified({
    skill_name: 'pick_and_place',
    args: { obj_name: 'red_cube', target_zone: 'target_zone' },
  })
  assert.equal(progress.completed, 1)
  assert.equal(progress.next, 'green_cube:on_red_cube')

  progress.recordVerified({ skill_name: 'stack', args: { top_obj: 'green_cube', base_obj: 'red_cube' } })
  assert.equal(progress.completed, 2)
  assert.equal(progress.next, 'blue_cube:on_green_cube')
  assert.equal(progress.done, false)

  progress.recordVerified({ skill_name: 'stack', args: { top_obj: 'blue_cube', base_obj: 'green_cube' } })
  assert.equal(progress.completed, 3)
  assert.equal(progress.next, undefined)
  assert.equal(progress.done, true)
})

test('T2 ignores out-of-order objectives, including later stacks', () => {
  const progress = new TaskProgress(T2)

  progress.recordVerified({ skill_name: 'stack', args: { top_obj: 'blue_cube', base_obj: 'green_cube' } })
  assert.equal(progress.completed, 0)
  assert.equal(progress.next, 'red_cube:target_zone')

  progress.recordVerified({ skill_name: 'stack', args: { top_obj: 'green_cube', base_obj: 'red_cube' } })
  assert.equal(progress.completed, 0)
  assert.equal(progress.next, 'red_cube:target_zone')
  assert.equal(progress.done, false)

  progress.recordVerified({
    skill_name: 'pick_and_place',
    args: { obj_name: 'red_cube', target_zone: 'target_zone' },
  })
  assert.equal(progress.completed, 1)

  progress.recordVerified({ skill_name: 'stack', args: { top_obj: 'green_cube', base_obj: 'red_cube' } })
  assert.equal(progress.completed, 2)

  progress.recordVerified({ skill_name: 'stack', args: { top_obj: 'blue_cube', base_obj: 'green_cube' } })
  assert.equal(progress.completed, 3)
  assert.equal(progress.done, true)
})

test('an undeclared objective list never reports done', () => {
  const progress = new TaskProgress([])

  assert.equal(progress.declared, false)
  assert.equal(progress.next, undefined)
  assert.equal(progress.completed, 0)
  assert.equal(progress.done, false)

  progress.recordVerified({ skill_name: 'open_drawer', args: {} })
  progress.recordVerified({ skill_name: 'pick', args: { obj_name: 'red_cube' } })
  progress.recordVerified({ skill_name: 'place', args: { obj_name: 'red_cube', target_zone: 'target_zone' } })
  progress.recordVerified({ skill_name: 'close_drawer', args: {} })
  progress.recordVerified({ skill_name: 'reset_home', args: {} })

  assert.equal(progress.declared, false)
  assert.equal(progress.completed, 0)
  assert.equal(progress.done, false)
})

test('the constructor rejects non-whitelisted names and target coordinates', () => {
  const invalid = [
    ['purple_cube:target_zone'],
    ['red_cube:on_purple_cube'],
    ['drawer:ajar'],
    ['robot:kitchen'],
    ['red_cube:0.25,0.30'],
    ['red_cube:target_zone:0.25,0.30'],
  ]

  for (const objectives of invalid) {
    assert.throws(() => new TaskProgress(objectives), /allowed semantic objectives/, objectives.join(', '))
  }

  // Named zones and stacks from the declared vocabulary remain valid.
  assert.doesNotThrow(() => new TaskProgress(['red_cube:parking_zone']))
  assert.doesNotThrow(() => new TaskProgress(['green_cube:on_red_cube']))
})
