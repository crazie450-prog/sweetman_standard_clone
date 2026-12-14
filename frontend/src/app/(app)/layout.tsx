import type { ReactNode } from 'react'
import { AppShell } from '@/components/layout/AppShell'
import { LeaveGuardProvider } from '@/components/layout/LeaveGuard'
import { ToastProvider } from '@/components/ui'

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <LeaveGuardProvider>
        <AppShell>{children}</AppShell>
      </LeaveGuardProvider>
    </ToastProvider>
  )
}
