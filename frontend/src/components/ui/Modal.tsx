'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils/cn'
import { Button, IconButton } from './Button'

const ModalClose = createContext<(() => void) | null>(null)
const ModalDirty = createContext<((change: number) => void) | null>(null)

export function useModalClose(fallback: () => void) {
  return useContext(ModalClose) ?? fallback
}

export function useModalDirty(dirty: boolean) {
  const report = useContext(ModalDirty)
  useLayoutEffect(() => {
    if (!dirty || !report) return
    report(1)
    return () => report(-1)
  }, [dirty, report])
}

export function useUnsaved(open: boolean, value: unknown): boolean {
  const now = JSON.stringify(value)
  const [start, setStart] = useState({ open: false, at: '' })
  if (open !== start.open) setStart({ open, at: now })
  return open && start.open && now !== start.at
}

export function ModalCancel({
  onClick,
  children = 'Cancel',
  disabled,
}: {
  onClick: () => void
  children?: ReactNode
  disabled?: boolean
}) {
  const close = useModalClose(onClick)
  return (
    <Button variant="secondary" onClick={close} disabled={disabled}>
      {children}
    </Button>
  )
}

export function LeavePrompt({
  open,
  onStay,
  onLeave,
}: {
  open: boolean
  onStay: () => void
  onLeave: () => void
}) {
  return (
    <Modal
      open={open}
      onClose={onStay}
      title="Are you sure you want to leave this page?"
      size="sm"
      footer={
        <>
          <Button variant="secondary" onClick={onStay}>
            Stay
          </Button>
          <Button variant="danger" onClick={onLeave}>
            Leave
          </Button>
        </>
      }
    >
      <p className="text-sm text-text-muted">
        Hey there! It looks like you&apos;re in the middle of writing something and you haven&apos;t
        saved all of your content.
      </p>
    </Modal>
  )
}

export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  size = 'md',
  dirty = false,
}: {
  open: boolean
  onClose: () => void
  title: string
  children: ReactNode
  footer?: ReactNode
  size?: 'sm' | 'md' | 'lg' | 'xl'
  dirty?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [asking, setAsking] = useState(false)
  const [reported, setReported] = useState(0)
  const report = useCallback((change: number) => setReported((n) => n + change), [])
  const guarding = open && (dirty || reported > 0)
  if (!open && asking) setAsking(false)

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    if (!open && dialog.open) dialog.close()
  }, [open])

  useEffect(() => {
    if (!guarding) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [guarding])

  const request = () => (guarding ? setAsking(true) : onClose())
  const leave = () => {
    setAsking(false)
    onClose()
  }

  const sizes = { sm: 'max-w-sm', md: 'max-w-lg', lg: 'max-w-2xl', xl: 'max-w-4xl' }

  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        if (e.target !== ref.current || !guarding) return
        e.preventDefault()
        setAsking(true)
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !ref.current?.contains(e.target as Node)) return
        e.preventDefault()
        e.stopPropagation()
        request()
      }}
      onClose={(e) => {
        if (e.target === ref.current && !ref.current.open && open) onClose()
      }}
      onClick={(e) => {
        if (e.target === ref.current) request()
      }}
      className={cn(
        'modal-in m-auto max-h-[85%] w-[calc(100vw-2rem)] overflow-hidden rounded-2xl border border-border bg-surface p-0 text-text shadow-xl',
        'open:flex open:flex-col',
        'backdrop:bg-black/40 backdrop:backdrop-blur-[2px]',
        sizes[size]
      )}
    >
      <ModalDirty.Provider value={report}>
        <ModalClose.Provider value={request}>
          <div className="flex shrink-0 items-center justify-between border-b border-border px-5 py-4">
            <h2 className="text-[17px] font-semibold">{title}</h2>
            <IconButton aria-label="Close" onClick={request} className="-mr-2 size-8">
              <svg viewBox="0 0 20 20" fill="currentColor" className="size-5" aria-hidden>
                <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
              </svg>
            </IconButton>
          </div>
          <div className="min-h-0 flex-auto overflow-y-auto px-5 py-4">{children}</div>
          {footer && (
            <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border bg-surface-subtle px-5 py-3.5">
              {footer}
            </div>
          )}
        </ModalClose.Provider>
      </ModalDirty.Provider>
      {guarding &&
        createPortal(
          <LeavePrompt open={asking} onStay={() => setAsking(false)} onLeave={leave} />,
          document.body
        )}
    </dialog>
  )
}
