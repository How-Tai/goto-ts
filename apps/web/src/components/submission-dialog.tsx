import { formatScore } from '../utils/format-score'
import { problemDocumentUrl } from '../utils/problem-document'
import { useMemo, useState } from 'react'
import toast from 'react-hot-toast'

import {
  ArrowSquareOutIcon,
  CheckIcon,
  CodeIcon,
  CopyIcon,
  DotsThreeIcon,
  EyeIcon,
  EyeSlashIcon,
  NotePencilIcon,
  RepeatIcon,
} from '@phosphor-icons/react'
import { useQueryClient } from '@tanstack/react-query'
import {
  createColumnHelper,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table'
import dayjs from 'dayjs'
import NextLink from 'next/link'
import { z } from 'zod'

import { SubmissionDetailSchema, SubmissionSchema } from '@otog/contract'
import { VerdictModel } from '@otog/database'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@otog/ui/accordion'
import { Badge } from '@otog/ui/badge'
import { Button } from '@otog/ui/button'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from '@otog/ui/dialog'
import { Link } from '@otog/ui/link'
import { Spinner } from '@otog/ui/spinner'
import { useControllableState } from '@otog/ui/utils'

import { submissionKey, submissionQuery } from '../api/query'
import { applyRejudgeResult, isSubmissionPending } from '../api/submission-state'
import { useUserContext } from '../context/user-context'
import { Language, LanguageName } from '../enums'
import { useClipboard } from '../hooks/use-clipboard'
import { useLiveSubmission } from '../hooks/use-live-submission'
import { exhaustiveGuard } from '../utils/exhaustive-guard'
import { CodeHighlight } from './code-highlight'
import { TableComponent } from './table-component'
import { UserAvatar } from './user-avatar'

export const SubmissionDialog = ({
  submissionId,
  open: openProp,
  setOpen: setOpenProp,
  children,
}: {
  submissionId?: number
  open?: boolean
  setOpen?: (open: boolean) => void
  children?: React.ReactNode
}) => {
  const [open, setOpen] = useControllableState({
    prop: openProp,
    onChange: setOpenProp,
    defaultProp: false,
  })
  const getSubmission = useLiveSubmission(submissionId, undefined, open)
  const submission =
    getSubmission.data?.status === 200 ? getSubmission.data.body : undefined

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {children}
      <DialogContent className="max-w-3xl rounded-2xl self-start">
        <NextLink
          title="เปิดแท็บใหม่"
          href={`/submission/${submission?.id}`}
          target="_blank"
          rel="noreferrer"
          className="absolute right-12 top-4 rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground"
        >
          <ArrowSquareOutIcon className="size-4" />
        </NextLink>
        <DialogTitle className="flex items-center gap-2">
          <CodeIcon className="size-6" />
          <Link
            isExternal
            variant="hidden"
            href={problemDocumentUrl(submission?.problem?.id)}
          >
            ผลตรวจข้อ {submission?.problem?.name}
          </Link>
        </DialogTitle>
        {submission ? (
          <SubmissionDetail
            submission={submission}
            onClose={() => setOpen(false)}
          />
        ) : (
          <div className="w-full h-48 flex justify-center items-center">
            <Spinner />
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

export const SubmissionDetail = ({
  submission,
  onClose,
}: {
  submission: SubmissionDetailSchema
  onClose?: () => void
}) => {
  const { hasCopied, onCopy } = useClipboard()
  const queryClient = useQueryClient()
  const shareSubmission = submissionQuery.shareSubmission.useMutation()
  const rejudgeSubmission = submissionQuery.rejudgeSubmission.useMutation()
  const pending = isSubmissionPending(submission)
  const { user } = useUserContext()
  return (
    <div className="text-sm min-w-0">
      <div className="flex flex-col gap-2">
        <div>
          {(() => {
            switch (submission.status) {
              case 'waiting':
                return (
                  <div className="inline-flex gap-2 items-center">
                    <Spinner size="sm" />
                    Waiting...
                  </div>
                )
              case 'grading':
                // TODO: change to something else (ask ttamx)
                return (
                  <div className="inline-flex gap-2 items-center">
                    <Spinner size="sm" />
                    Grading...
                  </div>
                )
              case 'compileError':
                return (
                  <Dialog>
                    <DialogTrigger className="rounded-full focus-visible:ring-focus shadow">
                      <Badge variant="error">Compile Error</Badge>
                    </DialogTrigger>
                    <DialogContent className="max-w-screen-sm">
                      <DialogTitle>Compile Error</DialogTitle>
                      <CodeHighlight
                        code={submission.submissionResult?.errmsg ?? ''}
                        language="cpp"
                      />
                    </DialogContent>
                  </Dialog>
                )

              case 'judgeError':
                return <Badge variant="error">Judge Error</Badge>
              case 'accept':
              case 'reject':
                return (
                  <Badge variant={submission.status}>
                    {submission.status === 'accept' ? 'Accepted' : 'Rejected'}
                  </Badge>
                )
              default:
                return exhaustiveGuard(submission.status)
            }
          })()}
        </div>
        {submission.status === 'reject' && submission.submissionResult?.errmsg?.startsWith('Keyword requirements failed:') && (
          <div role="alert" className="rounded-md border border-destructive p-3 whitespace-pre-wrap">
            {submission.submissionResult.errmsg}
          </div>
        )}
        {/* handle old submission (no memUsed record) */}
        {(submission.status === 'accept' || submission.status === 'reject') &&
          submission.submissionResult?.memUsed === -1 && (
            <LegacyVerdictSummary summary={submission.submissionResult.result} />
          )}
        <div className="flex justify-between gap-2 items-center">
          <div className="inline-flex gap-2 items-center">
            <p>
              {pending ? '—' : formatScore(submission.submissionResult?.score ?? 0)} /{' '}
              {formatScore(submission.problem.score)} คะแนน
            </p>
          </div>
          <p className="whitespace-nowrap">
            เวลาที่ใช้ {pending ? '—' : (submission.submissionResult?.timeUsed ?? 0) / 1000}{' '}
            วินาที
          </p>
        </div>
        <div className="flex justify-between gap-2">
          <p>
            ส่งเมื่อ{' '}
            {dayjs(submission.creationDate!).format('DD/MM/BBBB HH:mm:ss')}
          </p>
          <p className="whitespace-nowrap">
            ความจำที่ใช้{' '}
            {pending ? '—' : submission.submissionResult
              ? submission.submissionResult.memUsed < 0
                ? '-'
                : submission.submissionResult.memUsed
              : 0}{' '}
            kB
          </p>
        </div>

        <div className="flex justify-between">
          <div className="inline-flex gap-2 items-center">
            <Link
              asChild
              variant="hidden"
              className="inline-flex gap-2 items-center"
            >
              <NextLink href={`/user/${submission.user.id}`}>
                <UserAvatar user={submission.user} />
                {submission.user.showName}
              </NextLink>
            </Link>
          </div>
          <p>ภาษา {LanguageName[submission.language as Language]}</p>
        </div>
      </div>

      {!pending && submission.submissionResult &&
        submission.submissionResult.subtaskResults.length > 0 && (
          <SubtaskPages key={submission.submissionResult.id} subtasks={submission.submissionResult.subtaskResults} />
        )}

      <div className="relative mt-4">

        <CodeHighlight
          className="relative border"
          code={submission.sourceCode ?? ''}
          language={submission.language ?? 'cpp'}
        />
        <div className="flex gap-1 absolute top-1 right-1">
          {user?.role === 'admin' && (
            <Button
              size="icon"
              title="rejudge"
              variant="ghost"
              disabled={pending || rejudgeSubmission.isPending}
              onClick={() => {
                const toastId = toast.loading('กำลังส่งตรวจใหม่...')
                void rejudgeSubmission.mutateAsync({ params: { submissionId: submission.id.toString() } })
                  .then(response => {
                    if (response.status !== 200) throw new Error('Rejudge request failed')
                    // Complete the toast before refreshing queries. Promise handlers
                    // still run when the detail dialog has already unmounted.
                    toast.success('ส่งตรวจใหม่แล้ว', { id: toastId })
                    void applyRejudgeResult(queryClient, submission, response.body).catch(console.error)
                  })
                  .catch(error => {
                    toast.error('ส่งตรวจใหม่ไม่สำเร็จ', { id: toastId })
                    console.error(error)
                  })
              }}
            >
              <RepeatIcon />
            </Button>
          )}
          {(user?.id === submission.userId || user?.role === 'admin') && (
            <Button
              size="icon"
              title="แบ่งปัน"
              variant="ghost"
              onClick={() => {
                shareSubmission.mutateAsync(
                  {
                    body: {
                      show: !submission?.public,
                    },
                    params: {
                      submissionId: submission.id.toString(),
                    },
                  },
                  {
                    onSuccess: () => {
                      queryClient.invalidateQueries({
                        queryKey: submissionKey.getSubmissionWithSourceCode({
                          params: { submissionId: submission.id.toString() },
                        }).queryKey,
                      })
                    },
                    onError: (error) => {
                      console.error(error)
                    },
                  }
                )
              }}
            >
              {submission?.public ? <EyeIcon /> : <EyeSlashIcon />}
            </Button>
          )}
          <Button
            size="icon"
            title="คัดลอก"
            variant="ghost"
            onClick={() => onCopy(submission.sourceCode ?? '')}
          >
            {hasCopied ? <CheckIcon /> : <CopyIcon />}
          </Button>
          <Button size="icon" title="เขียนข้อนี้" variant="ghost" asChild>
            <NextLink
              href={`/problem/${submission.problem.id}?tab=editor`}
              onClick={onClose}
              aria-label="เขียนข้อนี้"
            >
              <NotePencilIcon />
            </NextLink>
          </Button>
        </div>
      </div>
    </div>
  )
}

type VerdictModel = z.infer<typeof VerdictModel>

const GROUP_PAGE_SIZE = 25
const VERDICT_PAGE_SIZE = 100

function LegacyVerdictSummary({ summary }: { summary: string }) {
  if (summary.length <= 255) return <code className="font-mono break-all">{summary}</code>
  return <details>
    <summary className="cursor-pointer">Verdict summary ({summary.length} characters)</summary>
    <code className="block font-mono break-all max-h-48 overflow-auto">{summary}</code>
  </details>
}

function PageControls({ page, pages, setPage, label }: {
  page: number; pages: number; setPage: (page: number) => void; label: string
}) {
  if (pages <= 1) return null
  return <div className="flex items-center justify-between gap-2 py-2">
    <Button type="button" size="sm" variant="outline" disabled={page===0} onClick={()=>setPage(page-1)}>Previous</Button>
    <span aria-live="polite">{label} {page+1} / {pages}</span>
    <Button type="button" size="sm" variant="outline" disabled={page+1>=pages} onClick={()=>setPage(page+1)}>Next</Button>
  </div>
}

function SubtaskPages({ subtasks }: {
  subtasks: NonNullable<SubmissionDetailSchema['submissionResult']>['subtaskResults']
}) {
  const [requestedPage, setPage] = useState(0)
  const pages = Math.max(1, Math.ceil(subtasks.length / GROUP_PAGE_SIZE))
  const page = Math.min(requestedPage, pages-1)
  return <div className="mt-2">
    <PageControls page={page} pages={pages} setPage={setPage} label="Subtasks" />
    <Accordion key={page} type="multiple">
      {subtasks.slice(page*GROUP_PAGE_SIZE,(page+1)*GROUP_PAGE_SIZE).map(result => (
        <AccordionItem key={result.subtaskIndex} value={'subtask-'+result.subtaskIndex}>
          <AccordionTrigger>
            <div className="flex gap-2 justify-between items-center w-full ml-2">
              <p>ปัญหาย่อยที่ {result.subtaskIndex}</p>
              <Badge variant={result.score===result.fullScore?'accept':result.score===0?'reject':'warning'}>
                {formatScore(result.score)} / {formatScore(result.fullScore)}
              </Badge>
            </div>
          </AccordionTrigger>
          <AccordionContent><SubtaskTable verdicts={result.verdicts} /></AccordionContent>
        </AccordionItem>
      ))}
    </Accordion>
  </div>
}

const SubtaskTable = ({ verdicts }: { verdicts: Array<VerdictModel> }) => {
  const [requestedPage, setPage] = useState(0)
  const pages = Math.max(1, Math.ceil(verdicts.length / VERDICT_PAGE_SIZE))
  const page = Math.min(requestedPage,pages-1)
  const data = useMemo(() => verdicts.slice(page*VERDICT_PAGE_SIZE,(page+1)*VERDICT_PAGE_SIZE), [verdicts,page])
  const table = useReactTable({ data, columns, getCoreRowModel: getCoreRowModel() })
  return <>
    <PageControls page={page} pages={pages} setPage={setPage} label="Testcases" />
    <TableComponent table={table} classNames={{ head: 'whitespace-nowrap' }} />
  </>
}

const columnHelper = createColumnHelper<VerdictModel>()
const columns = [
  columnHelper.display({
    header: '#',
    cell: ({ row }) => row.original.testcaseIndex,
    enableSorting: false,
  }),
  columnHelper.accessor('status', {
    header: 'ผลตรวจ',
    cell: ({ getValue }) => {
      const status = getValue()
      switch (status) {
        case 'ACCEPTED':
          return <Badge variant="accept">Accepted</Badge>
        case 'PARTIAL':
          return <Badge variant="warning">Partially Correct</Badge>
        case 'REJECTED':
          return <Badge variant="reject">Wrong Answer</Badge>
        case 'TIME_LIMIT_EXCEEDED':
          return <Badge variant="reject">Time Limit Exceeded</Badge>
        case 'MEMORY_LIMIT_EXCEEDED':
          return <Badge variant="reject">Memory Limit Exceeded</Badge>
        case 'RUNTIME_ERROR':
          return <Badge variant="reject">Runtime Error</Badge>
        case 'SKIPPED':
          return <Badge variant="outline">Skipped</Badge>
        case 'PROBLEM_ERROR':
          return <Badge variant="error">Problem Error</Badge>
        case 'INTERNAL_ERROR':
          return <Badge variant="error">Internal Error</Badge>
        default:
          return exhaustiveGuard(status)
      }
    },
    enableSorting: false,
    meta: {
      headClassName: 'min-w-44',
      cellClassName: 'whitespace-nowrap',
    },
  }),
  columnHelper.accessor('status', {
    id: 'message',
    header: 'รายละเอียด',
    cell: ({ getValue, row }) => {
      const status = getValue()
      switch (status) {
        case 'ACCEPTED':
          return 'Output is correct'
        case 'PARTIAL':
          return `Output is partially correct (${(row.original.percent * 100).toFixed(2)}%)`
        case 'REJECTED':
          return 'Output is incorrect'
        case 'TIME_LIMIT_EXCEEDED':
          return 'Time limit exceeded'
        case 'MEMORY_LIMIT_EXCEEDED':
          return 'Memory limit exceeded'
        case 'RUNTIME_ERROR':
          return 'Runtime error'
        case 'SKIPPED':
          return 'Skipped'
        case 'PROBLEM_ERROR':
          return 'Problem error'
        case 'INTERNAL_ERROR':
          return 'Internal error'
        default:
          return exhaustiveGuard(status)
      }
    },
    enableSorting: false,
    meta: {
      headClassName: 'min-w-52 w-full',
    },
  }),
  columnHelper.accessor('timeUsed', {
    header: 'เวลาที่ใช้ (วินาที)',
    cell: ({ getValue }) => (getValue() / 1000).toFixed(3),
    enableSorting: false,
    meta: {
      headClassName: 'text-end',
      cellClassName: 'text-end tabular-nums',
    },
  }),
  columnHelper.accessor('memUsed', {
    header: 'ความจำที่ใช้ (kB)',
    cell: ({ getValue }) => {
      const memUsed = getValue()
      if (memUsed === -1) return '-'
      return memUsed
    },
    enableSorting: false,
    meta: {
      headClassName: 'text-end',
      cellClassName: 'text-end tabular-nums',
    },
  }),
]

export const SubmissionDialogButton = ({
  submission,
}: {
  submission: SubmissionSchema
}) => {
  const { user } = useUserContext()
  const disabled =
    !user ||
    !(
      submission.userId === user.id ||
      user.role === 'admin' ||
      submission.public
    )
  if (disabled) {
    return (
      <Button variant="ghost" size="icon" aria-label="ดูรายละเอียด" disabled>
        <DotsThreeIcon />
      </Button>
    )
  }
  return (
    <SubmissionDialog submissionId={submission.id}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="ดูรายละเอียด">
          <DotsThreeIcon />
        </Button>
      </DialogTrigger>
    </SubmissionDialog>
  )
}
