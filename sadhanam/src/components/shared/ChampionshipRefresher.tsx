'use client'

/**
 * ChampionshipRefresher
 *
 * Watches the `tournaments` table for INSERT/UPDATE/DELETE and calls
 * router.refresh() so the server-rendered championship page picks up
 * new events without requiring a manual browser refresh.
 *
 * The realtime subscription is already scoped to this championship_id, so
 * it reliably catches real changes. The polling fallback only exists as a
 * safety net for dropped websocket events, so it can run much less often
 * than the realtime path without any loss of responsiveness in the common
 * case — matching the same fix applied to RealtimeRefresher on the homepage.
 */

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'

interface Props {
  championshipId: string
  /** Safety-net poll interval for dropped realtime events. Default 90s. */
  pollIntervalMs?: number
}

export function ChampionshipRefresher({ championshipId, pollIntervalMs = 90_000 }: Props) {
  const router = useRouter()

  useEffect(() => {
    const supabase = createClient()

    const channel = supabase
      .channel(`champ-events-${championshipId}`)
      .on(
        'postgres_changes',
        {
          event:  '*',
          schema: 'public',
          table:  'tournaments',
          filter: `championship_id=eq.${championshipId}`,
        },
        () => router.refresh(),
      )
      .subscribe()

    // Polling fallback — safety net only, the realtime subscription above
    // handles the common case.
    const interval = setInterval(() => router.refresh(), pollIntervalMs)

    return () => {
      supabase.removeChannel(channel)
      clearInterval(interval)
    }
  }, [router, championshipId, pollIntervalMs])

  return null
}
