import { existsSync, lstatSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const agentDir = import.meta.dirname
export const projectDir = dirname(agentDir)
export const sourceDir = resolve(process.env.DSH_SOURCE ?? join(projectDir, '../deepseek-harness'))

const packages = {
  '@deepseek-ai/cordis': 'vendor/cordis',
  '@deepseek-ai/dsh-agent': 'packages/core/agent',
  '@deepseek-ai/dsh-tools': 'packages/core/tools',
  '@deepseek-ai/dsh-error': 'packages/util/error',
  '@deepseek-ai/dsh-llm': 'packages/llm/llm',
  '@deepseek-ai/dsh-attachment': 'packages/attachment/attachment',
  '@deepseek-ai/dsh-attachment-local': 'packages/attachment/attachment-local',
  '@deepseek-ai/dsh-compaction-image-offload': 'packages/compaction/compaction-image-offload',
  '@deepseek-ai/dsh-home-paths': 'packages/util/home-paths',
  '@deepseek-ai/dsh-session': 'packages/core/session',
  '@deepseek-ai/dsh-system-prompt': 'packages/core/system-prompt',
  '@deepseek-ai/dsh-tool-executor-native': 'packages/core/tool-executor-native',
  '@types/node': 'node_modules/@types/node',
}

export function prepareRuntime(home = resolve(process.env.EMBODIED_DSH_HOME ?? join(agentDir, '.dsh-embodied'))) {
  const bin = join(sourceDir, 'apps/cli/lib/bin.js')
  if (!existsSync(bin)) throw new Error(`Build the DeepSeek Harness checkout first: ${sourceDir}`)

  for (const [name, relativePath] of Object.entries(packages)) {
    const target = realpathSync(join(sourceDir, relativePath))
    const link = join(agentDir, 'node_modules', name)
    mkdirSync(dirname(link), { recursive: true })
    if (lstatSync(link, { throwIfNoEntry: false }) === undefined) {
      try {
        symlinkSync(target, link, 'dir')
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
    if (realpathSync(link) !== target) throw new Error(`Dependency ${name} resolves outside the selected source checkout.`)
  }

  const profile = join(home, 'profiles', 'embodied')
  const manifest = join(profile, 'package.json')
  mkdirSync(profile, { recursive: true })
  try {
    writeFileSync(manifest, JSON.stringify({
      private: true,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-sdk-minimal'] } },
    }, null, 2) + '\n', { flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  return { bin, home, patch: join(agentDir, 'embodied.patch.yml') }
}

if (import.meta.main) prepareRuntime()
