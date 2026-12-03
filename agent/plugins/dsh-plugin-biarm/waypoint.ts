import type { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { compactImages } from '../dsh-plugin-adaptive-planner/compaction.ts'

const arms = ['left', 'right'] as const
const views = ['top', 'wrist_left', 'wrist_right', 'previous_top'] as const
const policies = ['waypoint_flow', 'flow_with_pi05_prior'] as const
const errors = ['STALE_OBSERVATION', 'OBSERVATION_REQUIRED', 'COLLISION', 'OUTSIDE_WORKSPACE', 'INVALID_ORIENTATION',
  'UNREACHABLE_WAYPOINT', 'WAYPOINT_NOT_REACHED', 'GRASP_POSE_NOT_REACHED',
  'NO_GRASP_CONTACT', 'BOTH_CUBES_NOT_HELD', 'PI05_UNAVAILABLE'] as const
const revision = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
const vector = { type: 'array', items: { type: 'number' }, required: true } as const
const flag = { type: 'boolean', required: true } as const
const natural = { type: 'integer', required: true } as const
const arm = { type: 'string', enum: arms, required: true } as const
const armState = {
  type: 'object', required: true, additionalProperties: false, properties: {
    tcp_m: vector, joint_rad: vector, opening: number, bilateral_contact: flag, lifted: flag,
  },
} as const
const sources = ['current_rgb', 'last_clear_rgb'] as const
const stateSchema = {
  type: 'object', required: true, additionalProperties: false, properties: {
    revision, seed: natural, step: natural, hold_steps: natural, table_z: number, sim_time_sec: number,
    policy: { type: 'string', required: true, enum: policies },
    fault: { type: 'string', enum: ['COLLISION'] },
    arms: { type: 'object', required: true, additionalProperties: false, properties: { left: armState, right: armState } },
  },
} as const
const estimate = {
  type: 'object', additionalProperties: false, properties: {
    xy_m: vector, pixel_uv: vector, source: { type: 'string', enum: sources },
    anchor_revision: { type: 'integer' },
  },
} as const
const frame = {
  type: 'object', additionalProperties: false, properties: {
    view: { type: 'string', enum: views, required: true }, revision,
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: ['image/png'], required: true },
    bytes: natural, width: natural, height: natural,
  },
} as const
const motionSchema = {
  type: 'object', additionalProperties: false, properties: {
    state: stateSchema, success: flag, chunk_count: natural, frames_per_chunk: natural, pi05_calls: natural,
    error_code: { type: 'string', enum: errors }, position_error_m: { type: 'number' },
    verified: { type: 'boolean' },
  },
} as const
const observationFields = {
  rgb_targets: { type: 'object', required: true, additionalProperties: false,
    properties: { red: estimate, blue: estimate } },
  frames: { type: 'array', items: frame, required: true },
} as const
const xyzParams = { revision, arm, x: number, y: number, z: number,
  orientation: { type: 'string', enum: ['keep', 'down'], required: true },
  yaw_deg: { type: 'number', description: 'Down-facing yaw in degrees, from -180 to 180.' },
} as const

type Request = (path: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal) => Promise<unknown>

function invalid(): never {
  throw new HarnessError('Invalid OpenArm waypoint bridge response.', 'BRIDGE_PROTOCOL')
}

function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}

function finite(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return invalid()
  return value
}

function count(value: unknown): number {
  const n = finite(value)
  if (!Number.isSafeInteger(n) || n < 0) return invalid()
  return n
}

function bool(value: unknown): boolean {
  return typeof value === 'boolean' ? value : invalid()
}

function choice<T>(value: unknown, list: readonly T[]): T {
  const valid = list.find(option => option === value)
  return valid === undefined ? invalid() : valid
}

function tuple(value: unknown, length: number): number[] {
  if (!Array.isArray(value) || value.length !== length) return invalid()
  return value.map(finite)
}

function armValues(value: unknown) {
  const raw = obj(value)
  return { tcp_m: tuple(raw.tcp_m, 3), joint_rad: tuple(raw.joint_rad, 7), opening: finite(raw.opening),
    bilateral_contact: bool(raw.bilateral_contact), lifted: bool(raw.lifted) }
}

function stateValues(value: unknown) {
  const raw = obj(value)
  const arms = obj(raw.arms)
  return { revision: count(raw.revision), seed: count(raw.seed), step: count(raw.step),
    sim_time_sec: finite(raw.sim_time_sec), table_z: finite(raw.table_z), hold_steps: count(raw.hold_steps),
    policy: choice(raw.policy, policies), ...(raw.fault == null ? {} : { fault: choice(raw.fault, ['COLLISION'] as const) }),
    arms: { left: armValues(arms.left), right: armValues(arms.right) } }
}

function estimates(value: unknown) {
  const result: Partial<Record<'red' | 'blue', { xy_m: number[]; pixel_uv: number[];
    source?: typeof sources[number]; anchor_revision?: number }>> = {}
  const raw = obj(value)
  for (const key of ['red', 'blue'] as const) {
    if (raw[key] === undefined) continue
    const fields = obj(raw[key])
    result[key] = { xy_m: tuple(fields.xy_m, 2), pixel_uv: tuple(fields.pixel_uv, 2),
      ...(fields.source === undefined ? {} : { source: choice(fields.source, sources) }),
      ...(fields.anchor_revision === undefined ? {} : { anchor_revision: count(fields.anchor_revision) }) }
  }
  return result
}

async function observation(ctx: Context, raw: Record<string, unknown>, signal: AbortSignal,
  expected: readonly typeof views[number][], allowPrevious = false) {
  if (!Array.isArray(raw.frames) || raw.frames.length < expected.length
    || raw.frames.length > expected.length + Number(allowPrevious)) return invalid()
  const state = stateValues(raw.state)
  const seen = new Set<string>()
  const frames = []
  for (const item of raw.frames) {
    const { view, revision, png_base64 } = obj(item)
    const camera = choice(view, views)
    const id = count(revision)
    if (seen.has(camera) || (camera === 'previous_top' ? !allowPrevious || id >= state.revision : id !== state.revision)
      || typeof png_base64 !== 'string' || png_base64.length > 2_000_000) return invalid()
    seen.add(camera)
    const image = await ctx.attachments.saveImage({
      data: Buffer.from(png_base64, 'base64'), mediaType: 'image/png', name: `${camera}-${id}.png`,
    })
    signal.throwIfAborted()
    frames.push({ view: camera, revision: id, attachmentId: String(image.attachmentId),
      mediaType: 'image/png' as const, bytes: image.bytes, width: image.width, height: image.height })
  }
  if (expected.some(view => !seen.has(view))) return invalid()
  return { state, rgb_targets: estimates(raw.rgb_targets), frames }
}

type SavedFrames = Awaited<ReturnType<typeof observation>>['frames']

function withFrames(value: object, frames: SavedFrames): ContentBlock[] {
  return [
    { type: 'text', text: JSON.stringify({ ...value, frame_order: frames.map(({ view, revision }) => ({ view, revision })) }) },
    ...frames.map(({ view, revision, ...attachment }): ContentBlock =>
      ({ type: 'image', attachment: { ...attachment, attachmentId: AttachmentId(attachment.attachmentId) } })),
  ]
}

function post(request: Request, path: string, args: object, signal: AbortSignal): Promise<unknown> {
  return request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args) },
    40_000, signal)
}

function register(ctx: Context, tool: ReturnType<typeof defineTool>) {
  tool.parameters.additionalProperties = false
  ctx.tools.register(tool)
}

function projectImages(ctx: Context) {
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    compactImages(agent.session, true)
    return next()
  })
}

function motionResult(value: unknown) {
  const raw = obj(value)
  const result = { state: stateValues(raw.state), success: bool(raw.success), chunk_count: count(raw.chunk_count),
    frames_per_chunk: count(raw.frames_per_chunk), pi05_calls: count(raw.pi05_calls),
    ...(raw.error_code == null ? {} : { error_code: choice(raw.error_code, errors) }),
    ...(raw.position_error_m === undefined ? {} : { position_error_m: finite(raw.position_error_m) }) }
  if (result.frames_per_chunk !== 50 || result.pi05_calls > result.chunk_count
    || result.success === (result.error_code !== undefined)) return invalid()
  return result
}

export function registerWaypointTools(ctx: Context, request: Request) {
  const strict = (tool: ReturnType<typeof defineTool>) => register(ctx, tool)
  projectImages(ctx)
  strict(defineTool({
    name: 'biarm_observe',
    description: 'Get current top and wrist photos, previous top photo, RGB-based tabletop estimates, and measured robot state.',
    parameters: {},
    timeoutMs: 15_000,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        state: stateSchema, ...observationFields,
      } },
      render: (_args, { frames, ...value }) => withFrames(value, frames),
    },
    async execute(_args, { signal }) {
      const raw = obj(await request('/waypoint/obs', { method: 'GET' }, 10_000, signal))
      return observation(ctx, raw, signal, views.slice(0, 3), true)
    },
  }))
  strict(defineTool({
    name: 'biarm_move_to',
    description: 'Move one TCP to an absolute waypoint in the simulator frame (metres). '
      + 'Use orientation keep to retain wrist orientation, or down with yaw_deg to set a downward orientation.',
    parameters: xyzParams,
    output: { schema: motionSchema, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    timeoutMs: 45_000,
    isConcurrencySafe: () => false,
    execute: async (args, { signal }) => motionResult(await post(request, '/waypoint/move', args, signal)),
  }))
  strict(defineTool({
    name: 'biarm_gripper',
    description: 'Close or open one gripper. The result reports bilateral contact without object ground truth.',
    parameters: { revision, arm, opening: { type: 'integer', required: true, description: '0 closes, 1 opens.' } },
    output: { schema: motionSchema, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    timeoutMs: 45_000,
    isConcurrencySafe: () => false,
    execute: async (args, { signal }) => motionResult(await post(request, '/waypoint/gripper', args, signal)),
  }))
  strict(defineTool({
    name: 'biarm_verify_hold',
    description: 'Verify both designated cubes are simultaneously lifted and held by both fingers for a sustained interval.',
    parameters: { revision },
    output: { schema: motionSchema, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    timeoutMs: 45_000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const result = motionResult(await post(request, '/waypoint/verify', args, exec.signal))
      const { state, success } = result
      if (success && (state.hold_steps < 15 || !arms.every(arm =>
        state.arms[arm].lifted && state.arms[arm].bilateral_contact))) return invalid()
      if (success) exec.concludeTurn()
      return { ...result, verified: success }
    },
  }))
}

function compactState(state: ReturnType<typeof stateValues>) {
  const { joint_rad: _left, ...left } = state.arms.left
  const { joint_rad: _right, ...right } = state.arms.right
  return { revision: state.revision, table_z: state.table_z, hold_steps: state.hold_steps, arms: { left, right } }
}

export function registerCleanWaypointTools(ctx: Context, request: Request, api: 'legacy' | 'openarm' = 'legacy') {
  const strict = (tool: ReturnType<typeof defineTool>) => register(ctx, tool)
  const route = (name: 'capture_scene' | 'move' | 'hold' | 'finish') => api === 'openarm'
    ? `/api/openarm/v1/tools/${name}` : `/waypoint/clean/${name === 'capture_scene' ? 'capture' : name}`
  const cameras = views.slice(0, 3)
  const receiptSchema = { type: 'object', additionalProperties: false, properties: {
    ...motionSchema.properties, ...observationFields, pose_reached: { type: 'boolean' },
    gripper_attempted: { type: 'boolean' }, hold_verified: { type: 'boolean' },
  } } as const
  projectImages(ctx)
  strict(defineTool({
    name: 'capture_scene',
    description: 'Capture a fresh OpenArm snapshot: top and both wrists, TCP state and RGB tabletop target estimates.',
    parameters: {},
    timeoutMs: 15_000,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { state: stateSchema, ...observationFields } },
      render: (_args, { state, frames, rgb_targets }) => withFrames({ state: compactState(state), rgb_targets }, frames),
    },
    async execute(_args, { signal }) {
      const raw = obj(await request(route('capture_scene'), { method: 'GET' }, 10_000, signal))
      return observation(ctx, raw, signal, cameras)
    },
  }))
  strict(defineTool({
    name: 'move',
    description: 'Move one arm to an absolute world TCP position (metres). Optional gripper=0 closes only after '
      + 'arrival at the low grasp pose; 1 opens; omission retains grip. Read the new revision and visual receipt.',
    parameters: { ...xyzParams, gripper: { type: 'integer', description: 'Optional opening target: 0 close, 1 open.' } },
    timeoutMs: 45_000,
    isConcurrencySafe: () => false,
    output: {
      schema: receiptSchema,
      render: (_args, { state, frames, rgb_targets, success, error_code, pose_reached, gripper_attempted,
        position_error_m }) => withFrames({ success, error_code, pose_reached, gripper_attempted,
        position_error_m, state: compactState(state), rgb_targets }, frames),
    },
    async execute(args, { signal }) {
      if (args.gripper !== undefined && args.gripper !== 0 && args.gripper !== 1) {
        throw new HarnessError('gripper must be 0 (close) or 1 (open).', 'INVALID_GRIPPER')
      }
      const raw = obj(await post(request, route('move'), args, signal))
      return { ...motionResult(raw), ...await observation(ctx, raw, signal, ['top', `wrist_${args.arm}`]),
        pose_reached: bool(raw.pose_reached), gripper_attempted: bool(raw.gripper_attempted) }
    },
  }))
  strict(defineTool({
    name: 'hold',
    description: 'Hold current arm and gripper commands for 50 control frames, then check simultaneous lifted grips.',
    parameters: { revision },
    timeoutMs: 45_000,
    isConcurrencySafe: () => false,
    output: {
      schema: receiptSchema,
      render: (_args, { state, frames, hold_verified, error_code }) =>
        withFrames({ hold_verified, error_code, state: compactState(state) }, frames),
    },
    async execute(args, { signal }) {
      const raw = obj(await post(request, route('hold'), args, signal))
      const result = motionResult(raw)
      const holdVerified = bool(raw.hold_verified)
      if (holdVerified !== result.success) return invalid()
      return { ...result, ...await observation(ctx, raw, signal, cameras), hold_verified: holdVerified }
    },
  }))
  strict(defineTool({
    name: 'finish',
    description: 'Submit completion for a successful hold receipt at the latest revision. Does not move the robot.',
    parameters: { revision },
    timeoutMs: 15_000,
    isConcurrencySafe: () => false,
    output: { schema: motionSchema, render: (_args, { state, verified, error_code }) =>
      [{ type: 'text', text: JSON.stringify({ verified, error_code, state: compactState(state) }) }] },
    async execute(args, exec) {
      const raw = obj(await post(request, route('finish'), args, exec.signal))
      const result = motionResult(raw)
      const verified = bool(raw.verified)
      if (verified !== result.success || (verified && (result.state.revision !== args.revision
        || result.state.hold_steps < 15 || !arms.every(arm => result.state.arms[arm].lifted
          && result.state.arms[arm].bilateral_contact)))) return invalid()
      if (verified) exec.concludeTurn()
      return { ...result, verified }
    },
  }))
}
