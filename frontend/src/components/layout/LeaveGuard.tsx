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
import { useRouter } from 'next/navigation'
import { LeavePrompt } from '@/components/ui'

const HELD = 'nexus.unsaved'

type Leaving = { href: string } | { back: true }

const Guard = createContext<{
  guarding: boolean
  report: (change: number) => void
  ask: (href: string) => void
  leave: (href: string) => void
}>({ guarding: false, report: () => {}, ask: () => {}, leave: () => {} })

const isHeld = () => window.history.state?.[HELD] === true

export function LeaveGuardProvider({ children }: { children: ReactNode }) {
  const router = useRouter()
  const [reported, setReported] = useState(0)
  const [pending, setPending] = useState<Leaving | null>(null)
  const leaving = useRef(false)
  const heldAt = useRef('')
  const guarding = reported > 0
  if (!guarding && pending) setPending(null)
  const report = useCallback((change: number) => setReported((n) => n + change), [])

  const hold = useCallback(() => {
    leaving.current = false
    window.history.pushState({ ...window.history.state, [HELD]: true }, '')
  }, [])

  const unhold = useCallback(() => {
    if (!leaving.current && isHeld()) window.history.back()
  }, [])

  const leave = useCallback(
    (href: string) => {
      leaving.current = true
      if (isHeld()) router.replace(href)
      else router.push(href)
    },
    [router]
  )

  const ask = useCallback(
    (href: string) => (guarding ? setPending({ href }) : router.push(href)),
    [guarding, router]
  )

  useEffect(() => {
    if (!guarding) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    const back = () => {
      if (isHeld() || window.location.href !== heldAt.current) return
      hold()
      setPending({ back: true })
    }
    heldAt.current = window.location.href
    if (!isHeld()) hold()
    window.addEventListener('beforeunload', warn)
    window.addEventListener('popstate', back)
    return () => {
      window.removeEventListener('beforeunload', warn)
      window.removeEventListener('popstate', back)
      unhold()
    }
  }, [guarding, hold, unhold])

  const stay = () => setPending(null)
  const proceed = () => {
    if (!pending) return
    setPending(null)
    if ('href' in pending) {
      leave(pending.href)
      return
    }
    leaving.current = true
    window.history.go(-2)
  }

  return (
    <Guard.Provider value={{ guarding, report, ask, leave }}>
      {children}
      <LeavePrompt open={pending !== null} onStay={stay} onLeave={proceed} />
    </Guard.Provider>
  )
}

export function useUnsavedPage(dirty: boolean) {
  const { report } = useContext(Guard)
  useLayoutEffect(() => {
    if (!dirty) return
    report(1)
    return () => report(-1)
  }, [dirty, report])
}

export function useLeaveGuard() {
  const { guarding, ask, leave } = useContext(Guard)
  return {
    push: ask,
    leave,
    guard: (href: string) => (e: { preventDefault: () => void }) => {
      if (!guarding) return
      e.preventDefault()
      ask(href)
    },
  }
}
