import { HarnessError } from '@deepseek-ai/dsh-error'

export const VIEWS = ['third_person', 'wrist', 'side_view'] as const
export const CUBES = ['red_cube', 'green_cube', 'blue_cube'] as const
export const SKILLS = ['open_drawer', 'close_drawer', 'pick', 'place', 'pick_and_place', 'stack', 'reset_home'] as const
export const ZONES = ['target_zone', 'parking_zone'] as const
export const MAX_TIMEOUT_SEC = 15
export const JOINTS = ['base_yaw', 'shoulder_pitch', 'elbow_pitch', 'wrist_pitch', 'wrist_yaw'] as const

/** Shared JSON-schema properties for a single action or a Baseline plan item. */
export const skillParameters = {
  skill_name: { type: 'string', enum: SKILLS, required: true },
  args: { type: 'object', additionalProperties: false, required: true, properties: {
    obj_name: { type: 'string', enum: CUBES },
    target_zone: { type: 'string', enum: ZONES, description: 'Use the identifier target_zone or parking_zone.' },
    top_obj: { type: 'string', enum: CUBES },
    base_obj: { type: 'string', enum: CUBES },
  } },
  timeout_sec: { type: 'number', required: true, description: 'Execution budget in seconds, greater than zero and at most 15.' },
} as const

export type View = typeof VIEWS[number]
export type SkillName = typeof SKILLS[number]

export interface SkillCall {
  skill_name: SkillName
  args: Record<string, string>
  timeout_sec: number
}

export interface SkillResult {
  success: boolean
  duration_sec: number
  error_code: string | null
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function matches<T extends string>(value: unknown, options: readonly T[]): value is T {
  return typeof value === 'string' && options.some(option => option === value)
}

const signatureFields: Record<SkillName, readonly string[]> = {
  open_drawer: [],
  close_drawer: [],
  reset_home: [],
  pick: ['obj_name'],
  place: ['obj_name', 'target_zone'],
  pick_and_place: ['obj_name', 'target_zone'],
  stack: ['top_obj', 'base_obj'],
}

/** Validate against the simulator's exact skill and scene vocabulary. */
export function validateSkillCall(value: unknown): SkillCall {
  if (!isRecord(value) || !matches(value.skill_name, SKILLS)) {
    throw new HarnessError(`INVALID_SKILL: Choose one of ${SKILLS.join(', ')}.`, 'INVALID_SKILL')
  }
  const { skill_name, args, timeout_sec } = value
  if (typeof timeout_sec !== 'number' || !Number.isFinite(timeout_sec)
      || timeout_sec <= 0 || timeout_sec > MAX_TIMEOUT_SEC) {
    throw new HarnessError('INVALID_TIMEOUT: timeout_sec must be greater than zero and at most 15.', 'INVALID_TIMEOUT')
  }
  const fields = signatureFields[skill_name]
  if (!isRecord(args) || Object.keys(args).length !== fields.length
      || fields.some(field => !Object.hasOwn(args, field))) {
    const expected = fields.length ? fields.join(', ') : 'no arguments'
    throw new HarnessError(`INVALID_SKILL_ARGS: ${skill_name} takes ${expected}.`, 'INVALID_SKILL_ARGS')
  }
  if (skill_name === 'pick') {
    if (!matches(args.obj_name, CUBES)) throw new HarnessError('INVALID_TARGET: Select a named cube.', 'INVALID_TARGET')
    return { skill_name, args: { obj_name: args.obj_name }, timeout_sec }
  }
  if (skill_name === 'pick_and_place' || skill_name === 'place') {
    if (!matches(args.obj_name, CUBES) || !matches(args.target_zone, ZONES)) {
      throw new HarnessError('INVALID_TARGET: Select a named cube and target_zone or parking_zone.', 'INVALID_TARGET')
    }
    return { skill_name, args: { obj_name: args.obj_name, target_zone: args.target_zone }, timeout_sec }
  }
  if (skill_name === 'stack') {
    if (!matches(args.top_obj, CUBES) || !matches(args.base_obj, CUBES) || args.top_obj === args.base_obj) {
      throw new HarnessError('INVALID_TARGET: Select two distinct named cubes.', 'INVALID_TARGET')
    }
    return { skill_name, args: { top_obj: args.top_obj, base_obj: args.base_obj }, timeout_sec }
  }
  return { skill_name, args: {}, timeout_sec }
}

/** Time budget and JSON property order do not change the physical action. */
export function skillSignature(call: SkillCall): string {
  return JSON.stringify([call.skill_name, ...signatureFields[call.skill_name].map(field => call.args[field])])
}

export function validateViews(value: readonly unknown[]): View[] {
  if (!value.length || value.length > VIEWS.length || new Set(value).size !== value.length
      || !value.every(view => matches(view, VIEWS))) {
    throw new HarnessError(`INVALID_VIEWS: Use one or more distinct cameras from ${VIEWS.join(', ')}.`, 'INVALID_VIEWS')
  }
  return value.filter(view => matches(view, VIEWS))
}
