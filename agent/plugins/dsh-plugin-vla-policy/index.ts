import type { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { OpenArmClient } from './client.ts'
import type { CameraFrame } from './client.ts'
import { DEFAULT_INSTRUCTION, MAX_REPLAN_STEPS, MAX_ROLLOUT_STEPS, validateActArgs, validateViews, VIEWS } from './contracts.ts'
import type { OpenArmState, RolloutResult, View } from './contracts.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    openArmBridge: OpenArmClient
  }
}

export const name = 'dsh-plugin-vla-policy'
export const inject = ['tools', 'attachments']

const number = { type: 'number', required: true } as const
const scalar = { type: 'number' } as const
const stateFields = {
  revision: { type: 'integer', required: true },
  simulation_time: number,
  steps: { type: 'integer', required: true },
  joint_positions_rad: { type: 'array', items: scalar, required: true },
  gripper_opening: number,
  policy_state: { type: 'array', items: scalar, required: true },
  cube_lift_m: number,
  gripper: number,
  contacts: { type: 'integer', required: true },
  lifted: { type: 'boolean', required: true },
  success: { type: 'boolean', required: true },
  limit_events: { type: 'integer', required: true },
} as const

const mediaTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
const imageValue = {
  type: 'object', additionalProperties: false, properties: {
    view: { type: 'string', enum: VIEWS, required: true },
    step: { type: 'integer', required: true },
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: mediaTypes, required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
  },
} as const

async function saveFrames(attachments: AttachmentStore, frames: CameraFrame[], signal: AbortSignal) {
  return Promise.all(frames.map(async frame => {
    signal.throwIfAborted()
    const image = await attachments.saveImage({ data: frame.bytes, mediaType: 'image/png', name: `${frame.view}-${frame.step}.png` })
    return { view: frame.view, step: frame.step, attachmentId: String(image.attachmentId),
      mediaType: image.mediaType, bytes: image.bytes, width: image.width, height: image.height }
  }))
}

type SavedFrame = Awaited<ReturnType<typeof saveFrames>>[number]

/** Keep the newest frame per camera: older rollout frames rarely change a decision. */
function newestPerView<T extends { view: View }>(frames: T[]): T[] {
  const latest = new Map<View, T>()
  for (const frame of frames) latest.set(frame.view, frame)
  return VIEWS.flatMap(view => latest.get(view) ?? [])
}

function renderObservation(summary: string, state: OpenArmState, frames: SavedFrame[]): ContentBlock[] {
  return [
    { type: 'text', text: `${summary} ${JSON.stringify(state)}` },
    ...frames.flatMap(({ view, step, ...attachment }): ContentBlock[] => [
      { type: 'text', text: `Camera: ${view} (step ${step})` },
      { type: 'image', attachment: { ...attachment, attachmentId: AttachmentId(attachment.attachmentId) } },
    ]),
  ]
}

function describe(result: RolloutResult): string {
  if (result.success) return `Policy rollout succeeded in ${result.steps} steps.`
  if (result.policy_error) return `Policy rollout failed: ${result.policy_error}.`
  const lifted = result.max_lift_m > 0.04
  return `Policy rollout ended without success (${result.reason}); max lift ${(result.max_lift_m * 1000).toFixed(1)} mm, `
    + `${result.contact_steps} contact steps${lifted ? ', object lifted but not placed' : ''}.`
}

export function apply(ctx: Context, config: { baseUrl?: string; registerTools?: boolean } = {}): void {
  const client = new OpenArmClient(config.baseUrl ?? 'http://127.0.0.1:8010')
  ctx.provide('openArmBridge', client)
  if (config.registerTools === false) return

  ctx.tools.register(defineTool({
    name: 'openarm_act',
    description: 'Run the π0.5 vision-language-action policy on the OpenArm scene for a bounded rollout. '
      + 'The policy emits 50-step action chunks; execute replan_steps of each chunk before re-observing. '
      + 'Returns the terminal state and the newest camera frame per view. Start with budget ~45 s.',
    parameters: {
      instruction: { type: 'string', description: `Language command for the policy; defaults to "${DEFAULT_INSTRUCTION}".` },
      max_steps: { type: 'integer', description: `Control steps to attempt, 1..${MAX_ROLLOUT_STEPS}. Default 180.` },
      replan_steps: { type: 'integer', description: `Chunk rows to execute before replanning, 1..${MAX_REPLAN_STEPS}. Default 5.` },
      capture_every: { type: 'integer', description: 'Capture a frame every N steps; default 60.' },
      time_budget_sec: { type: 'number', description: 'Wall-clock budget, at most 300 s; default 45.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        ...stateFields,
        reason: { type: 'string', required: true },
        max_lift_m: number,
        contact_steps: { type: 'integer', required: true },
        infer_calls: { type: 'integer', required: true },
        infer_p50_ms: number,
        infer_p95_ms: number,
        elapsed_sec: number,
        instruction: { type: 'string', required: true },
        policy_mode: { type: 'string', required: true },
        policy_error: { type: 'string', required: true },
        frames: { type: 'array', items: imageValue, required: true },
      } },
      render: (args, { frames, ...result }) => renderObservation(describe(result as RolloutResult), result as OpenArmState, frames),
    },
    timeoutMs: 330_000,
    isConcurrencySafe: () => false,
    async execute(args, { signal }) {
      const { result, frames } = await client.rollout(validateActArgs(args), signal)
      return { ...result, frames: await saveFrames(ctx.attachments, newestPerView(frames), signal) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'openarm_observe',
    description: 'Read the OpenArm scene: top and wrist camera views plus joint, gripper and task state.',
    parameters: {
      views: { type: 'array', items: { type: 'string', enum: VIEWS }, description: 'Cameras to return: top, wrist. Default both.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        ...stateFields,
        frames: { type: 'array', items: imageValue, required: true },
      } },
      render: (_args, { frames, ...state }) => renderObservation('OpenArm observation:', state as OpenArmState, frames),
    },
    timeoutMs: 20_000,
    async execute({ views }, { signal }) {
      const requested = views === undefined ? [...VIEWS] : validateViews(views)
      const { state, frames } = await client.observe(requested, signal)
      return { ...state, frames: await saveFrames(ctx.attachments, frames, signal) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'openarm_state',
    description: 'Read OpenArm joint positions, gripper opening and task state without camera images.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: stateFields },
      render: (_args, state) => [{ type: 'text', text: JSON.stringify(state) }],
    },
    timeoutMs: 20_000,
    execute(_args, { signal }) {
      return client.state(signal)
    },
  }))
}
