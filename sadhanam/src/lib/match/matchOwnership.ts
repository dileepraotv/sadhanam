/**
 * Ownership check for match-scoring actions — defense in depth on top of RLS.
 *
 * RLS already enforces that only the tournament's owner can write to its
 * matches/games rows; this is a second, app-level line of defense so that a
 * future RLS policy change or a new SECURITY DEFINER function doesn't
 * silently become the *only* thing standing between one admin's tournament
 * and another's. (Today there's a single shared admin login, so this does
 * not separate different people from each other in practice — its value is
 * purely in not relying on RLS as the sole enforcement point.)
 *
 * Pulled out of matches.ts (a 'use server' file, where every export must be
 * an async function) into its own plain module so it can be unit tested
 * directly as a synchronous pure function.
 */
export function assertMatchOwner(
  match: { tournament: unknown },
  userId: string,
): string | null {
  const t = match.tournament as { created_by?: string | null } | null
  if (t?.created_by && t.created_by !== userId) {
    // Given the current single-shared-admin-login setup this should never
    // legitimately happen — log it so an actual occurrence (stale session,
    // a real unauthorized attempt, a future multi-admin setup) is visible
    // in server logs instead of just a generic error shown to one user.
    console.error('[match-ownership] blocked a mutation from a non-owning user', {
      attemptedByUserId: userId, tournamentOwnerId: t.created_by,
    })
    return 'Not authorized to modify this match.'
  }
  return null
}
