import { BadRequestException, ServiceUnavailableException } from '@nestjs/common'
import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)

// tsup's ESM banner supplies __dirname for the built API (apps/api/dist).
// Source loaders use apps/api/src/utils. Both paths are anchored to the
// trusted module, never to the directory containing an uploaded archive.
const apiRoot = resolve(__dirname, basename(__dirname) === 'dist' ? '..' : '../..')
const bundledValidator = resolve(apiRoot, '../../grader/src/classic_contract.py')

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
  const override = process.env.OTOG_CLASSIC_VALIDATOR
  const script = override ? resolve(override) : bundledValidator
  try {
    // A missing Python script also exits with code 2; distinguish deployment
    // errors from invalid grading data before invoking the validator.
    const validator = await lstat(script)
    if (!validator.isFile()) throw new Error('Invalid validator path.')
    await execute('python3', ['-E', '-s', '-B', script, path, count], {
      timeout: 10000, maxBuffer: 128 * 1024, cwd: resolve('/'), env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' },
    })
  } catch (error) {
    if ((error as { code?: unknown }).code === 2)
      throw new BadRequestException('Testcase files or subtask configuration do not match the problem settings.')
    throw new ServiceUnavailableException('Classic testcase validation is unavailable.')
  }
}
