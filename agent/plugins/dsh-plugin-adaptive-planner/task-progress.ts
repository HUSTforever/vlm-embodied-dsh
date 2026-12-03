import { CUBES, ZONES } from '../dsh-plugin-mujoco-bridge/contracts.ts'

const objectives = new Set<string>([
  'drawer:open', 'drawer:closed', 'robot:home',
  ...CUBES.flatMap(cube => [
    `${cube}:held`,
    ...ZONES.map(zone => `${cube}:${zone}`),
    ...CUBES.filter(base => base !== cube).map(base => `${cube}:on_${base}`),
  ]),
])

interface Action {
  skill_name: string
  args: Record<string, string>
}

function objective(call: Action): string | undefined {
  switch (call.skill_name) {
    case 'open_drawer': return 'drawer:open'
    case 'close_drawer': return 'drawer:closed'
    case 'reset_home': return 'robot:home'
    case 'pick': return `${call.args.obj_name}:held`
    case 'place':
    case 'pick_and_place': return `${call.args.obj_name}:${call.args.target_zone}`
    case 'stack': return `${call.args.top_obj}:on_${call.args.base_obj}`
  }
}

/** Track only ordered, declarative, semantic checkpoints. */
export class TaskProgress {
  private readonly goals: string[]
  private cursor = 0
  private witnessedPickup: string | undefined

  constructor(goals: unknown = []) {
    if (!Array.isArray(goals) || goals.some(goal => typeof goal !== 'string' || !objectives.has(goal))) {
      throw new Error('Task checkpoints must be an array of allowed semantic objectives.')
    }
    this.goals = [...goals]
  }

  get declared(): boolean { return this.goals.length > 0 }
  get completed(): number { return this.cursor }
  get next(): string | undefined { return this.goals[this.cursor] }
  get done(): boolean { return this.declared && this.cursor === this.goals.length }

  get remaining(): string[] { return this.goals.slice(this.cursor) }
  get verified(): string[] { return this.goals.slice(0, this.cursor) }

  notePhysicalSuccess(call: Action): void {
    if (call.skill_name === 'pick' && this.next === `${call.args.obj_name}:held`) {
      this.witnessedPickup = call.args.obj_name
    }
  }

  recordVerified(call: Action): void {
    const goal = objective(call)
    if (goal === undefined) return
    const subject = call.skill_name === 'stack' ? call.args.top_obj : call.args.obj_name
    if (subject) {
      const invalidated = this.verified.findIndex(previous => {
        const [object, state] = previous.split(':')
        if (state === 'held') return false
        return (object === subject && previous !== goal) || state === `on_${subject}`
      })
      if (invalidated !== -1) this.cursor = invalidated
    }
    // Standalone place requires that this specific cube was already held.
    if (call.skill_name === 'place' && this.witnessedPickup === call.args.obj_name
        && this.next === `${call.args.obj_name}:held`
        && this.goals[this.cursor + 1] === goal) this.cursor++
    if (goal === this.next) this.cursor++
    if (this.witnessedPickup && this.next !== `${this.witnessedPickup}:held`) this.witnessedPickup = undefined
  }
}
