import { BadRequestException, ServiceUnavailableException } from '@nestjs/common'
import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)

// Invoke only the trusted shipped parser, not any uploaded checker. Python's
// isolated mode ignores the environment and user-site import paths. The
// parser itself bounds range expansion and config size.
export async function validateClassicContents(directory: string, count: string, allowMissingDraft = false) {
  const path = resolve(directory)
  const info = await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  if (!info && allowMissingDraft) return
  if (!info?.isDirectory() || info.isSymbolicLink()) throw new BadRequestException('Testcase directory is missing or invalid.')
  const script = process.env.OTOG_CLASSIC_VALIDATOR ?? resolve('grader/src/classic_contract.py')
  try {
    await execute('python3', ['-E', '-s', '-B', script, path, count], {
      timeout: 10000, maxBuffer: 128 * 1024, cwd: resolve('/'), env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' },
    })
  } catch (error) {
    if ((error as { code?: unknown }).code === 2)
      throw new BadRequestException('Testcase files or subtask configuration do not match the problem settings.')
    throw new ServiceUnavailableException('Classic testcase validation is unavailable.')
  }
}
