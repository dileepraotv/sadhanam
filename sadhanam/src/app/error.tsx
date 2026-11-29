'use client'

/**
 * App-wide error boundary.
 *
 * Catches any uncaught exception thrown while rendering a server or client
 * component in this route segment (and below) instead of letting Next.js
 * fall back to its generic, unbranded error screen. Most of the failures
 * this catches are transient — a brief Supabase statement timeout or a
 * dropped connection during a busy moment with several admins scoring at
 * once — so the priority is giving the user an obvious, one-click way to
 * recover (Try again) rather than a dead end.
 */

import { useEffect } from 'react'
import { RefreshCw, Home, AlertTriangle } from 'lucide-react'
import Link from 'next/link'

export default function ErrorBoundary({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    // eslint-disable-next-line no-console
    console.error('[ErrorBoundary]', error)
  }, [error])

  return (
    <div className="min-h-[60vh] flex items-center justify-center px-4">
      <div className="max-w-md w-full text-center flex flex-col items-center gap-4">
        <div className="h-14 w-14 rounded-full bg-amber-100 dark:bg-amber-900/30 flex items-center justify-center">
          <AlertTriangle className="h-7 w-7 text-amber-500" />
        </div>
        <h1 className="text-xl font-bold text-foreground">Something went wrong</h1>
        <p className="text-sm text-muted-foreground">
          This usually clears up on its own — often a brief hiccup talking to the database.
          Give it another try.
        </p>
        <div className="flex items-center gap-3 mt-2">
          <button
            onClick={() => reset()}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl font-semibold text-sm bg-primary text-primary-foreground hover:opacity-90 transition-opacity"
          >
            <RefreshCw className="h-4 w-4" />
            Try again
          </button>
          <Link
            href="/"
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl font-semibold text-sm border-2 border-border hover:bg-muted transition-colors"
          >
            <Home className="h-4 w-4" />
            Go home
          </Link>
        </div>
      </div>
    </div>
  )
}
