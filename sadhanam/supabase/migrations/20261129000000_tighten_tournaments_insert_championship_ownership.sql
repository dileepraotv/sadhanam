-- Close a cross-tenant IDOR: the previous INSERT policy on public.tournaments
-- only checked that the caller was *some* authenticated user. It did not
-- verify that a tournament being created under a championship_id actually
-- belongs to that caller, nor that created_by matches the caller. Combined
-- with championship ids being visible in public URLs, this allowed any
-- authenticated user to insert an event row under a championship they don't
-- own. App-layer fix: createEvent() in src/lib/actions/championships.ts now
-- also verifies championship ownership before inserting. This migration adds
-- the same check as a second, DB-level line of defense.
--
-- NOTE: this is the first migration file checked into the repo. The RLS
-- policy consolidation applied earlier (single owner-or-published SELECT
-- policy per table, scoped INSERT/UPDATE/DELETE policies via tournaments.
-- created_by) was applied directly against the live project and has no
-- corresponding migration file — the live schema is currently ahead of
-- what's in version control for that change. Treat this file as the
-- starting point for keeping schema changes tracked going forward, not as
-- a complete historical record.

DROP POLICY IF EXISTS "Authenticated users can create tournaments" ON public.tournaments;

CREATE POLICY "Authenticated users can create tournaments"
ON public.tournaments
FOR INSERT
TO authenticated
WITH CHECK (
  (select auth.role()) = 'authenticated'
  AND created_by = (select auth.uid())
  AND (
    championship_id IS NULL
    OR EXISTS (
      SELECT 1 FROM public.championships c
      WHERE c.id = tournaments.championship_id
        AND c.created_by = (select auth.uid())
    )
  )
);
