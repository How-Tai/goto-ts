import { BadRequestException, NotFoundException } from '@nestjs/common'

import type { FileManager } from '../core/fileManager'

export type StatementLanguage = 'th' | 'en'

export function statementLanguage(value?: unknown): StatementLanguage {
  if (value === undefined || value === 'th') return 'th'
  if (value === 'en') return 'en'
  throw new BadRequestException('Statement language must be th or en.')
}

export function statementFiles(id: number | string, generation?: string | null) {
  const root = generation ? `docs/.classic/${id}/${checkedGeneration(generation)}` : 'docs'
  return [`${root}/${id}.th.pdf`, `${root}/${id}.en.pdf`, `${root}/${id}.pdf`]
}

export function checkedGeneration(generation: string) {
  if (!/^[a-f0-9]{32}$/.test(generation)) throw new Error('Invalid problem generation.')
  return generation
}

export function classicSourcePath(id: number, generation?: string | null) {
  return generation ? `source/.classic/${id}/${checkedGeneration(generation)}` : `source/${id}`
}

export async function resolveProblemStatement(
  id: number | string,
  manager: FileManager,
  preferred: StatementLanguage = 'th',
  generation?: string | null
) {
  const other = preferred === 'th' ? 'en' : 'th'
  for (const language of [preferred, other, undefined] as const) {
    const files = statementFiles(id, generation)
    const filePath = files[language === 'th' ? 0 : language === 'en' ? 1 : 2]!
    const metadata = await manager.getFileMetadata(filePath)
    if (metadata)
      return {
        ...metadata,
        // Validators belong to the selected representation, including fallback.
        etag: metadata.etag.replace('"', `"${generation ? generation + '-' : ''}${language ?? 'legacy'}-`),
        filePath,
        language,
      }
  }
  throw new NotFoundException('Statement not found.')
}
