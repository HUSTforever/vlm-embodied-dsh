import type { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-error'

export const name = 'dsh-plugin-biarm'
export const inject = ['tools', 'attachments']

const number = { type: 'number', required: true } as const
const scalar = { type: 'number' } as const

interface Frame { step: number; label: string; png_base64: string }
interface State {
  revision: number
  simulation_time: number
  steps: number
  blue: number[]
  red: number[]
  tray_xy: number[]
  tcp_left: number[]
  tcp_right: number[]
}

const stateFields = {
  revision: { type: 'integer', required: true },
  simulation_time: number,
  steps: { type: 'integer', required: true },
  blue: { type: 'array', items: scalar, required: true },
  red: { type: 'array', items: scalar, required: true },
  tray_xy: { type: 'array', items: scalar, required: true },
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
  return `Dual-arm relay failed (${String(result.reason)}): cube at ${JSON.stringify(result.blue_final)}.`
}

export function apply(ctx: Context, config: { baseUrl?: string } = {}): void {
  const url = origin(config.baseUrl ?? 'http://127.0.0.1:8020')

  ctx.tools.register(defineTool({
    name: 'biarm_run',
    description: 'Run the scripted dual-arm relay once: the left arm picks the blue cube and hands it over, '
      + 'the right arm places it into the right-hand tray. Both arms move; no learned policy is involved. '
      + 'Returns success, the cube position and sampled camera frames.',
    parameters: { seed: { type: 'integer', description: 'Layout seed, 0..10000000. Default 1000.' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        ...stateFields,
        success: { type: 'boolean', required: true },
        reason: { type: 'string', required: true },
        blue_final: { type: 'array', items: scalar, required: true },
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
      return { ...value, frames: await saveFrames(ctx.attachments, frames, signal) } as never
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
      return { ...value, frames } as never
    },
  }))

  ctx.tools.register(defineTool({
    name: 'biarm_state',
    description: 'Read cube, tray and both end-effector positions without camera images.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: stateFields },
      render: (_args, state) => [{ type: 'text', text: JSON.stringify(state) }],
    },
    timeoutMs: 20_000,
    async execute(_args, { signal }) {
      return await request(url, '/eval_state', { method: 'GET' }, 15_000, signal) as never
    },
  }))
}
