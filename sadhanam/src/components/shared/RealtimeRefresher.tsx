'use client'

/**
 * RealtimeRefresher
 *
 * Subscribes to Supabase Realtime on the `matches` table and calls
 * router.refresh() whenever any match status changes. This triggers
 * Next.js to re-fetch server component data (live section, scores, etc.)
 * without a full page reload.
 *
 * Drop this anywhere on a page that needs live updates.
 * When `pollIntervalMs` is also provided, falls back to polling as a safety net.
 *
 * `hasLive` scales the polling fallback: the realtime subscription stays on
 * regardless (so a brand-new live match is still picked up promptly), but
 * when nothing is currently live there is nothing urgent to catch, so the
 * poll backs off to `idlePollIntervalMs` instead of polling every tab every
 * `pollIntervalMs` regardless of whether anything could possibly have
 * changed. This matches the same "don't needlessly re-run a full query per
 * viewer" fix already applied to the per-tournament realtime hook.
 */

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'

interface Props {
  /** Refresh interval while something is live. Default 20s. */
  pollIntervalMs?: number
  /** Refresh interval when nothing is live — a much longer safety net. Default 90s. */
  idlePollIntervalMs?: number
  /** Whether there are currently live matches (drives which poll interval is used). */
  hasLive?: boolean
}

export function RealtimeRefresher({ pollIntervalMs = 20_000, idlePollIntervalMs = 90_000, hasLive = true }: Props) {
  const router = useRouter()

  useEffect(() => {
    // ── Supabase Realtime subscription ────────────────────────────────────────
    const supabase = createClient()

    const channel = supabase
      .channel('live-matches-home')
      .on(
        'postgres_changes',
        {
          event:  '*',          // INSERT, UPDATE, DELETE
          schema: 'public',
          table:  'matches',
        },
        () => {
          // Any match change → re-run server data fetch
          router.refresh()
        },
      )
      .subscribe()

    // ── Polling fallback (runs regardless of WS support) ──────────────────────
    // Shorter interval while something is live (users are actively watching
    // scores update); much longer when idle, since the realtime subscription
    // above already catches the common case of a match going live.
    const interval = setInterval(() => {
      router.refresh()
    }, hasLive ? pollIntervalMs : idlePollIntervalMs)

    return () => {
      supabase.removeChannel(channel)
      clearInterval(interval)
    }
  }, [router, pollIntervalMs, idlePollIntervalMs, hasLive])

  // Render nothing — purely a side-effect component
  return null
}
