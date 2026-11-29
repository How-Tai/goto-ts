import { rm } from 'node:fs/promises'

// Run even when validation fails before the problem service takes ownership.
export async function withUploadCleanup<T>(
  files: Partial<Record<'pdf' | 'pdfTh' | 'pdfEn' | 'zip', ReadonlyArray<{ path: string }>>> | undefined,
  operation: () => Promise<T>
): Promise<T> {
  try {
    return await operation()
  } finally {
    await Promise.all(Object.values(files ?? {}).flatMap(group => group ?? []).map(file => rm(file.path, { force: true })))
  }
}
