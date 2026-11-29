'use client'

/**
 * Root-layout-level error boundary.
 *
 * `error.tsx` can't catch exceptions thrown in the root layout itself —
 * Next.js requires this separate `global-error.tsx`, which must render its
 * own <html>/<body> since the root layout is what failed. Kept minimal and
 * dependency-free on purpose (no shared layout/header — they might be what
 * broke) with the same "Try again" recovery affordance as error.tsx.
 */

import { useEffect } from 'react'

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    // eslint-disable-next-line no-console
    console.error('[GlobalErrorBoundary]', error)
  }, [error])

  return (
    <html>
      <body style={{ fontFamily: 'system-ui, sans-serif' }}>
        <div style={{
          minHeight: '100vh', display: 'flex', alignItems: 'center',
          justifyContent: 'center', padding: '1rem',
        }}>
          <div style={{ maxWidth: 420, textAlign: 'center' }}>
            <h1 style={{ fontSize: '1.25rem', fontWeight: 700, marginBottom: 8 }}>
              Something went wrong
            </h1>
            <p style={{ fontSize: '0.875rem', color: '#666', marginBottom: 20 }}>
              This usually clears up on its own. Give it another try.
            </p>
            <button
              onClick={() => reset()}
              style={{
                padding: '0.5rem 1.25rem', borderRadius: 10, fontWeight: 600,
                fontSize: '0.875rem', background: '#f97316', color: '#fff',
                border: 'none', cursor: 'pointer',
              }}
            >
              Try again
            </button>
          </div>
        </div>
      </body>
    </html>
  )
}
