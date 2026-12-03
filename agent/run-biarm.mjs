import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { agentDir, prepareRuntime, projectDir } from './runtime.mjs'

try {
  const backend = process.env.BIARM_BACKEND ?? 'scripted'
  const profiles = {
    scripted: { home: '.dsh-biarm', prompt: 'biarm_ops.md', port: 8020 },
    pi05: { home: '.dsh-biarm-pi05', prompt: 'biarm_pi05_ops.md', port: 8021 },
    waypoint: { home: '.dsh-biarm-waypoint', prompt: 'biarm_waypoint_ops.md', port: 8022 },
    'uni-robot': { home: '.dsh-biarm-uni-robot', prompt: 'biarm_uni_robot_ops.md', port: 8022 },
    'openarm-tools': { home: '.dsh-openarm-tools', prompt: 'biarm_uni_robot_ops.md', port: 8022 },
  }
  if (!Object.hasOwn(profiles, backend)) throw new Error('Unknown BIARM_BACKEND. Use scripted, pi05, waypoint, uni-robot or openarm-tools.')
  const profile = profiles[backend]
  const learned = backend === 'pi05'
  const home = resolve(process.env.BIARM_DSH_HOME ?? join(agentDir, profile.home))
  const { bin } = prepareRuntime(home)
  const env = {
    ...process.env,
    DSH_HOME: home,
    DSH_TELEMETRY_DISABLED: '1',
    BIARM_BACKEND: backend,
    BIARM_OPS_PROMPT: readFileSync(join(agentDir, 'skills', profile.prompt), 'utf8'),
    BIARM_BRIDGE_URL: process.env.BIARM_BRIDGE_URL ?? `http://127.0.0.1:${profile.port}`,
  }
  delete env.SIM_EVAL_TOKEN
  delete env.BIARM_EVAL_TOKEN
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  const patch = join(agentDir, 'biarm.patch.yml')
  const child = spawn(process.execPath, [bin, '--profile', 'embodied', '--patch', patch,
    ...(json ? args : ['--json', ...args])], {
    cwd: projectDir,
    env,
    stdio: ['inherit', 'pipe', 'inherit'],
  })
  createInterface({ input: child.stdout }).on('line', line => {
    let event
    try {
      event = JSON.parse(line)
    } catch {
      process.stdout.write(line + '\n')
      return
    }
    if (json) process.stdout.write(JSON.stringify(event) + '\n')
    else if (event.type === 'tool_result' && event.status === 'completed' && typeof event.result === 'string'
      && ((learned && event.result.includes('"attempt_id"'))
        || (['waypoint', 'uni-robot', 'openarm-tools'].includes(backend) && event.result.includes('"verified":true')))) {
      process.stdout.write(event.result.split('\n')[0] + '\n')
    } else if (event.type === 'final' && event.text) process.stdout.write(event.text + '\n')
  })
  const stop = () => child.kill('SIGTERM')
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  child.once('error', error => {
    console.error(error.message)
    process.exitCode = 1
  })
  child.once('close', (code, signal) => {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1)
  })
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
