import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { agentDir, prepareRuntime, projectDir } from './runtime.mjs'

try {
  const home = resolve(process.env.BIARM_DSH_HOME ?? join(agentDir, '.dsh-biarm'))
  const { bin } = prepareRuntime(home)
  const env = {
    ...process.env,
    DSH_HOME: home,
    DSH_TELEMETRY_DISABLED: '1',
    BIARM_OPS_PROMPT: readFileSync(join(agentDir, 'skills', 'biarm_ops.md'), 'utf8'),
    BIARM_BRIDGE_URL: process.env.BIARM_BRIDGE_URL ?? 'http://127.0.0.1:8020',
  }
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
    else if (event.type === 'final') process.stdout.write(event.text + '\n')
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
