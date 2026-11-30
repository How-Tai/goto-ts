import { ConflictException } from '@nestjs/common'
import type { Prisma } from '@otog/database'

// Caller owns the contest advisory lock and submission row lock. Author
// validation is editable only for the current draft bundle; published and
// historical validations remain immutable evidence for their original bundle.
export async function resetCfAuthorValidation(tx: Prisma.TransactionClient, submissionId: number) {
  const [job] = await tx.$queryRaw<Array<{kind:string; current:boolean; phase:string; problemId:number}>>`
    SELECT R.kind, R.plan->>'bundle'=P.bundle AS current, C.phase, P.id AS "problemId"
    FROM "cfRun" R JOIN "cfProblem" P ON P.id=R."cfProblemId"
    JOIN "cfContest" C ON C."contestId"=P."contestId" WHERE R."submissionId"=${submissionId}`
  if (!job || !['validator','reference'].includes(job.kind)) return
  if (job.phase !== 'draft' || !job.current)
    throw new ConflictException('Only current draft-bundle author validation may be rejudged.')
  await tx.$executeRaw`UPDATE "cfRun" SET outcome=NULL,"preOutcome"=NULL WHERE "submissionId"=${submissionId}`
  await tx.$executeRaw`UPDATE "cfProblem" SET validation='pending' WHERE id=${job.problemId}`
}
