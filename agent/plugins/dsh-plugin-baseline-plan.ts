import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { skillParameters, validateSkillCall } from './dsh-plugin-mujoco-bridge/contracts.ts'

export const name = 'dsh-plugin-baseline-plan'
export const inject = ['tools', 'agents']

const plan = { type: 'array', items: {
  type: 'object', additionalProperties: false, properties: skillParameters,
} } as const

export function apply(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'submit_plan',
    description: 'Submit the entire ordered 3 to 5 step simulator plan once. The evaluator executes it after this turn.',
    parameters: { plan: { ...plan, required: true } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { plan: { ...plan, required: true } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (args.plan.length < 3 || args.plan.length > 5) {
        throw new HarnessError('The plan must contain 3 to 5 actions.', 'INVALID_OPEN_LOOP_PLAN')
      }
      args.plan.forEach(validateSkillCall)
      exec.concludeTurn()
      return { plan: args.plan }
    },
  }))
  // An invalid submission counts as one failed open-loop plan.
  ctx.on('agent/pre-step', ({ step }, next) => step === 1 ? next() : Promise.resolve({ kind: 'reject' }))
}
