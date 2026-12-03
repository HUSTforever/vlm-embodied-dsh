import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { agentDir, prepareRuntime, projectDir } from './runtime.mjs'

try {
  const { bin, home, patch } = prepareRuntime()
  const prompt = process.env.EMBODIED_MODE === 'baseline_open_loop' ? 'open_loop.md' : 'tabletop_ops.md'
  const scratch = mkdtempSync(join(tmpdir(), 'embodied-terminal-'))
  const receiptFile = join(scratch, 'receipt.json')
  const env = { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1',
    EMBODIED_TERMINAL_PATH: receiptFile,
    TABLETOP_OPS_PROMPT: readFileSync(join(agentDir, 'skills', prompt), 'utf8') }
  delete env.SIM_EVAL_TOKEN
  const args = process.argv.slice(2)
  const json = args.includes('--json')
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
    if (event.type === 'final') {
      let receipt
      try {
        receipt = JSON.parse(readFileSync(receiptFile, 'utf8'))
      } catch (error) {
        if (error.code !== 'ENOENT') console.error('Could not read the task receipt:', error.message)
      }
      if (receipt) {
        event.task_outcome = receipt
        const verified = receipt.verified_checkpoints.join('、') || '无'
        const pending = receipt.remaining_checkpoints.join('、') || receipt.pending_recovery || '未确认'
        event.text = receipt.status === 'completed'
          ? `任务完成。已验证检查点：${verified}。`
          : `任务未完成。已验证：${verified}。待处理：${pending}。`
      }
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
    rmSync(scratch, { recursive: true, force: true })
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1)
  })
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
