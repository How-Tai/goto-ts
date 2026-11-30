import { lstat, readdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { checkedGeneration } from '../../utils/problem-statement'

type Generation = { id: number; testcaseGeneration: string | null }

// Match the worker's standard C/C++ eligibility, including its DB-selected
// generation. No testcase contents are opened. A retired path is ineligible.
export async function compilationProblemIds(root = 'source', generations: readonly Generation[] = []): Promise<number[] | null> {
  try {
    const directories = await readdir(root, { withFileTypes: true })
    const paths = new Map(directories.filter(entry => entry.isDirectory() && /^[0-9]+$/.test(entry.name)
      && Number.isSafeInteger(Number(entry.name))).map(entry => [Number(entry.name), join(root, entry.name)]))
    for (const {id, testcaseGeneration} of generations) {
      if (testcaseGeneration !== null)
        paths.set(id, join(root, '.classic', String(id), checkedGeneration(testcaseGeneration)))
    }
    const eligible = await Promise.all([...paths].map(async ([id, path]) => {
      const info = await lstat(path).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      })
      if (!info?.isDirectory() || info.isSymbolicLink()) return null
      const files = await readdir(path).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      })
      return files && !files.some(name => ['command.yaml', 'interactive_script.py'].includes(name)
        || ['.c', '.cpp', '.h', '.hpp', '.py'].includes(extname(name))) ? id : null
    }))
    return eligible.filter((id): id is number => id !== null).sort((a,b) => a-b)
  } catch { return null }
}
