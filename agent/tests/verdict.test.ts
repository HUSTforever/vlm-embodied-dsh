import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseVerdict, verificationViews } from '../plugins/dsh-plugin-adaptive-planner/verify.ts'

const place = { skill_name: 'pick_and_place', args: { obj_name: 'red_cube', target_zone: 'target_zone' }, timeout_sec: 10 } as const

test('vertical stacking routes to side evidence while placement keeps the wrist view', () => {
  assert.deepEqual(verificationViews({ skill_name: 'stack' }), ['side_view', 'third_person'])
  assert.deepEqual(verificationViews(place), ['third_person', 'wrist'])
})

test('compact visual verdict applies to the exact requested subgoal', () => {
  assert.deepEqual(parseVerdict('{"passed":true,"reason":"center inside ring"}', place), {
    passed: true, reason: 'center inside ring', scene: { red_cube: 'in_target_zone' },
  })
  assert.deepEqual(parseVerdict('{"passed":false,"reason":"center outside ring"}', place).scene, {})
})

test('verifier rejects extra fields, non-JSON and missing evidence', () => {
  assert.throws(() => parseVerdict('{"passed":true,"reason":"visible","scene":{"drawer":"closed"}}', place))
  assert.throws(() => parseVerdict('{"passed":true,"reason":""}', place))
  assert.throws(() => parseVerdict('not json', place))
})

test('a verified stack updates the top cube without reclassifying unrelated facts', () => {
  const stack = { skill_name: 'stack', args: { top_obj: 'blue_cube', base_obj: 'red_cube' }, timeout_sec: 10 } as const
  const verdict = parseVerdict(
    '{"passed":true,"reason":"stable stack"}',
    stack,
  )
  assert.equal(verdict.passed, true)
  assert.deepEqual(verdict.scene, { blue_cube: 'on_red_cube' })
})
