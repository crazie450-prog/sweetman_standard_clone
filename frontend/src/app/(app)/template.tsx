'use client'

import { useEffect, useState, type ReactNode } from 'react'

// Set once the first page has hydrated. The page that a full load opens is painted as it arrives;
// the fade-in plays only when moving between pages inside the app. A fade on the first page held
// the content at zero opacity for its duration and pushed the largest paint back.
let hydrated = false

export default function AppTemplate({ children }: { children: ReactNode }) {
  const [enter] = useState(() => hydrated)
  useEffect(() => {
    hydrated = true
  }, [])
  return <div className={enter ? 'page-enter' : undefined}>{children}</div>
}
