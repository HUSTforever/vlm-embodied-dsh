import type { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { BridgeClient } from './client.ts'
import type { CameraFrame, RobotState } from './client.ts'
import { skillParameters, validateSkillCall, validateViews, VIEWS } from './contracts.ts'
import type { View } from './contracts.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mujocoBridge: BridgeClient
    adaptivePlanner: {
      bindConclusion(exec: ToolRunContext): void
      isComplete(agent: NonNullable<ToolRunContext['agent']>): boolean
    }
  }
}

export const name = 'dsh-plugin-mujoco-bridge'
export const inject = ['tools', 'attachments']

const number = { type: 'number', required: true } as const
const stateFields = {
  revision: { type: 'integer', required: true },
  simulation_time: number,
  joint_positions: { type: 'object', additionalProperties: false, required: true, properties: {
    base_yaw: number,
    shoulder_pitch: number,
    elbow_pitch: number,
    wrist_pitch: number,
    wrist_yaw: number,
  } },
  gripper: { type: 'object', additionalProperties: false, required: true, properties: {
    left_slide_m: number,
    right_slide_m: number,
    opening_m: number,
  } },
} as const

const mediaTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
const imageValue = {
  type: 'object', additionalProperties: false, properties: {
    view: { type: 'string', enum: VIEWS, required: true },
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: mediaTypes, required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
  },
} as const

async function saveFrames(attachments: AttachmentStore, frames: CameraFrame[], signal: AbortSignal) {
  return Promise.all(frames.map(async ({ view, bytes }) => {
    signal.throwIfAborted()
    const image = await attachments.saveImage({ data: bytes, mediaType: 'image/png', name: `${view}.png` })
    return { view, attachmentId: String(image.attachmentId), mediaType: image.mediaType,
      bytes: image.bytes, width: image.width, height: image.height }
  }))
}

function renderObservation(state: RobotState, frames: Awaited<ReturnType<typeof saveFrames>>): ContentBlock[] {
  return [
    { type: 'text', text: `MuJoCo observation: ${JSON.stringify(state)}` },
    ...frames.flatMap(({ view, ...attachment }): ContentBlock[] => [
      { type: 'text', text: `Camera: ${view}` },
      { type: 'image', attachment: { ...attachment, attachmentId: AttachmentId(attachment.attachmentId) } },
    ]),
  ]
}

/** Admit simulator images to durable DSH storage for model input. */
export async function sceneContent(
  client: BridgeClient, attachments: AttachmentStore, signal: AbortSignal,
  views: readonly View[] = VIEWS,
) {
  const { state, frames } = await client.observe(views, signal)
  const images = await saveFrames(attachments, frames, signal)
  return { revision: state.revision, content: renderObservation(state, images) }
}

/** Mount the loopback bridge and its three model tools. */
export function apply(ctx: Context, config: { baseUrl?: string; registerTools?: boolean } = {}): void {
  const client = new BridgeClient(config.baseUrl ?? 'http://127.0.0.1:8000')
  ctx.provide('mujocoBridge', client)
  if (config.registerTools === false) return

  ctx.tools.register(defineTool({
    name: 'observe_scene',
    description: 'Read selected live MuJoCo camera views with joint positions and gripper state.',
    parameters: { views: {
      type: 'array', items: { type: 'string', enum: VIEWS }, required: true,
      description: 'One or more distinct cameras: third_person, wrist, side_view.',
    } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        ...stateFields,
        frames: { type: 'array', items: imageValue, required: true },
      } },
      render: (_args, { frames, ...state }) => renderObservation(state, frames),
    },
    async execute({ views }, { signal }) {
      const { state, frames } = await client.observe(validateViews(views), signal)
      return { ...state, frames: await saveFrames(ctx.attachments, frames, signal) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'execute_skill',
    description: 'Execute one verified simulator action. Use {} for open_drawer, close_drawer or reset_home; '
      + 'use {obj_name} for pick, {obj_name,target_zone} for place and pick_and_place, and {top_obj,base_obj} for stack. '
      + 'Stack and pick_and_place start with an empty gripper and acquire the named cube themselves. '
      + 'Standalone place requires the named cube already held. '
      + 'target_zone is yellow and parking_zone is cyan.',
    parameters: skillParameters,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        success: { type: 'boolean', required: true },
        duration_sec: number,
        error_code: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
        task_complete: { type: 'boolean' },
        checkpoint_id: { type: 'string' },
        verified_checkpoints: { type: 'array', items: { type: 'string' } },
      } },
      render: (_args, outcome) => [{ type: 'text', text: JSON.stringify(outcome) }],
    },
    execute(args, exec) {
      ctx.get('adaptivePlanner')?.bindConclusion(exec)
      return client.execute(validateSkillCall(args), exec.signal)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'get_robot_state',
    description: 'Get current robot joint positions and gripper opening without returning camera images.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: stateFields },
      render: (_args, state) => [{ type: 'text', text: JSON.stringify(state) }],
    },
    execute(_args, { signal }) {
      return client.robotState(signal)
    },
  }))
}
