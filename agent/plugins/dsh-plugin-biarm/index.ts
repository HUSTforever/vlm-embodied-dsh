import type { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { registerCleanWaypointTools, registerWaypointTools } from './waypoint.ts'

export const name = 'dsh-plugin-biarm'
export const inject = ['tools', 'attachments']

const number = { type: 'number', required: true } as const
const scalar = { type: 'number' } as const

interface Frame { step: number; label: string; png_base64: string }
interface State {
  revision: number
  simulation_time: number
  steps: number
  tcp_left: number[]
  tcp_right: number[]
}

const stateFields = {
  revision: { type: 'integer', required: true },
  simulation_time: number,
  steps: { type: 'integer', required: true },
  tcp_left: { type: 'array', items: scalar, required: true },
  tcp_right: { type: 'array', items: scalar, required: true },
} as const

const imageValue = {
  type: 'object', additionalProperties: false, properties: {
    label: { type: 'string', required: true },
    step: { type: 'integer', required: true },
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: ['image/png'], required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
  },
} as const

function origin(baseUrl: string): URL {
  const url = new URL(baseUrl)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('BIARM_BRIDGE_URL must be an HTTP origin on 127.0.0.1.')
  }
  return url
}

async function request(url: URL, path: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  const deadline = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
  try {
    const response = await fetch(new URL(path, url), { ...init, signal: combined, redirect: 'error' })
    if (!response.ok) {
      void response.body?.cancel()
      throw new HarnessError(`Dual-arm bridge request failed with HTTP ${response.status}.`, 'BRIDGE_HTTP')
    }
    return await response.json()
  } catch (error) {
    signal?.throwIfAborted()
    if (deadline.aborted) throw new HarnessError('The dual-arm bridge request timed out.', 'BRIDGE_TIMEOUT')
    if (error instanceof HarnessError) throw error
    if (error instanceof SyntaxError) throw new HarnessError('Invalid bridge response.', 'BRIDGE_PROTOCOL')
    throw new HarnessError('The local dual-arm bridge is unavailable.', 'BRIDGE_UNAVAILABLE', { cause: error })
  }
}

async function saveFrames(attachments: AttachmentStore, frames: Frame[], signal: AbortSignal) {
  return Promise.all(frames.map(async frame => {
    signal.throwIfAborted()
    const bytes = Buffer.from(frame.png_base64, 'base64')
    const image = await attachments.saveImage({ data: bytes, mediaType: 'image/png', name: `${frame.step}-${frame.label}.png` })
    return { label: frame.label, step: frame.step, attachmentId: String(image.attachmentId),
      mediaType: 'image/png' as const, bytes: image.bytes, width: image.width, height: image.height }
  }))
}

function render(summary: string, state: State, frames: Awaited<ReturnType<typeof saveFrames>>): ContentBlock[] {
  return [
    { type: 'text', text: `${summary} ${JSON.stringify(state)}` },
    ...frames.flatMap(({ label, step, ...attachment }): ContentBlock[] => [
      { type: 'text', text: `Frame: ${label} (step ${step})` },
      { type: 'image', attachment: { ...attachment, attachmentId: AttachmentId(attachment.attachmentId) } },
    ]),
  ]
}

function summaryOf(result: Record<string, unknown>): string {
  if (result.success === true) return 'Dual-arm relay succeeded: the cube is inside the tray.'
  return `Dual-arm relay failed (${String(result.reason)}).`
}

function publicState(raw: Record<string, unknown>): State {
  const { revision, simulation_time, steps, tcp_left, tcp_right } = raw as unknown as State
  return { revision, simulation_time, steps, tcp_left, tcp_right }
}

const reasons = ['success', 'sim_time_limit', 'physics_terminated', 'rollout_timeout', 'rollout_failed'] as const
const backendFields = {
  backend: { type: 'string', enum: ['pi05'], required: true },
  checkpoint_sha256: { type: 'string', required: true },
} as const
const maxSeed = 10_000_000

function responseRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HarnessError('Expected a dual-arm policy response object.', 'BRIDGE_PROTOCOL')
  }
  return value as Record<string, unknown>
}

function identity(value: Record<string, unknown>) {
  if (value.backend !== 'pi05' || typeof value.checkpoint_sha256 !== 'string'
    || !/^[a-f\d]{64}$/.test(value.checkpoint_sha256)) {
    throw new HarnessError('Expected a fine-tuned π0.5 policy identity.', 'BRIDGE_PROTOCOL')
  }
  return { backend: value.backend, checkpoint_sha256: value.checkpoint_sha256 } as const
}

function int(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
}

function registerPolicyTools(ctx: Context, url: URL): void {
  let dispatched = false
  ctx.tools.register(defineTool({
    name: 'biarm_policy_status',
    description: 'Check availability and the checkpoint digest of the fine-tuned π0.5 dual-arm simulator policy.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        ...backendFields,
        ready: { type: 'boolean', required: true },
        default_seed: { type: 'integer', required: true },
      } },
      render: (_args, status) => [{ type: 'text', text: JSON.stringify(status) }],
    },
    timeoutMs: 20_000,
    async execute(_args, { signal }) {
      const raw = responseRecord(await request(url, '/policy/status', { method: 'GET' }, 15_000, signal))
      if (typeof raw.ready !== 'boolean' || !int(raw.default_seed, maxSeed)) {
        throw new HarnessError('Invalid π0.5 policy status.', 'BRIDGE_PROTOCOL')
      }
      return { ...identity(raw), ready: raw.ready, default_seed: raw.default_seed }
    },
  }))
  const pick = defineTool({
    name: 'biarm_pick_both',
    description: 'Start one simulated rollout with a fine-tuned π0.5 policy. The left gripper lifts the blue cube '
      + 'and the right gripper lifts the red cube. Success requires both cubes to be held simultaneously. '
      + 'Returns the physical verdict and the last recorded three-camera image.',
    parameters: { seed: { type: 'integer', description: 'Optional layout seed from 0 to 10000000. Omit to use the bridge default.' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        ...backendFields,
        attempt_id: { type: 'string', required: true },
        seed: { type: 'integer', required: true },
        success: { type: 'boolean', required: true },
        reason: { type: 'string', enum: reasons, required: true },
        steps: { type: 'integer', required: true },
        duration_sim_s: number,
        policy_responses: { type: 'integer', required: true },
        left_blue_lifted: { type: 'boolean', required: true },
        right_red_lifted: { type: 'boolean', required: true },
        frames: { type: 'array', items: imageValue, required: true },
      } },
      render: (_args, { frames, ...result }) => [
        { type: 'text', text: JSON.stringify(result) },
        ...frames.map(({ label, step, ...attachment }): ContentBlock =>
          ({ type: 'image', attachment: { ...attachment, attachmentId: AttachmentId(attachment.attachmentId) } })),
      ],
    },
    timeoutMs: 510_000,
    isConcurrencySafe: () => false,
    async execute({ seed }, exec) {
      if (seed !== undefined && !int(seed, maxSeed)) {
        throw new HarnessError('seed must be an integer from 0 to 10000000.', 'INVALID_SEED')
      }
      if (dispatched) throw new HarnessError('This invocation already started a dual-arm rollout.', 'ATTEMPT_ALREADY_STARTED')
      dispatched = true
      const raw = responseRecord(await request(url, '/policy/dual-pick', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seed }),
      }, 500_000, exec.signal))
      const { attempt_id, reason, steps, duration_sim_s, policy_responses, success,
        left_blue_lifted, right_red_lifted, last_frame_png_base64 } = raw
      if (typeof attempt_id !== 'string' || !/^seed-\d+-[a-z\d_-]{1,32}$/.test(attempt_id)
        || !int(raw.seed, maxSeed) || (seed !== undefined && raw.seed !== seed)
        || !int(steps) || !int(policy_responses) || policy_responses > steps
        || typeof duration_sim_s !== 'number' || !Number.isFinite(duration_sim_s) || duration_sim_s < 0
        || typeof success !== 'boolean' || typeof left_blue_lifted !== 'boolean' || typeof right_red_lifted !== 'boolean'
        || !reasons.some(value => value === reason)
        || success !== (reason === 'success') || (success && (!left_blue_lifted || !right_red_lifted || policy_responses === 0))) {
        throw new HarnessError('Invalid dual-arm policy rollout result.', 'BRIDGE_PROTOCOL')
      }
      const result = { ...identity(raw), attempt_id, seed: raw.seed,
        success, reason: reason as typeof reasons[number], steps, duration_sim_s,
        policy_responses, left_blue_lifted, right_red_lifted }
      const frames = typeof last_frame_png_base64 === 'string' && last_frame_png_base64.length <= 2_000_000
        ? [{ step: steps, label: 'chest / left wrist / right wrist', png_base64: last_frame_png_base64 }] : []
      const saved = await saveFrames(ctx.attachments, frames, exec.signal)
      exec.concludeTurn()
      return { ...result, frames: saved }
    },
  })
  pick.parameters.additionalProperties = false
  ctx.tools.register(pick)
}

export function apply(ctx: Context, config: { baseUrl?: string; backend?: string } = {}): void {
  const backend = config.backend ?? 'scripted'
  const ports = { scripted: 8020, pi05: 8021, waypoint: 8022, 'uni-robot': 8022, 'openarm-tools': 8022 }
  if (backend !== 'scripted' && backend !== 'pi05' && backend !== 'waypoint' && backend !== 'uni-robot'
    && backend !== 'openarm-tools') {
    throw new Error('Unknown BIARM_BACKEND. Use scripted, pi05, waypoint, uni-robot or openarm-tools.')
  }
  const url = origin(config.baseUrl ?? `http://127.0.0.1:${ports[backend]}`)
  if (backend === 'waypoint') {
    registerWaypointTools(ctx, (path, init, timeout, signal) => request(url, path, init, timeout, signal))
    return
  }
  if (backend === 'uni-robot' || backend === 'openarm-tools') {
    registerCleanWaypointTools(ctx, (path, init, timeout, signal) => request(url, path, init, timeout, signal),
      backend === 'openarm-tools' ? 'openarm' : 'legacy')
    return
  }
  if (backend === 'pi05') {
    registerPolicyTools(ctx, url)
    return
  }

  ctx.tools.register(defineTool({
    name: 'biarm_run',
    description: 'Run the scripted dual-arm relay once: the left arm picks the blue cube and hands it over, '
      + 'the right arm places it into the right-hand tray. Both arms move; no learned policy is involved. '
      + 'Returns the physical verdict and sampled camera frames.',
    parameters: { seed: { type: 'integer', description: 'Layout seed, 0..10000000. Default 1000.' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        ...stateFields,
        success: { type: 'boolean', required: true },
        reason: { type: 'string', required: true },
        max_lift_m: number,
        inter_arm_contacts: { type: 'integer', required: true },
        robot_table_contacts: { type: 'integer', required: true },
        wall_seconds: number,
        frames: { type: 'array', items: imageValue, required: true },
      } },
      render: (_args, { frames, ...result }) =>
        render(summaryOf(result as Record<string, unknown>), result as unknown as State, frames),
    },
    timeoutMs: 120_000,
    isConcurrencySafe: () => false,
    async execute({ seed }, { signal }) {
      const value = await request(url, '/task/run', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seed: seed ?? 1000, capture: true }),
      }, 90_000, signal) as Record<string, unknown>
      const frames = Array.isArray(value.frames) ? value.frames as Frame[] : []
      const { success, reason, max_lift_m, inter_arm_contacts, robot_table_contacts, wall_seconds } = value
      return { ...publicState(value), success, reason, max_lift_m, inter_arm_contacts,
        robot_table_contacts, wall_seconds, frames: await saveFrames(ctx.attachments, frames, signal) } as never
    },
  }))

  ctx.tools.register(defineTool({
    name: 'biarm_observe',
    description: 'Look at the dual-arm scene: fixed left camera and chest camera plus both end-effector positions.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        ...stateFields,
        frames: { type: 'array', items: imageValue, required: true },
      } },
      render: (_args, { frames, ...state }) => render('Dual-arm observation:', state as unknown as State, frames),
    },
    timeoutMs: 20_000,
    async execute(_args, { signal }) {
      const value = await request(url, '/obs', { method: 'GET' }, 15_000, signal) as Record<string, unknown>
      const raw = Array.isArray(value.frames) ? value.frames as { view: string; png_base64: string }[] : []
      const frames = await saveFrames(ctx.attachments,
        raw.map((frame, index) => ({ step: index, label: frame.view, png_base64: frame.png_base64 })), signal)
      return { ...publicState(value), frames }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'biarm_state',
    description: 'Read both end-effector positions and simulation status without returning camera images.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: stateFields },
      render: (_args, state) => [{ type: 'text', text: JSON.stringify(state) }],
    },
    timeoutMs: 20_000,
    async execute(_args, { signal }) {
      const value = responseRecord(await request(url, '/obs', { method: 'GET' }, 15_000, signal))
      return publicState(value)
    },
  }))
}
