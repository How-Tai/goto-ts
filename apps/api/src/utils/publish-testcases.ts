import { execFile } from 'node:child_process'
import { lstat, rename } from 'node:fs/promises'
import { promisify } from 'node:util'
import { ServiceUnavailableException } from '@nestjs/common'
import { environment } from '../env'

const execute = promisify(execFile)

// Return true when the old generation is now at stage and needs cleanup.
export async function publishTestcases(stage: string, target: string): Promise<boolean> {
  const existing = await lstat(target).catch(error => {
    if ((error as { code?: string }).code === 'ENOENT') return undefined
    throw error
  })
  if (!existing) {
    await rename(stage, target)
    return false
  }
  if (!existing.isDirectory() || existing.isSymbolicLink()) throw new ServiceUnavailableException('Invalid testcase directory.')
  const helper = environment.OTOG_TESTCASE_EXCHANGE_HELPER || '/usr/local/bin/otog-exchange-directories'
  try {
    await execute(helper, [stage, target], { timeout: 5000, maxBuffer: 4096 })
  } catch {
    // Never fall back to move-then-install: readers would see a missing path.
    throw new ServiceUnavailableException('Atomic testcase replacement is unavailable. Install the exchange helper and use a filesystem supporting RENAME_EXCHANGE.')
  }
  return true
}
