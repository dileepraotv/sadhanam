/**
 * Unit tests for propagateMatchCompletion's bracket-advance guard.
 *
 * Regression coverage for: multiple duplicated call sites (saveGameScore,
 * bulkSaveGameScores, declareMatchWinner, saveChessResult, saveCarromBoard)
 * used to blindly overwrite a downstream match's player slot with no check
 * for whether that slot had already been filled by something else (e.g. a
 * manual "Replace Player" correction) AND that downstream match had already
 * started being played. A retried/edited save could silently clobber that
 * correction with no error shown to anyone.
 *
 * These tests exercise propagateMatchCompletion directly with a minimal fake
 * Supabase client, rather than mocking the whole scoring pipeline, so the
 * invariant is covered independently of score-validation/format logic.
 */
import { propagateMatchCompletion } from '@/lib/actions/matches'
import { assertMatchOwner } from '@/lib/match/matchOwnership'
import type { createClient } from '@/lib/supabase/server'

type DestMatch = {
  id: string
  status: string
  player1_id: string | null
  player2_id: string | null
}

type UpdateCall = { table: string; values: Record<string, unknown>; id: string }

/** Minimal fake Supabase client supporting only the calls propagateMatchCompletion makes. */
function makeFakeSupabase(destMatchesById: Record<string, DestMatch>) {
  const updateCalls: UpdateCall[] = []

  const fake = {
    from(table: string) {
      return {
        select() {
          return {
            eq(_col: string, id: string) {
              return {
                single: async () => ({ data: destMatchesById[id] ?? null, error: null }),
              }
            },
          }
        },
        update(values: Record<string, unknown>) {
          return {
            eq: async (_col: string, id: string) => {
              updateCalls.push({ table, values, id })
              return { error: null }
            },
          }
        },
      }
    },
  }

  return { fake: fake as unknown as ReturnType<typeof createClient>, updateCalls }
}

const baseMatch = {
  tournament_id: 't1',
  next_match_id: 'next-1',
  next_slot: 1 as const,
  match_kind: 'knockout',
  round_name: 'Round 1',
  bracket_side: null as string | null,
  loser_next_match_id: null as string | null,
  loser_next_slot: null as number | null,
  player1_id: 'winnerA',
  player2_id: 'loserB',
}

describe('propagateMatchCompletion — downstream slot guard', () => {
  it('fills an empty destination slot (normal case, unchanged behavior)', async () => {
    const { fake, updateCalls } = makeFakeSupabase({
      'next-1': { id: 'next-1', status: 'pending', player1_id: null, player2_id: null },
    })

    const result = await propagateMatchCompletion(fake, 'm1', baseMatch, 'winnerA')

    expect(result.error).toBeUndefined()
    expect(updateCalls).toContainEqual({ table: 'matches', values: { player1_id: 'winnerA' }, id: 'next-1' })
  })

  it('allows an idempotent re-write of the same winner into an already-filled slot', async () => {
    const { fake, updateCalls } = makeFakeSupabase({
      'next-1': { id: 'next-1', status: 'pending', player1_id: 'winnerA', player2_id: null },
    })

    const result = await propagateMatchCompletion(fake, 'm1', baseMatch, 'winnerA')

    expect(result.error).toBeUndefined()
    expect(updateCalls).toContainEqual({ table: 'matches', values: { player1_id: 'winnerA' }, id: 'next-1' })
  })

  it('allows overwriting a different player when the destination match has not started yet (pre-play correction)', async () => {
    const { fake, updateCalls } = makeFakeSupabase({
      'next-1': { id: 'next-1', status: 'pending', player1_id: 'someoneElse', player2_id: null },
    })

    const result = await propagateMatchCompletion(fake, 'm1', baseMatch, 'winnerA')

    expect(result.error).toBeUndefined()
    expect(updateCalls).toContainEqual({ table: 'matches', values: { player1_id: 'winnerA' }, id: 'next-1' })
  })

  it('refuses to clobber a destination slot holding a different player once that match is live', async () => {
    const { fake, updateCalls } = makeFakeSupabase({
      'next-1': { id: 'next-1', status: 'live', player1_id: 'someoneElse', player2_id: null },
    })

    const result = await propagateMatchCompletion(fake, 'm1', baseMatch, 'winnerA')

    expect(result.error).toBeDefined()
    expect(updateCalls.find(c => c.id === 'next-1')).toBeUndefined()
  })

  it('refuses to clobber a destination slot holding a different player once that match is complete', async () => {
    const { fake, updateCalls } = makeFakeSupabase({
      'next-1': { id: 'next-1', status: 'complete', player1_id: 'someoneElse', player2_id: null },
    })

    const result = await propagateMatchCompletion(fake, 'm1', baseMatch, 'winnerA')

    expect(result.error).toBeDefined()
    expect(updateCalls.find(c => c.id === 'next-1')).toBeUndefined()
  })

  it('marks the tournament complete when this is the final (no next_match_id, not round-robin, not 3rd place)', async () => {
    const { fake, updateCalls } = makeFakeSupabase({})
    const finalMatch = { ...baseMatch, next_match_id: null, round_name: 'Final' }

    const result = await propagateMatchCompletion(fake, 'm1', finalMatch, 'winnerA')

    expect(result.error).toBeUndefined()
    expect(updateCalls).toContainEqual({ table: 'tournaments', values: { status: 'complete' }, id: 't1' })
  })

  it('does NOT mark the tournament complete for a 3rd-place/bronze match', async () => {
    const { fake, updateCalls } = makeFakeSupabase({})
    const bronzeMatch = { ...baseMatch, next_match_id: null, round_name: '3rd Place' }

    const result = await propagateMatchCompletion(fake, 'm1', bronzeMatch, 'winnerA')

    expect(result.error).toBeUndefined()
    expect(updateCalls.find(c => c.table === 'tournaments')).toBeUndefined()
  })

  it('does nothing when there is no winner yet (match still in progress)', async () => {
    const { fake, updateCalls } = makeFakeSupabase({
      'next-1': { id: 'next-1', status: 'pending', player1_id: null, player2_id: null },
    })

    const result = await propagateMatchCompletion(fake, 'm1', baseMatch, null)

    expect(result.error).toBeUndefined()
    expect(updateCalls).toHaveLength(0)
  })
})

describe('assertMatchOwner — app-level defense-in-depth check on top of RLS', () => {
  it('allows the tournament owner to act on their own match', () => {
    const match = { tournament: { created_by: 'owner-1' } }
    expect(assertMatchOwner(match, 'owner-1')).toBeNull()
  })

  it('rejects a different user from acting on a match they do not own', () => {
    const match = { tournament: { created_by: 'owner-1' } }
    expect(assertMatchOwner(match, 'someone-else')).not.toBeNull()
  })

  it('fails open (no error) when created_by is missing from the joined tournament row', () => {
    // Defensive: if a select variant ever omits created_by, we don't want to
    // start rejecting every legitimate edit — RLS remains the real backstop.
    const match = { tournament: {} }
    expect(assertMatchOwner(match, 'any-user')).toBeNull()
  })

  it('fails open when tournament is null (defensive — should not happen in practice)', () => {
    const match = { tournament: null }
    expect(assertMatchOwner(match, 'any-user')).toBeNull()
  })
})
