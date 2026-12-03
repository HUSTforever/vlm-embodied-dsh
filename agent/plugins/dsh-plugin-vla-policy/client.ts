import { HarnessError } from '@deepseek-ai/dsh-error'
import { isRecord, VIEWS } from './contracts.ts'
import type { ActArgs, Frame, OpenArmState, RolloutResult, View } from './contracts.ts'

export interface CameraFrame {
  view: View
  step: number
  bytes: Buffer
}

function invalidResponse(): never {
  throw new HarnessError('The OpenArm bridge returned an invalid response.', 'BRIDGE_PROTOCOL')
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : invalidResponse()
}

function numericArray(value: unknown, length: number): number[] {
  if (!Array.isArray(value) || value.length !== length) return invalidResponse()
  return value.map(entry => finite(entry))
}

function readFrames(value: unknown): CameraFrame[] {
  if (!Array.isArray(value)) return invalidResponse()
  return value.map(entry => {
    if (!isRecord(entry) || typeof entry.view !== 'string' || !VIEWS.includes(entry.view as View)
        || typeof entry.png_base64 !== 'string' || entry.png_base64.length === 0
        || entry.png_base64.length > 4_000_000) return invalidResponse()
    const step = finite(entry.step)
    if (!Number.isSafeInteger(step) || step < 0) return invalidResponse()
    return { view: entry.view as View, step, bytes: Buffer.from(entry.png_base64, 'base64') }
  })
}

function readState(value: unknown): OpenArmState {
  if (!isRecord(value)) return invalidResponse()
  const revision = finite(value.revision)
  if (!Number.isSafeInteger(revision) || revision < 0) return invalidResponse()
  return {
    revision,
    simulation_time: finite(value.simulation_time),
    steps: finite(value.steps),
    joint_positions_rad: numericArray(value.joint_positions_rad, 7),
    gripper_opening: finite(value.gripper_opening),
    policy_state: numericArray(value.policy_state, 8),
    cube_lift_m: finite(value.cube_lift_m),
    gripper: finite(value.gripper),
    contacts: finite(value.contacts),
    lifted: value.lifted === true,
    success: value.success === true,
    limit_events: finite(value.limit_events),
  }
}

/** Client for the local OpenArm π0.5 bridge; loopback only. */
export class OpenArmClient {
  readonly baseUrl: URL

  constructor(baseUrl: string) {
    const url = new URL(baseUrl)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password
        || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('OPENARM_BRIDGE_URL must be an HTTP origin on 127.0.0.1.')
    }
    this.baseUrl = url
  }

  async observe(views: readonly View[], signal?: AbortSignal): Promise<{ state: OpenArmState; frames: CameraFrame[] }> {
    const value = await this.request('/obs', { method: 'GET' }, 8_000, signal)
    const state = readState(value)
    const frames = readFrames(isRecord(value) ? value.frames : undefined)
    return { state, frames: frames.filter(frame => views.includes(frame.view)) }
  }

  async state(signal?: AbortSignal): Promise<OpenArmState> {
    return readState(await this.request('/obs?frames=false', { method: 'GET' }, 8_000, signal))
  }

  async rollout(args: Required<ActArgs>, signal?: AbortSignal): Promise<{ result: RolloutResult; frames: CameraFrame[] }> {
    const value = await this.request('/policy/rollout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    }, Math.ceil(args.time_budget_sec * 1_000) + 15_000, signal)
    if (!isRecord(value) || typeof value.reason !== 'string' || value.reason.length === 0) return invalidResponse()
    const state = readState(value)
    const result: RolloutResult = {
      ...state,
      reason: value.reason,
      max_lift_m: finite(value.max_lift_m),
      contact_steps: finite(value.contact_steps),
      infer_calls: finite(value.infer_calls),
      infer_p50_ms: finite(value.infer_p50_ms),
      infer_p95_ms: finite(value.infer_p95_ms),
      elapsed_sec: finite(value.elapsed_sec),
      instruction: typeof value.instruction === 'string' ? value.instruction : '',
      policy_mode: typeof value.policy_mode === 'string' ? value.policy_mode : '',
      policy_error: typeof value.policy_error === 'string' ? value.policy_error : '',
      frames: [],
    }
    return { result, frames: readFrames(value.frames) }
  }

  private async request(path: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const deadline = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
    try {
      const response = await fetch(new URL(path, this.baseUrl), { ...init, signal: combined, redirect: 'error' })
      if (!response.ok) {
        void response.body?.cancel()
        throw new HarnessError(`OpenArm bridge request failed with HTTP ${response.status}.`, 'BRIDGE_HTTP')
      }
      return await response.json()
    } catch (error) {
      signal?.throwIfAborted()
      if (deadline.aborted) throw new HarnessError('The OpenArm bridge request timed out.', 'BRIDGE_TIMEOUT')
      if (error instanceof HarnessError) throw error
      if (error instanceof SyntaxError) return invalidResponse()
      throw new HarnessError('The local OpenArm bridge is unavailable.', 'BRIDGE_UNAVAILABLE', { cause: error })
    }
  }
}
