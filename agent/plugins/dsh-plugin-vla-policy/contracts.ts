import { HarnessError } from '@deepseek-ai/dsh-error'

export const VIEWS = ['top', 'wrist'] as const
export const SCENE_PROFILES = ['legacy-bin', 'flat-target'] as const
export const MAX_ROLLOUT_STEPS = 600
export const MAX_REPLAN_STEPS = 50
export const DEFAULT_INSTRUCTION = 'Pick and place the blue sponge.'
export const DEFAULT_TASK = DEFAULT_INSTRUCTION

export type View = typeof VIEWS[number]
export type SceneProfile = typeof SCENE_PROFILES[number]

export interface Frame {
  view: View
  step: number
  png_base64: string
}

export interface OpenArmState {
  revision: number
  simulation_time: number
  steps: number
  joint_positions_rad: number[]
  gripper_opening: number
  policy_state: number[]
  cube_lift_m: number
  gripper: number
  contacts: number
  lifted: boolean
  success: boolean
  limit_events: number
}

export interface RolloutResult extends OpenArmState {
  reason: string
  max_lift_m: number
  contact_steps: number
  infer_calls: number
  infer_p50_ms: number
  infer_p95_ms: number
  elapsed_sec: number
  instruction: string
  policy_mode: string
  policy_error: string
  frames: Frame[]
}

export interface ActArgs {
  instruction?: string
  max_steps?: number
  replan_steps?: number
  capture_every?: number
  time_budget_sec?: number
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function integerIn(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high
}

/** Clamp and validate a rollout request; the bridge enforces the same bounds. */
export function validateActArgs(value: unknown): Required<ActArgs> {
  if (!isRecord(value)) throw new HarnessError('Arguments must be an object.', 'INVALID_ACT_ARGS')
  const instruction = value.instruction ?? DEFAULT_INSTRUCTION
  if (typeof instruction !== 'string' || instruction.trim().length === 0) {
    throw new HarnessError('instruction must be a non-empty string.', 'INVALID_INSTRUCTION')
  }
  const maxSteps = value.max_steps ?? 180
  if (!integerIn(maxSteps, 1, MAX_ROLLOUT_STEPS)) {
    throw new HarnessError(`max_steps must be an integer from 1 to ${MAX_ROLLOUT_STEPS}.`, 'INVALID_MAX_STEPS')
  }
  const replanSteps = value.replan_steps ?? 5
  if (!integerIn(replanSteps, 1, MAX_REPLAN_STEPS)) {
    throw new HarnessError(`replan_steps must be an integer from 1 to ${MAX_REPLAN_STEPS}.`, 'INVALID_REPLAN_STEPS')
  }
  const captureEvery = value.capture_every ?? 60
  if (!integerIn(captureEvery, 1, MAX_ROLLOUT_STEPS)) {
    throw new HarnessError('capture_every must be a positive integer.', 'INVALID_CAPTURE_STEP')
  }
  const budget = value.time_budget_sec ?? 45
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0 || budget > 300) {
    throw new HarnessError('time_budget_sec must be greater than zero and at most 300.', 'INVALID_BUDGET')
  }
  return { instruction, max_steps: maxSteps, replan_steps: replanSteps,
    capture_every: captureEvery, time_budget_sec: budget }
}

export function validateViews(value: unknown): View[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new HarnessError('views must list at least one camera.', 'INVALID_VIEWS')
  }
  const unique = new Set<View>()
  for (const view of value) {
    if (typeof view !== 'string' || !VIEWS.includes(view as View)) {
      throw new HarnessError(`views must use ${VIEWS.join(', ')}.`, 'INVALID_VIEWS')
    }
    unique.add(view as View)
  }
  return [...unique]
}
