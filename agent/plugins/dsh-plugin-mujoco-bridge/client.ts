import { HarnessError } from '@deepseek-ai/dsh-error'
import { isRecord, JOINTS } from './contracts.ts'
import type { SkillCall, SkillResult, View } from './contracts.ts'

export interface RobotState {
  revision: number
  simulation_time: number
  joint_positions: Record<typeof JOINTS[number], number>
  gripper: {
    left_slide_m: number
    right_slide_m: number
    opening_m: number
  }
}

export interface CameraFrame {
  view: View
  bytes: Buffer
}

function invalidResponse(): never {
  throw new HarnessError('The simulator returned an invalid response.', 'BRIDGE_PROTOCOL')
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : invalidResponse()
}

function readState(value: unknown): RobotState {
  if (!isRecord(value) || !isRecord(value.joint_positions) || !isRecord(value.gripper)) return invalidResponse()
  const { revision, simulation_time, joint_positions: joints, gripper } = value
  const revisionNumber = finite(revision)
  if (!Number.isSafeInteger(revisionNumber) || revisionNumber < 0) return invalidResponse()
  return {
    revision: revisionNumber,
    simulation_time: finite(simulation_time),
    joint_positions: {
      base_yaw: finite(joints.base_yaw),
      shoulder_pitch: finite(joints.shoulder_pitch),
      elbow_pitch: finite(joints.elbow_pitch),
      wrist_pitch: finite(joints.wrist_pitch),
      wrist_yaw: finite(joints.wrist_yaw),
    },
    gripper: {
      left_slide_m: finite(gripper.left_slide_m),
      right_slide_m: finite(gripper.right_slide_m),
      opening_m: finite(gripper.opening_m),
    },
  }
}

/** Only the observation and skill routes are available from this client. */
export class BridgeClient {
  readonly baseUrl: URL

  constructor(baseUrl: string) {
    const url = new URL(baseUrl)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password
        || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('MUJOCO_BRIDGE_URL must be an HTTP origin on 127.0.0.1.')
    }
    this.baseUrl = url
  }

  async observe(views: readonly View[], signal?: AbortSignal): Promise<{ state: RobotState; frames: CameraFrame[] }> {
    const value = await this.request('/obs', { method: 'GET' }, 4_000, signal)
    const state = readState(value)
    if (!isRecord(value) || !isRecord(value.images)) return invalidResponse()
    const images = value.images
    const frames = views.map(view => {
      const image = images[view]
      if (!isRecord(image) || image.mime_type !== 'image/png' || typeof image.data !== 'string'
          || image.data.length === 0 || image.data.length > 2_000_000) return invalidResponse()
      return { view, bytes: Buffer.from(image.data, 'base64') }
    })
    return { state, frames }
  }

  async robotState(signal?: AbortSignal): Promise<RobotState> {
    return readState(await this.request('/obs', { method: 'GET' }, 4_000, signal))
  }

  async execute(call: SkillCall, signal?: AbortSignal): Promise<SkillResult> {
    const value = await this.request('/exec_skill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skill: call.skill_name, args: call.args, timeout_sec: call.timeout_sec }),
    }, Math.ceil(call.timeout_sec * 1_000) + 500, signal)
    if (!isRecord(value) || typeof value.success !== 'boolean'
        || (value.success ? value.error_code !== null
          : typeof value.error_code !== 'string' || value.error_code.length === 0)) return invalidResponse()
    const duration = finite(value.duration_sec)
    if (duration < 0) return invalidResponse()
    return { success: value.success, duration_sec: duration, error_code: value.error_code as string | null }
  }

  private async request(path: '/obs' | '/exec_skill', init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const deadline = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
    try {
      const response = await fetch(new URL(path, this.baseUrl), { ...init, signal: combined, redirect: 'error' })
      if (!response.ok) {
        void response.body?.cancel()
        throw new HarnessError(`Simulator request failed with HTTP ${response.status}.`, 'BRIDGE_HTTP')
      }
      return await response.json()
    } catch (error) {
      signal?.throwIfAborted()
      if (deadline.aborted) throw new HarnessError('The simulator HTTP request timed out.', 'BRIDGE_TIMEOUT')
      if (error instanceof HarnessError) throw error
      if (error instanceof SyntaxError) return invalidResponse()
      throw new HarnessError('The local MuJoCo bridge is unavailable.', 'BRIDGE_UNAVAILABLE', { cause: error })
    }
  }
}
