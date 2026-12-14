'use client'

import { RequireRole } from '@/components/layout/RequireRole'

import { use, useEffect, useState } from 'react'
import {
  Badge,
  Button,
  ConfirmDialog,
  Modal,
  PAGE_SIZE,
  PageHeader,
  Pager,
  Progress,
  SelectField,
  StatusBadge,
  Table,
  TableEmpty,
  QueryErrorRow,
  TBody,
  TD,
  TH,
  THead,
  TR,
  UploadZone,
  usePageOffset,
  useToast,
  ModalCancel,
} from '@/components/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { DOCUMENT_FORMATS, documentsService } from '@/lib/api/services'
import { serverMessage } from '@/lib/api/error'
import { useActiveLocationId } from '@/lib/api/useActiveLocation'
import type {
  ConfirmResult,
  DocumentJob,
  DocumentType,
  ExtractionPayload,
  ReviewIssue,
} from '@/lib/api/types'
import {
  ExtractionEditor,
  withoutLine,
  type Conversion,
} from '@/components/documents/ExtractionEditor'
import {
  createNamesOf,
  namedLines,
  NewIngredients,
  rowsCarried,
  type NewIngredientRow,
} from '@/components/documents/NewIngredients'
import {
  confirmSentence,
  repeatedSentence,
  sendEach,
  uploadPlace,
  uploadSentence,
  type UploadOutcome,
} from '@/components/documents/DocumentUpload'
import { useCurrentUser } from '@/lib/api/useCurrentUser'
import { NewIngredientDialog } from '@/components/catalogue/NewIngredientDialog'
import { MissingConversions } from '@/components/documents/MissingConversions'
import { PriceJumps } from '@/components/documents/PriceJumps'
import { ReviewSummary } from '@/components/documents/issues'
import { FileUnits } from '@/components/documents/FileUnits'
import { formatDate } from '@/lib/utils/format'
import { useInvalidate } from '@/lib/api/useInvalidate'
import { queries } from '@/lib/api/queries'
import { ingredientChoices } from '@/lib/utils/options'
import { differs } from '@/lib/utils/differs'
import { stockUnitFor, useUnits } from '@/lib/api/useUnits'
import { describeReading } from '@/lib/utils/model-reading'

const TYPE_OPTIONS: { value: DocumentType; label: string }[] = [
  { value: 'invoice', label: 'Invoice' },
  { value: 'sales', label: 'Sales' },
  { value: 'recipe', label: 'Recipe' },
  { value: 'menu', label: 'Menu' },
]

const EXT_STYLE: Record<string, string> = {
  pdf: 'bg-danger-100 text-danger-700 dark:bg-danger-900/40 dark:text-danger-100',
  xlsx: 'bg-success-100 text-success-700 dark:bg-success-900/40 dark:text-success-100',
  xls: 'bg-success-100 text-success-700 dark:bg-success-900/40 dark:text-success-100',
  docx: 'bg-info-100 text-info-700 dark:bg-info-900/40 dark:text-info-100',
  csv: 'bg-primary-100 text-primary-800 dark:bg-primary-900/40 dark:text-primary-200',
  json: 'bg-primary-100 text-primary-800 dark:bg-primary-900/40 dark:text-primary-200',
  jpg: 'bg-warning-100 text-warning-700 dark:bg-warning-900/40 dark:text-warning-100',
  png: 'bg-warning-100 text-warning-700 dark:bg-warning-900/40 dark:text-warning-100',
}

function FileCell({ name }: { name: string }) {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <span
        className={`flex size-8 shrink-0 items-center justify-center rounded-lg ${EXT_STYLE[ext] ?? 'bg-surface-subtle text-text-muted'}`}
        aria-hidden
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="size-4"
        >
          <path d="M7 3h7l4 4v14H7zM14 3v4h4" />
        </svg>
      </span>
      <span className="truncate font-medium">{name}</span>
    </div>
  )
}

const isDocumentType = (value: unknown): value is DocumentType =>
  TYPE_OPTIONS.some((o) => o.value === value)

const acceptedLinesOf = (byLine: Record<number, string>) =>
  Object.entries(byLine).map(([line, ingredientId]) => ({ line: Number(line), ingredientId }))

const unitsAsWritten = (payload: ExtractionPayload | null): Record<number, string> =>
  payload?.kind === 'invoice'
    ? Object.fromEntries(payload.items.map((line, i) => [i, line.unit]))
    : {}

function DocumentsPage({ only }: { only: DocumentType | null }) {
  const [reviewId, setReviewId] = useState<string | null>(null)
  const [draft, setDraft] = useState<ExtractionPayload | null>(null)
  const [syncedFor, setSyncedFor] = useState<string | null>(null)
  const locationId = useActiveLocationId()
  const { worksEverywhere, can } = useCurrentUser()
  const [type, setType] = useState<DocumentType>(
    only ?? (!locationId && worksEverywhere ? 'recipe' : 'invoice')
  )
  const [shown, setShown] = useState<DocumentType | ''>(only ?? '')
  const [pendingDelete, setPendingDelete] = useState<DocumentJob | null>(null)
  const [newRows, setNewRows] = useState<Record<string, NewIngredientRow>>({})
  const [acceptedJumps, setAcceptedJumps] = useState<Record<number, string>>({})
  const [acceptedByPart, setAcceptedByPart] = useState<Record<string, Record<number, string>>>({})
  const acceptedMatches = (reviewId ? acceptedByPart[reviewId] : undefined) ?? {}
  const setAcceptedMatches = (next: (now: Record<number, string>) => Record<number, string>) => {
    if (reviewId) setAcceptedByPart((all) => ({ ...all, [reviewId]: next(all[reviewId] ?? {}) }))
  }
  const [converting, setConverting] = useState<Record<number, Conversion>>({})
  const [written, setWritten] = useState<Record<number, string>>({})
  const lineCount = draft?.kind === 'invoice' ? draft.items.length : 0
  const halfConverted = Object.entries(converting).some(
    ([line, c]) => Number(line) < lineCount && !(Number(c.amount) > 0)
  )
  const acceptedLines = acceptedLinesOf(acceptedMatches)
  const [notConfirmed, setNotConfirmed] = useState<(ConfirmResult & { file: string })[]>([])
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set())
  const [repeated, setRepeated] = useState<UploadOutcome['repeated']>([])
  const [naming, setNaming] = useState<string | null>(null)
  const units = useUnits()
  const place = uploadPlace(type, locationId, worksEverywhere)
  const toast = useToast()
  const qc = useQueryClient()
  const invalidate = useInvalidate()

  const [offset, setOffset] = usePageOffset(shown)
  const { data: summary } = useQuery({
    ...queries.documentsSummary(shown || undefined),
    refetchInterval: (query) => ((query.state.data?.reading ?? 0) > 0 ? 1500 : false),
  })
  const reading = summary?.reading ?? 0
  const {
    data: page,
    isLoading,
    isLoadingError: pageFailed,
    error: pageError,
    refetch: refetchPage,
  } = useQuery({
    ...queries.documents({ type: shown || undefined, offset, limit: PAGE_SIZE }),
    refetchInterval: (query) =>
      reading > 0 ||
      (query.state.data?.data ?? []).some((d) => d.status === 'queued' || d.status === 'processing')
        ? 1500
        : false,
  })
  const rows = page?.data ?? []

  const { data: review, dataUpdatedAt: reviewRead } = useQuery({
    ...queries.document(reviewId ?? ''),
    enabled: !!reviewId,
  })

  const [checked, setChecked] = useState<{ id: string; payload: ExtractionPayload } | null>(null)
  useEffect(() => {
    const wait = setTimeout(
      () => setChecked(reviewId && draft ? { id: reviewId, payload: draft } : null),
      400
    )
    return () => clearTimeout(wait)
  }, [reviewId, draft])
  const current = checked && checked.id === reviewId ? checked : null
  const checkedNames = createNamesOf(newRows, current?.payload ?? null)
  const {
    data: checkResult,
    isFetching: checking,
    isError: checkFailed,
    refetch: checkAgain,
  } = useQuery({
    queryKey: [
      'document-check',
      current?.id,
      reviewRead,
      JSON.stringify(checkedNames),
      JSON.stringify(acceptedLines),
      JSON.stringify(current?.payload),
    ],
    queryFn: () =>
      documentsService.check(
        (current as { id: string }).id,
        (current as { payload: ExtractionPayload }).payload,
        { createNames: checkedNames, acceptedMatches: acceptedLines }
      ),
    enabled: !!current,
    placeholderData: (previous, query) =>
      query?.queryKey[1] === current?.id ? previous : undefined,
  })
  const issues = current ? (checkResult?.issues ?? []) : []
  const newNames = current ? (checkResult?.newNames ?? []) : []
  const matches = (current ? checkResult?.matches : undefined) ?? review?.matches ?? []
  const unchecked = !!reviewId && (checkFailed || !checkResult)
  const acceptedJump = (i: ReviewIssue) =>
    i.code === 'PRICE_FAR_FROM_USUAL' && i.line !== undefined && acceptedJumps[i.line] === i.message
  const reviewed = issues.map((i) => (acceptedJump(i) ? { ...i, severity: 'warning' as const } : i))
  const accepted = issues.flatMap((i) => (acceptedJump(i) && i.line !== undefined ? [i.line] : []))
  const blocking = reviewed.filter((i) => i.severity === 'error')
  const blockingAll = issues.filter(
    (i) => i.severity === 'error' && i.code !== 'RECIPE_COMPONENTS_UNCONFIRMED'
  )

  const { data: ingredients = [] } = useQuery({
    ...queries.ingredients(),
    enabled: !!reviewId,
  })

  const mapName = useMutation({
    mutationFn: (vars: { rawName: string; ingredientId: string }) =>
      documentsService.mapName(reviewId as string, vars.rawName, vars.ingredientId),
    onSuccess: (next, vars) => {
      qc.setQueryData(queries.document(reviewId ?? '').queryKey, next)
      if (draft?.kind === 'invoice') {
        const named = vars.rawName.trim().toLowerCase()
        const choosable = (i: number) => {
          const { ingredient, conflict } = matches[i] ?? {}
          return (
            !conflict || vars.ingredientId === conflict.id || vars.ingredientId === ingredient?.id
          )
        }
        setAcceptedMatches((now) => ({
          ...now,
          ...Object.fromEntries(
            draft.items.flatMap((line, i) =>
              line.rawName.trim().toLowerCase() === named && choosable(i)
                ? [[i, vars.ingredientId]]
                : []
            )
          ),
        }))
      }
      toast('success', 'Name mapped to the catalogue')
    },
    onError: (e) => toast('danger', serverMessage(e, 'Could not map the name')),
  })

  const [syncedFrom, setSyncedFrom] = useState<ExtractionPayload | null>(null)
  if (
    review &&
    (review.id !== syncedFor ||
      (differs(review.extraction ?? null, syncedFrom) && !differs(draft, syncedFrom)))
  ) {
    setSyncedFor(review.id)
    setSyncedFrom(review.extraction ?? null)
    setDraft(review.extraction ?? null)
    setConverting({})
    setWritten(unitsAsWritten(review.extraction ?? null))
    if (!opened.has(review.id)) setOpened(new Set([...opened, review.id]))
  }
  const unsavedReview = !!review && syncedFor === review.id && differs(draft, syncedFrom)

  const writtenUnitOf = (rawName: string) => {
    const spelled = rawName.trim().toLowerCase()
    if (draft?.kind === 'invoice') {
      const at = draft.items.findIndex((line) => line.rawName.trim().toLowerCase() === spelled)
      return at === -1 ? '' : (written[at] ?? draft.items[at].unit)
    }
    const lines =
      draft?.kind === 'recipe' ? [draft, ...(draft.subRecipes ?? [])].flatMap((r) => r.items) : []
    return lines.find((line) => line.rawName.trim().toLowerCase() === spelled)?.unit ?? ''
  }

  const editDraft = (next: ExtractionPayload) => {
    if (namedLines(next).length < namedLines(draft).length)
      setNewRows((rows) => rowsCarried(rows, next))
    setDraft(next)
  }

  const removeLine = (removed: number) => {
    if (draft?.kind !== 'invoice') return
    editDraft({ ...draft, items: draft.items.filter((_, j) => j !== removed) })
    setConverting((now) => withoutLine(now, removed))
    setAcceptedMatches((now) => withoutLine(now, removed))
    setAcceptedJumps((now) => withoutLine(now, removed))
    setWritten((now) => withoutLine(now, removed))
  }

  const showPart = (id: string | null) => {
    setReviewId(id)
    setDraft(null)
    setSyncedFor(null)
    setSyncedFrom(null)
    setNewRows({})
    setAcceptedJumps({})
    setConverting({})
    setWritten({})
  }

  const closeReview = () => {
    showPart(null)
    setAcceptedByPart({})
    setOpened(new Set())
  }

  const upload = useMutation({
    mutationFn: (files: File[]) => sendEach(files, type),
    onSuccess: (outcome) => {
      const said = uploadSentence(outcome)
      toast(said.tone, said.text)
      setRepeated(outcome.repeated)
      void invalidate('documents')
      if (outcome.sent > 0 && shown && shown !== type) setShown(type)
    },
    onError: (e) => toast('danger', serverMessage(e, 'Upload failed')),
  })

  const alsoWaiting =
    review && review.id === reviewId
      ? review.siblings.filter((d) => d.status === 'requires_review')
      : []
  const openedHere = alsoWaiting.filter((d) => opened.has(d.id))
  const fileOf = (id: string) =>
    (review?.id === id ? review.file : undefined) ??
    alsoWaiting.find((d) => d.id === id)?.file ??
    rows.find((d) => d.id === id)?.file ??
    id

  const confirm = useMutation({
    mutationFn: ({
      id,
      payload,
      accepted,
    }: {
      id: string
      payload: ExtractionPayload
      accepted: number[]
    }) =>
      documentsService.confirm(id, payload, {
        createNames: createNamesOf(newRows, payload),
        acceptedPriceJumps: accepted,
        acceptedMatches: acceptedLines,
      }),
    onSuccess: (result) => {
      const said = confirmSentence(result)
      toast(said.tone, said.text)
      closeReview()
      void invalidate('confirmed')
    },
    onError: (e) => toast('danger', serverMessage(e, 'Could not apply the extracted values')),
  })

  const confirmAll = useMutation({
    mutationFn: async ({ id, payload }: { id: string; payload: ExtractionPayload }) =>
      (
        await documentsService.confirmMany(
          [id, ...openedHere.map((d) => d.id)],
          createNamesOf(newRows, payload),
          { id, payload, acceptedMatches: acceptedLines },
          openedHere.flatMap((d) =>
            acceptedByPart[d.id]
              ? [{ id: d.id, acceptedMatches: acceptedLinesOf(acceptedByPart[d.id]) }]
              : []
          )
        )
      ).results,
    onSuccess: (results) => {
      const failed = results.filter((r) => r.error).map((r) => ({ ...r, file: fileOf(r.id) }))
      toast(
        failed.length ? 'info' : 'success',
        `${results.length - failed.length} of ${results.length} confirmed`
      )
      setNotConfirmed(failed)
      closeReview()
    },
    onError: (e) => toast('danger', serverMessage(e, 'Could not apply the extracted values')),
    onSettled: () => {
      void invalidate('confirmed')
    },
  })

  const retry = useMutation({
    mutationFn: (id: string) => documentsService.retry(id),
    onSuccess: () => {
      toast('info', 'Re-queued for processing')
      void invalidate('documents')
    },
    onError: (e) => toast('danger', serverMessage(e, 'Could not re-queue the document')),
  })

  const readAgain = useMutation({
    mutationFn: (id: string) => documentsService.readAgain(id),
    onSuccess: () => {
      toast('info', 'The document is being read again')
      void invalidate('documents')
    },
    onError: (e) => toast('danger', serverMessage(e, 'Could not read the document again')),
  })

  const actionsOf = (d: DocumentJob) => (
    <>
      {d.status === 'requires_review' && (
        <Button size="sm" onClick={() => setReviewId(d.id)}>
          Review
        </Button>
      )}
      {d.status === 'requires_review' && d.reusedFrom && (
        <Button
          variant="secondary"
          size="sm"
          className="ml-1.5"
          onClick={() => readAgain.mutate(d.id)}
          disabled={readAgain.isPending}
        >
          Read again
        </Button>
      )}
      {d.status === 'failed' && !d.part && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => retry.mutate(d.id)}
          disabled={retry.isPending}
        >
          Retry
        </Button>
      )}
      {d.status !== 'confirmed' && d.status !== 'partially_processed' && (
        <Button variant="ghost" size="sm" className="ml-1.5" onClick={() => setPendingDelete(d)}>
          Delete
        </Button>
      )}
    </>
  )

  const remove = useMutation({
    mutationFn: (id: string) => documentsService.remove(id),
    onSuccess: () => {
      toast('success', 'Document deleted')
      setPendingDelete(null)
      void invalidate('documents')
    },
    onError: (e) => toast('danger', serverMessage(e, 'Could not delete the document')),
  })

  return (
    <>
      <PageHeader title="Documents" subtitle="Invoices, recipes, menus and sales files" />

      <div className="mb-6 grid gap-3 sm:grid-cols-[200px_1fr]">
        <SelectField
          label="Document type"
          options={TYPE_OPTIONS}
          value={type}
          onChange={(e) => setType(e.target.value as DocumentType)}
        />
        <UploadZone
          formats={DOCUMENT_FORMATS}
          onFiles={(f) => f.length > 0 && upload.mutate(f)}
          disabled={!place.open}
          disabledHint={place.hint}
        />
      </div>

      {repeated.length > 0 && (
        <section
          aria-label="Files uploaded before"
          className="mb-4 flex flex-wrap items-start justify-between gap-2 rounded-lg border border-warning-600 bg-warning-50 px-3 py-2 text-sm text-warning-800 dark:bg-warning-900/20 dark:text-warning-100"
        >
          <div className="min-w-0 space-y-1">
            {repeated.map((r) => (
              <p key={r.file} className="break-words">
                {repeatedSentence(r)}
              </p>
            ))}
          </div>
          <Button variant="ghost" size="sm" onClick={() => setRepeated([])}>
            Dismiss
          </Button>
        </section>
      )}

      <div className="mb-3 flex justify-end">
        <SelectField
          label="Show"
          placeholder="All types"
          options={TYPE_OPTIONS}
          value={shown}
          onChange={(e) => setShown(isDocumentType(e.target.value) ? e.target.value : '')}
          className="w-44"
        />
      </div>

      <Table pinActions>
        <THead>
          <TR>
            <TH>File</TH>
            <TH>Type</TH>
            <TH>Uploaded</TH>
            <TH>Status</TH>
            <TH className="text-right max-md:hidden">Actions</TH>
          </TR>
        </THead>
        <TBody>
          {isLoading && <TableEmpty colSpan={5}>Loading documents…</TableEmpty>}
          {pageFailed && (
            <QueryErrorRow
              colSpan={5}
              title="The documents could not be loaded."
              error={pageError}
              onRetry={refetchPage}
            />
          )}
          {!isLoading && !pageFailed && rows.length === 0 && (
            <TableEmpty colSpan={5}>
              {shown ? 'No documents of this type.' : 'No documents uploaded yet.'}
            </TableEmpty>
          )}
          {!isLoading &&
            rows.map((d) => (
              <TR key={d.id}>
                <TD className="max-w-64">
                  <FileCell name={d.file} />
                  {d.part && (
                    <p className="text-xs text-text-muted">
                      part {d.part.index} of {d.part.of}
                    </p>
                  )}
                  <div className="mt-2 flex flex-wrap items-center md:hidden">{actionsOf(d)}</div>
                </TD>
                <TD>
                  <Badge>{d.type}</Badge>
                </TD>
                <TD className="whitespace-nowrap text-text-muted">{formatDate(d.uploadedAt)}</TD>
                <TD>
                  <StatusBadge status={d.status} />
                  {d.status === 'failed' && d.error && (
                    <p
                      data-testid="document-error"
                      title={d.error}
                      className="mt-1 line-clamp-2 max-w-64 text-xs text-danger-700 dark:text-danger-100"
                    >
                      {d.error}
                    </p>
                  )}
                  {d.status === 'requires_review' && d.reusedFrom && (
                    <p className="mt-1 text-xs text-text-muted">
                      Its reading is reused from an earlier upload of this file
                    </p>
                  )}
                  {d.status === 'processing' && (
                    <Progress
                      indeterminate
                      tone="info"
                      size="sm"
                      label={`Processing ${d.file}`}
                      className="mt-1.5 w-24"
                    />
                  )}
                </TD>
                <TD className="text-right max-md:hidden">{actionsOf(d)}</TD>
              </TR>
            ))}
        </TBody>
      </Table>
      <Pager page={page?.pagination} onOffset={setOffset} label="Document pages" />

      <Modal
        open={!!reviewId}
        onClose={closeReview}
        title={`Review extracted data: ${review?.file ?? ''}`}
        dirty={unsavedReview}
        size="xl"
        footer={
          <>
            <ModalCancel onClick={closeReview} />
            {alsoWaiting.length > 0 && (
              <Button
                variant="secondary"
                onClick={() =>
                  reviewId && draft && confirmAll.mutate({ id: reviewId, payload: draft })
                }
                disabled={
                  !draft ||
                  confirmAll.isPending ||
                  confirm.isPending ||
                  unchecked ||
                  blockingAll.length > 0 ||
                  halfConverted
                }
              >
                Confirm {openedHere.length + 1} opened of {alsoWaiting.length + 1}
              </Button>
            )}
            <Button
              onClick={() =>
                reviewId && draft && confirm.mutate({ id: reviewId, payload: draft, accepted })
              }
              disabled={
                !draft ||
                confirm.isPending ||
                confirmAll.isPending ||
                unchecked ||
                blocking.length > 0 ||
                halfConverted
              }
            >
              Confirm &amp; Apply
            </Button>
          </>
        }
      >
        {!reviewId ? null : draft ? (
          <div className="space-y-3 max-md:[&_input]:text-base max-md:[&_select]:text-base max-md:[&_textarea]:text-base">
            <p className="text-sm text-text-muted">
              Check the extracted values and correct them if needed. Nothing is written until you
              confirm. On confirm, an invoice updates ingredient prices and receives stock, a sales
              file records the sale, and a recipe or menu file becomes a recipe or a dish.
            </p>
            {review?.reading && (
              <p data-testid="model-reading" className="text-xs text-text-muted">
                {describeReading(review.reading)}
              </p>
            )}
            {checkFailed && !checking ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger-600 bg-danger-50 px-3 py-2 text-sm text-danger-800 dark:bg-danger-900/20 dark:text-danger-100"
              >
                <p>
                  These values could not be checked, so what would stop a confirm is not shown.
                  Check again before confirming.
                </p>
                <Button size="sm" variant="secondary" onClick={() => void checkAgain()}>
                  Check again
                </Button>
              </div>
            ) : (
              <ReviewSummary issues={reviewed} checking={checking || !current} />
            )}
            <ExtractionEditor
              documentId={review?.id}
              payload={draft}
              onChange={editDraft}
              onRemoveLine={removeLine}
              issues={reviewed}
              written={written}
              converting={converting}
              onConverting={setConverting}
              accepted={acceptedJumps}
              matches={matches}
              acceptedMatches={acceptedMatches}
              onAcceptMatch={(line, ingredientId) =>
                setAcceptedMatches((now) => ({
                  ...Object.fromEntries(
                    Object.entries(now).filter(([held]) => Number(held) !== line)
                  ),
                  ...(ingredientId === null ? {} : { [line]: ingredientId }),
                }))
              }
              onAccept={(line, message) =>
                setAcceptedJumps((now) => ({
                  ...Object.fromEntries(
                    Object.entries(now).filter(([held]) => Number(held) !== line)
                  ),
                  ...(message === null ? {} : { [line]: message }),
                }))
              }
            />
            {review && (
              <PriceJumps jumps={review.priceJumps ?? []} read={review.extraction} draft={draft} />
            )}
            {review && review.unresolved.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-sm font-semibold">Names that reach no ingredient</h3>
                <p className="text-[13px] text-text-muted">
                  {draft.kind === 'recipe'
                    ? 'Map a name the catalogue already holds under another wording. A name left unmapped is added as a new ingredient when the recipe is confirmed, and a line marked optional, to taste or to garnish with no quantity is left out.'
                    : 'A line whose name means nothing here is recorded on the invoice but moves no stock. On an invoice, the name is remembered for the vendor that wrote it.'}
                </p>
                <Table>
                  <THead>
                    <TR>
                      <TH>Name on the document</TH>
                      <TH>Reads as</TH>
                    </TR>
                  </THead>
                  <TBody>
                    {review.unresolved.map((u) => (
                      <TR key={u.rawName}>
                        <TD className="font-medium">{u.rawName}</TD>
                        <TD>
                          <SelectField
                            label="Reads as"
                            hideLabel
                            searchable
                            value=""
                            disabled={mapName.isPending}
                            onChange={(e) =>
                              e.target.value &&
                              mapName.mutate({ rawName: u.rawName, ingredientId: e.target.value })
                            }
                            options={[
                              { value: '', label: 'Not mapped' },
                              ...ingredientChoices(ingredients),
                            ]}
                          />
                          {can('staff') && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="mt-1"
                              aria-label={`New ingredient for ${u.rawName}`}
                              disabled={mapName.isPending}
                              onClick={() => setNaming(u.rawName)}
                            >
                              + New ingredient
                            </Button>
                          )}
                        </TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              </section>
            )}
            {review && draft.kind === 'recipe' && (
              <FileUnits documentId={review.id} stamp={reviewRead} />
            )}
            {review && draft.kind === 'invoice' && (
              <MissingConversions documentId={review.id} missing={review.unconverted ?? []} />
            )}
            <NewIngredients
              documentId={review?.id}
              names={newNames}
              rows={newRows}
              onRows={setNewRows}
              payload={draft}
              onPayload={editDraft}
            />
            {alsoWaiting.length > 0 && (
              <section aria-label="Other parts of this file" className="space-y-2">
                <p className="text-[13px] text-text-muted">
                  This file holds {alsoWaiting.length + 1} documents waiting for review, and{' '}
                  {openedHere.length + 1} of them {openedHere.length === 0 ? 'was' : 'were'} opened
                  here. Confirm applies this one as edited here and the other opened ones as they
                  were extracted; the parts you have not opened stay in review. The ones that cannot
                  be confirmed stay here with the reason.
                </p>
                <div className="flex flex-wrap gap-2">
                  {alsoWaiting.map((d) => (
                    <Button
                      key={d.id}
                      variant="secondary"
                      size="sm"
                      className="h-auto min-h-9 max-w-full py-1.5 text-left break-all max-md:min-h-11"
                      disabled={unsavedReview || confirm.isPending || confirmAll.isPending}
                      onClick={() => showPart(d.id)}
                    >
                      Open {d.file}
                    </Button>
                  ))}
                </div>
                {unsavedReview && (
                  <p className="text-[13px] text-text-muted">
                    The edits made here are applied only by confirming this part, so confirm it
                    before opening another part of the file.
                  </p>
                )}
              </section>
            )}
          </div>
        ) : (
          <p className="text-sm text-text-muted">Loading extracted values…</p>
        )}
      </Modal>

      <Modal
        open={notConfirmed.length > 0}
        onClose={() => setNotConfirmed([])}
        title={`${notConfirmed.length} not confirmed`}
        size="lg"
        footer={
          <Button variant="secondary" onClick={() => setNotConfirmed([])}>
            Close
          </Button>
        }
      >
        <p className="mb-3 text-sm text-text-muted">
          These stay waiting for review. Open each one to correct it, or map its names first.
        </p>
        <Table>
          <THead>
            <TR>
              <TH>Document</TH>
              <TH>Why</TH>
            </TR>
          </THead>
          <TBody>
            {notConfirmed.map((r, i) => (
              <TR key={`${r.id}-${i}`}>
                <TD className="font-medium">{r.file}</TD>
                <TD className="text-text-muted">{r.error}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </Modal>

      <NewIngredientDialog
        key={naming ?? ''}
        open={naming !== null}
        name={naming ?? ''}
        unit={stockUnitFor(units, writtenUnitOf(naming ?? ''))}
        onClose={() => setNaming(null)}
        onCreated={(made) => naming && mapName.mutate({ rawName: naming, ingredientId: made.id })}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && remove.mutate(pendingDelete.id)}
        title={`Delete ${pendingDelete?.file ?? 'document'}?`}
        busy={remove.isPending}
      >
        The file and everything extracted from it are removed. Nothing it has already applied is
        undone. This cannot be undone.
      </ConfirmDialog>
    </>
  )
}

export default function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const { type } = use(searchParams)
  return (
    <RequireRole minRole="staff">
      <DocumentsPage only={isDocumentType(type) ? type : null} />
    </RequireRole>
  )
}
