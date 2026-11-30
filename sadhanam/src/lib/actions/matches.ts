'use server'
// cache-bust: 1773593664

/**
 * actions/matches.ts
 *
 * Server Actions for match scoring.
 *
 * DATABASE WRITE FLOW (saveGameScore):
 *
 *   1. Load match row   (player IDs, format, next_match_id, next_slot)
 *   2. Load existing games
 *   3. validateGameScore()         ← pure engine, no DB
 *   4. canAddAnotherGame()         ← pure engine, no DB
 *   5. UPSERT game row             ← write 1
 *   6. Re-fetch all games          ← read  (ground truth after upsert)
 *   7. computeMatchState()         ← pure engine, no DB
 *   8. UPDATE matches row          ← write 2  (scores, status, winner_id)
 *   9. If match complete:
 *       UPDATE next match slot     ← write 3  (bracket advance)
 *       If Final: UPDATE tournament ← write 4  (mark complete)
 *  10. INSERT audit_log            ← write 5
 *  11. revalidatePath()
 */

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import type { MatchFormat, Game, SportType } from '@/lib/types'
import {
  validateGameScore,
  computeMatchState,
  canAddAnotherGame,
  deriveGameWinnerId,
  formatValidationErrors,
  filterGamesToSave,
  validateCarromBoard,
  computeCarromMatchState,
} from '@/lib/scoring/engine'
import { FORMAT_CONFIGS, SPORT_RULES } from '@/lib/scoring/types'
import { assertMatchOwner } from '@/lib/match/matchOwnership'

// ── Shared: load match with its tournament format ─────────────────────────────
async function loadMatchWithFormat(supabase: ReturnType<typeof createClient>, matchId: string) {
  // Include match_format in the primary select (added in migration v7).
  // If the column doesn't exist yet PostgREST returns PGRST204; we catch and
  // retry without it — one round-trip in either case.
  const { data, error } = await supabase
    .from('matches')
    .select(`
      id, tournament_id, round, match_number,
      player1_id, player2_id, winner_id, status,
      next_match_id, next_slot, started_at,
      match_kind, match_format, round_name,
      bracket_side, loser_next_match_id, loser_next_slot,
      tournament:tournaments ( id, format, status, championship_id, sport_type, carrom_board_target, carrom_max_boards, stage1_complete, created_by )
    `)
    .eq('id', matchId)
    .single()

  if (!error && data) return data as typeof data & { match_format: MatchFormat | null }

  // migration v7 not run yet — retry without match_format
  if (error && (error.code === 'PGRST204' || error.message?.includes('match_format'))) {
    const { data: fb, error: err2 } = await supabase
      .from('matches')
      .select(`
        id, tournament_id, round, match_number,
        player1_id, player2_id, winner_id, status,
        next_match_id, next_slot, started_at,
        match_kind, round_name,
        bracket_side, loser_next_match_id, loser_next_slot,
        tournament:tournaments ( id, format, status, championship_id, sport_type, carrom_board_target, carrom_max_boards, stage1_complete, created_by )
      `)
      .eq('id', matchId)
      .single()
    if (err2 || !fb) throw new Error('Match not found')
    return { ...fb, match_format: null as MatchFormat | null }
  }

  throw new Error('Match not found')
}

/** Extract sport_type from a joined tournament row, defaulting to table_tennis
 *  (matches the DB column default — pre-migration or missing-column reads are
 *  both safe, since a badminton tournament will always have the column set
 *  once migration v12 has run). */
function getSportType(match: { tournament: unknown }): SportType {
  const t = match.tournament as { sport_type?: SportType } | null
  const valid: SportType[] = ['table_tennis', 'badminton', 'carrom', 'chess']
  return valid.includes(t?.sport_type as SportType) ? (t!.sport_type as SportType) : 'table_tennis'
}

/**
 * Stage-1 lock check — once an admin has closed Stage 1 (all round-robin
 * matches confirmed complete and qualifiers/knockout bracket built from
 * that exact standings snapshot), round-robin match scores must not be
 * silently editable anymore. Without this, any admin editing/adding/
 * deleting an RR game AFTER the stage closed would quietly change the
 * "true" standings while the already-generated knockout bracket keeps
 * referencing the OLD qualifiers — a data-integrity bug that's very hard
 * to detect after the fact (this is exactly the kind of drift that made
 * an earlier "how did X qualify over Y" question impossible to fully
 * reconstruct). The fix is to require an explicit "Reset Stage 1" first,
 * which clears stage1_complete and the knockout bracket together, instead
 * of allowing quiet point-edits once the stage is supposed to be final.
 */
function rrStageLockError(match: {
  match_kind?: string | null
  tournament: unknown
}): string | null {
  if (match.match_kind !== 'round_robin') return null
  const t = match.tournament as { stage1_complete?: boolean } | null
  if (t?.stage1_complete) {
    return 'Stage 1 is closed for this group. Reset the stage (Admin → Stage 1 → Reset) to correct a round-robin score.'
  }
  return null
}

/** Revalidate all paths affected by a match score change (Fix: covers championship event pages) */
function revalidateMatchPaths(
  tournamentId: string,
  matchId: string,
  champId: string | null,
) {
  revalidatePath(`/admin/tournaments/${tournamentId}/match/${matchId}`)
  revalidatePath(`/admin/tournaments/${tournamentId}`)
  revalidatePath(`/tournaments/${tournamentId}`)
  if (champId) {
    revalidatePath(`/admin/championships/${champId}/events/${tournamentId}`)
    revalidatePath(`/championships/${champId}/events/${tournamentId}`)
    revalidatePath(`/championships/${champId}`)
  }
}

// ── Shared: load all games for a match ────────────────────────────────────────
async function loadGames(supabase: ReturnType<typeof createClient>, matchId: string): Promise<Game[]> {
  const { data, error } = await supabase
    .from('games')
    .select('id, match_id, game_number, score1, score2, winner_id, is_draw, created_at, updated_at')
    .eq('match_id', matchId)
    .order('game_number', { ascending: true })
  if (error) throw new Error(error.message)
  return (data ?? []) as unknown as Game[]
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared: safely write a winner/loser id into a downstream match's slot.
//
// Why this exists: a completed match's result can be propagated more than
// once in practice — an admin edits/corrects an earlier-round score after
// the downstream match has already been manually fixed ("Replace Player"),
// or a retried save re-runs the same propagation. A blind UPDATE would
// silently overwrite that correction, or silently reassign a player on a
// match that has already started/finished, with no error shown to anyone.
//
// This guard only blocks the dangerous case: the destination slot already
// holds a DIFFERENT player AND that destination match is already live or
// complete (i.e. it has actually been played). In every other case —
// empty slot, idempotent re-write of the same value, or a destination
// that hasn't started yet — behavior is unchanged from before.
// ─────────────────────────────────────────────────────────────────────────────
async function safeAdvanceSlot(
  supabase: ReturnType<typeof createClient>,
  destMatchId: string,
  column: 'player1_id' | 'player2_id',
  value: string,
  label: string,
): Promise<{ error?: string }> {
  const { data: dest } = await supabase
    .from('matches')
    .select('id, status, player1_id, player2_id')
    .eq('id', destMatchId)
    .single()

  if (dest) {
    const current = column === 'player1_id' ? dest.player1_id : dest.player2_id
    const destStarted = dest.status === 'live' || dest.status === 'complete'
    if (destStarted && current && current !== value) {
      // Noteworthy, low-frequency event — surface it in server logs (Vercel
      // captures console.error in Function Logs automatically) since it's
      // otherwise invisible: the admin just sees a blocked-save error, with
      // no record anywhere of which match/slot was protected from a clobber.
      console.error('[bracket-guard] blocked overwrite of an already-started downstream slot', {
        destMatchId, column, attemptedValue: value, currentValue: current, destStatus: dest.status, label,
      })
      return {
        error: `Match complete, but the next match already has a different player in that slot and has already started. ` +
               `This usually means that slot was manually corrected — please resolve it directly in the bracket instead of re-saving this score.`,
      }
    }
  }

  const { error } = await supabase.from('matches').update({ [column]: value }).eq('id', destMatchId)
  if (error) return { error: `Match complete but ${label} failed: ${error.message}. Please refresh and try again.` }
  return {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared: propagate a completed match's winner through the bracket.
// Mirrors the inline logic in saveGameScore/bulkSaveGameScores (steps 9b-9c)
// so chess/carrom's single-shot save functions get the same bracket-advance,
// DE/bronze loser-routing, and tournament-completion behavior for free.
//
// Exported (despite being an internal helper) so the clobber-guard invariant
// in safeAdvanceSlot can be covered by a focused unit test without having to
// mock the entire saveGameScore/bulkSaveGameScores scoring pipeline.
// ─────────────────────────────────────────────────────────────────────────────
export async function propagateMatchCompletion(
  supabase: ReturnType<typeof createClient>,
  matchId: string,
  match: {
    tournament_id: string
    next_match_id: string | null
    next_slot: 1 | 2 | null
    match_kind?: string | null
    round_name: string | null
    bracket_side?: string | null
    loser_next_match_id?: string | null
    loser_next_slot?: number | null
    player1_id: string | null
    player2_id: string | null
  },
  matchWinnerId: string | null,
): Promise<{ error?: string }> {
  if (!matchWinnerId) return {}

  if (match.next_match_id) {
    const col = match.next_slot === 1 ? 'player1_id' : 'player2_id'
    const result = await safeAdvanceSlot(supabase, match.next_match_id, col, matchWinnerId, 'bracket advance')
    if (result.error) return result
  }

  const routeLoser = match.bracket_side === 'winners' || match.bracket_side == null
  if (routeLoser && match.loser_next_match_id) {
    const loserId = match.player1_id === matchWinnerId ? match.player2_id : match.player1_id
    if (loserId) {
      const col = match.loser_next_slot === 1 ? 'player1_id' : 'player2_id'
      const result = await safeAdvanceSlot(supabase, match.loser_next_match_id, col, loserId, 'Losers Bracket routing')
      if (result.error) return result
    }
  }

  if (match.bracket_side === 'grand_final') {
    const { advanceDEPlayers } = await import('./doubleElimination')
    await advanceDEPlayers(matchId, match.tournament_id)
    return {}
  }

  if (!match.next_match_id && match.match_kind !== 'round_robin' && match.round_name !== '3rd Place') {
    await supabase.from('tournaments').update({ status: 'complete' }).eq('id', match.tournament_id)
  }
  return {}
}

// ─────────────────────────────────────────────────────────────────────────────
// saveChessResult — chess is scored as a single decisive game (Win/Draw/Loss),
// not point-by-point, so it gets its own save path rather than being forced
// through the rally-oriented saveGameScore/bulkSaveGameScores.
// ─────────────────────────────────────────────────────────────────────────────
export async function saveChessResult(
  matchId: string,
  outcome: 'player1_wins' | 'draw' | 'player2_wins',
): Promise<{ success: true } | { success: false; error: string }> {
  const supabase = createClient()

  const { data: { user: chessUser } } = await supabase.auth.getUser()
  if (!chessUser) return { success: false, error: 'Not authenticated' }

  let match: Awaited<ReturnType<typeof loadMatchWithFormat>>
  try {
    match = await loadMatchWithFormat(supabase, matchId)
  } catch (e) {
    return { success: false, error: (e as Error).message }
  }
  const ownerErr0 = assertMatchOwner(match, chessUser.id)
  if (ownerErr0) return { success: false, error: ownerErr0 }

  const p1 = match.player1_id
  const p2 = match.player2_id
  if (!p1 || !p2) return { success: false, error: 'Both players must be assigned before entering a result.' }
  if (match.status === 'complete') return { success: false, error: 'This match is already complete. Delete the result first to make a correction.' }
  const lockErr0 = rrStageLockError(match)
  if (lockErr0) return { success: false, error: lockErr0 }

  const isDraw = outcome === 'draw'
  const winnerId = isDraw ? null : outcome === 'player1_wins' ? p1 : p2

  const { error: upsertErr } = await supabase
    .from('games')
    .upsert({ match_id: matchId, game_number: 1, score1: null, score2: null, winner_id: winnerId, is_draw: isDraw }, { onConflict: 'match_id,game_number' })
  if (upsertErr) return { success: false, error: upsertErr.message }

  const { error: matchUpdateErr } = await supabase
    .from('matches')
    .update({
      player1_games: isDraw ? 0 : (winnerId === p1 ? 1 : 0),
      player2_games: isDraw ? 0 : (winnerId === p2 ? 1 : 0),
      winner_id:     winnerId,
      is_draw:       isDraw,
      status:        'complete',
      started_at:    match.started_at ?? new Date().toISOString(),
      completed_at:  new Date().toISOString(),
    })
    .eq('id', matchId)
  if (matchUpdateErr) return { success: false, error: matchUpdateErr.message }

  const propResult = await propagateMatchCompletion(supabase, matchId, match, winnerId)
  if (propResult.error) return { success: false, error: propResult.error }

  void supabase.auth.getUser().then(({ data }: { data: { user: { id: string } | null } }) => {
    if (data.user) {
      void supabase.from('audit_log').insert({
        actor_id: data.user.id, action: 'save_chess_result', table_name: 'games',
        record_id: matchId, new_data: { outcome, winner_id: winnerId },
      })
    }
  })

  const champId = (match.tournament as unknown as { championship_id: string | null }).championship_id
  revalidateMatchPaths(match.tournament_id, matchId, champId)
  return { success: true }
}

// ─────────────────────────────────────────────────────────────────────────────
// saveCarromBoard — a carrom "board" is winner-take-all points (0-12), and the
// match is decided by cumulative points reaching the tournament's configured
// target over a capped number of boards — not "best of N boards won". This
// gets its own save path with its own completion logic (computeCarromMatchState).
// ─────────────────────────────────────────────────────────────────────────────
export async function saveCarromBoard(
  matchId:      string,
  boardNumber:  number,
  winner:       'player1' | 'player2',
  points:       number,
): Promise<{ success: true } | { success: false; error: string }> {
  const supabase = createClient()
  const { data: { user: carromUser } } = await supabase.auth.getUser()
  if (!carromUser) return { success: false, error: 'Not authenticated' }

  let match: Awaited<ReturnType<typeof loadMatchWithFormat>>
  let existingGames: Game[]
  try {
    ;[match, existingGames] = await Promise.all([
      loadMatchWithFormat(supabase, matchId),
      loadGames(supabase, matchId),
    ])
  } catch (e) {
    return { success: false, error: (e as Error).message }
  }
  const ownerErrCarrom = assertMatchOwner(match, carromUser.id)
  if (ownerErrCarrom) return { success: false, error: ownerErrCarrom }

  const p1 = match.player1_id
  const p2 = match.player2_id
  if (!p1 || !p2) return { success: false, error: 'Both players must be assigned before entering board scores.' }
  if (match.status === 'complete') {
    const isEdit = existingGames.some(g => g.game_number === boardNumber)
    if (!isEdit) return { success: false, error: 'This match is already complete. Delete a board first to make a correction.' }
  }
  const lockErrCarrom = rrStageLockError(match)
  if (lockErrCarrom) return { success: false, error: lockErrCarrom }

  const score1 = winner === 'player1' ? points : 0
  const score2 = winner === 'player2' ? points : 0
  const boardValidation = validateCarromBoard({ score1, score2 }, SPORT_RULES.carrom)
  if (!boardValidation.ok) return { success: false, error: formatValidationErrors(boardValidation) }

  const boardWinnerId = winner === 'player1' ? p1 : p2
  const { error: upsertErr } = await supabase
    .from('games')
    .upsert({ match_id: matchId, game_number: boardNumber, score1, score2, winner_id: boardWinnerId }, { onConflict: 'match_id,game_number' })
  if (upsertErr) return { success: false, error: upsertErr.message }

  const allGames: Game[] = [
    ...existingGames.filter(g => g.game_number !== boardNumber),
    { game_number: boardNumber, score1, score2, winner_id: boardWinnerId, match_id: matchId } as unknown as Game,
  ].sort((a, b) => a.game_number - b.game_number)

  const tournamentCfg = match.tournament as unknown as { carrom_board_target?: number; carrom_max_boards?: number }
  const matchState = computeCarromMatchState(allGames, tournamentCfg, p1, p2)
  const matchWinnerId: string | null =
    matchState.outcome === 'player1_wins' ? p1 :
    matchState.outcome === 'player2_wins' ? p2 :
    null
  const isMatchComplete = !!matchWinnerId
  const newStatus = isMatchComplete ? 'complete' : (allGames.length > 0 ? 'live' : 'pending')

  const { error: matchUpdateErr } = await supabase
    .from('matches')
    .update({
      player1_games: matchState.player1Games,
      player2_games: matchState.player2Games,
      winner_id:     matchWinnerId,
      status:        newStatus,
      started_at:    match.started_at ?? new Date().toISOString(),
      completed_at:  isMatchComplete ? new Date().toISOString() : null,
    })
    .eq('id', matchId)
  if (matchUpdateErr) return { success: false, error: matchUpdateErr.message }

  if (isMatchComplete) {
    const propResult = await propagateMatchCompletion(supabase, matchId, match, matchWinnerId)
    if (propResult.error) return { success: false, error: propResult.error }
  }

  void supabase.auth.getUser().then(({ data }: { data: { user: { id: string } | null } }) => {
    if (data.user) {
      void supabase.from('audit_log').insert({
        actor_id: data.user.id, action: 'save_carrom_board', table_name: 'games',
        record_id: matchId, new_data: { board_number: boardNumber, winner, points, match_status: newStatus },
      })
    }
  })

  const champId = (match.tournament as unknown as { championship_id: string | null }).championship_id
  revalidateMatchPaths(match.tournament_id, matchId, champId)
  return { success: true }
}

// ─────────────────────────────────────────────────────────────────────────────
// saveGameScore — returns a result object instead of throwing, so the client
// can display field-level error messages without a try/catch.
// ─────────────────────────────────────────────────────────────────────────────
export async function saveGameScore(
  matchId:    string,
  gameNumber: number,
  score1:     number,
  score2:     number,
): Promise<{ success: true } | { success: false; error: string }> {
  const supabase = createClient()
  const { data: { user: scoreUser } } = await supabase.auth.getUser()
  if (!scoreUser) return { success: false, error: 'Not authenticated' }

  // ── 1+2. Load match AND existing games in parallel ──────────────────────────
  let match: Awaited<ReturnType<typeof loadMatchWithFormat>>
  let existingGames: Game[]
  try {
    ;[match, existingGames] = await Promise.all([
      loadMatchWithFormat(supabase, matchId),
      loadGames(supabase, matchId),
    ])
  } catch (e) {
    return { success: false, error: (e as Error).message }
  }
  const ownerErr1 = assertMatchOwner(match, scoreUser.id)
  if (ownerErr1) return { success: false, error: ownerErr1 }

  const lockErr1 = rrStageLockError(match)
  if (lockErr1) return { success: false, error: lockErr1 }

  // Use per-match format override if set, otherwise fall back to tournament default
  const tournamentFormat = (match.tournament as unknown as { format: MatchFormat }).format
  const rawFormat = (match as unknown as { match_format?: MatchFormat | null }).match_format ?? tournamentFormat
  const format: MatchFormat = (['bo1', 'bo3', 'bo5', 'bo7'] as MatchFormat[]).includes(rawFormat) ? rawFormat : 'bo5'
  const player1Id = match.player1_id
  const player2Id = match.player2_id
  const isTeamSubmatch = match.match_kind === 'team_submatch'

  // For team submatches player1_id/player2_id are null (players live in
  // team_match_submatches). Use sentinels for engine calls; never write to DB.
  const p1 = player1Id ?? (isTeamSubmatch ? 'TEAM_A' : null)
  const p2 = player2Id ?? (isTeamSubmatch ? 'TEAM_B' : null)

  // ── 3. Validate the score (sport-specific rules — TT 11pt / Badminton 21pt) ─
  const sport = getSportType(match)
  const scoreValidation = validateGameScore({ score1, score2 }, sport)
  if (!scoreValidation.ok) {
    return { success: false, error: formatValidationErrors(scoreValidation) }
  }

  // ── 4. Check whether adding this game is allowed ────────────────────────────
  // Edits (same game_number already exists) bypass the "can add" check.
  const isEdit = existingGames.some(g => g.game_number === gameNumber)
  if (!isEdit) {
    const canAdd = canAddAnotherGame(existingGames, format, p1, p2, gameNumber)
    if (!canAdd.allowed) {
      return { success: false, error: canAdd.reason ?? 'Cannot add another game.' }
    }
  }

  // ── 5. Upsert game row ──────────────────────────────────────────────────────
  if (!p1 || !p2) {
    return { success: false, error: 'Both players must be assigned before entering scores.' }
  }

  // Team submatches have no real player FK; winner_id stays null in the DB.
  // Team scores are updated via updateSubmatchResult (step 9a below).
  const gameWinnerId = isTeamSubmatch ? null : deriveGameWinnerId(score1, score2, p1, p2)

  const { error: upsertErr } = await supabase
    .from('games')
    .upsert(
      { match_id: matchId, game_number: gameNumber, score1, score2, winner_id: gameWinnerId },
      { onConflict: 'match_id,game_number' },
    )
  if (upsertErr) return { success: false, error: upsertErr.message }

  // ── 6. Build allGames from in-memory state (avoids an extra round-trip) ─────
  // Merge: replace existing game_number entry if editing, otherwise append.
  const newGame = { game_number: gameNumber, score1, score2,
                    winner_id: gameWinnerId, match_id: matchId } as unknown as Game
  const allGames: Game[] = [
    ...existingGames.filter(g => g.game_number !== gameNumber),
    newGame,
  ].sort((a, b) => a.game_number - b.game_number)

  // ── 7. Compute match state ──────────────────────────────────────────────────
  const matchState = computeMatchState(allGames, format, p1, p2)

  // Team submatches: winner_id stays null in matches table.
  // Bracket/RR matches: set winner_id to the real player id.
  const matchWinnerId: string | null = isTeamSubmatch
    ? null
    : matchState.outcome === 'player1_wins' ? p1
    : matchState.outcome === 'player2_wins' ? p2
    : null

  const isMatchComplete = isTeamSubmatch
    ? matchState.outcome !== 'in_progress'
    : !!matchWinnerId

  const newStatus = isMatchComplete
    ? 'complete'
    : (allGames.length > 0 ? 'live' : 'pending')

  // ── 8. Update match row ─────────────────────────────────────────────────────
  const { error: matchUpdateErr } = await supabase
    .from('matches')
    .update({
      player1_games: matchState.player1Games,
      player2_games: matchState.player2Games,
      winner_id:     matchWinnerId,
      status:        newStatus,
      started_at:    match.started_at ?? new Date().toISOString(),
      completed_at:  isMatchComplete ? new Date().toISOString() : null,
    })
    .eq('id', matchId)

  if (matchUpdateErr) return { success: false, error: matchUpdateErr.message }

  // ── 9a. Team submatch: update parent team_match scores ─────────────────────
  if (isTeamSubmatch && isMatchComplete) {
    const { updateSubmatchResult } = await import('./teamLeague')
    await updateSubmatchResult(matchId, match.tournament_id)
  }

  // ── 9b/9c. Propagate winner+loser through the bracket and handle KO-final
  // tournament completion — shared with saveChessResult/saveCarromBoard/
  // bulkSaveGameScores/declareMatchWinner via propagateMatchCompletion (also
  // guards against clobbering a manually-corrected or already-played
  // downstream match — see safeAdvanceSlot).
  if (isMatchComplete) {
    const propResult = await propagateMatchCompletion(supabase, matchId, match, matchWinnerId)
    if (propResult.error) return { success: false, error: propResult.error }
  }

  // ── 10. Audit log — fire and forget (non-blocking) ─────────────────────────
  void supabase.auth.getUser().then(({ data }: { data: { user: { id: string } | null } }) => {
    const user = data.user
    if (user) {
      void supabase.from('audit_log').insert({
        actor_id:   user.id,
        action:     isEdit ? 'edit_game_score' : 'add_game_score',
        table_name: 'games',
        record_id:  matchId,
        new_data: { game_number: gameNumber, score1, score2, match_winner: matchWinnerId, match_status: newStatus },
      })
    }
  })

  // ── 11. Revalidate ──────────────────────────────────────────────────────────
  const champId = (match.tournament as unknown as { championship_id: string | null }).championship_id
  revalidateMatchPaths(match.tournament_id, matchId, champId)

  return { success: true }
}

// ─────────────────────────────────────────────────────────────────────────────
// deleteGameScore
// ─────────────────────────────────────────────────────────────────────────────
export async function deleteGameScore(
  matchId:    string,
  gameNumber: number,
): Promise<{ success: true } | { success: false; error: string }> {
  const supabase = createClient()
  const { data: { user: delUser } } = await supabase.auth.getUser()
  if (!delUser) return { success: false, error: 'Not authenticated' }

  let match: Awaited<ReturnType<typeof loadMatchWithFormat>>
  try {
    match = await loadMatchWithFormat(supabase, matchId)
  } catch (e) {
    return { success: false, error: (e as Error).message }
  }
  const ownerErrDel = assertMatchOwner(match, delUser.id)
  if (ownerErrDel) return { success: false, error: ownerErrDel }

  const lockErrDel = rrStageLockError(match)
  if (lockErrDel) return { success: false, error: lockErrDel }

  const tournamentFmt      = (match.tournament as unknown as { format: MatchFormat }).format
  const format             = (match.match_format as MatchFormat | null) ?? tournamentFmt
  const player1Id          = match.player1_id
  const player2Id          = match.player2_id
  const previouslyComplete = match.status === 'complete'
  const previousWinnerId   = match.winner_id

  // Delete the specific game row
  const { error: delErr } = await supabase
    .from('games')
    .delete()
    .eq('match_id', matchId)
    .eq('game_number', gameNumber)
  if (delErr) return { success: false, error: delErr.message }

  // Recompute from remaining games
  const remainingGames = await loadGames(supabase, matchId)
  const matchState     = computeMatchState(remainingGames, format, player1Id, player2Id)

  const newWinnerId: string | null =
    matchState.outcome === 'player1_wins' ? player1Id :
    matchState.outcome === 'player2_wins' ? player2Id :
    null

  const newStatus = newWinnerId
    ? 'complete'
    : (remainingGames.length > 0 ? 'live' : 'pending')

  await supabase.from('matches').update({
    player1_games: matchState.player1Games,
    player2_games: matchState.player2Games,
    winner_id:     newWinnerId,
    status:        newStatus,
    completed_at:  newWinnerId ? new Date().toISOString() : null,
  }).eq('id', matchId)

  // Un-propagate winner from next match if winner changed and next not locked
  if (previouslyComplete && previousWinnerId && match.next_match_id) {
    if (newWinnerId !== previousWinnerId) {
      const { data: nextMatch } = await supabase
        .from('matches')
        .select('id, player1_id, player2_id, status, next_match_id, winner_id')
        .eq('id', match.next_match_id)
        .single()

      if (nextMatch && nextMatch.status !== 'complete') {
        const wasInSlot1 = nextMatch.player1_id === previousWinnerId
        const col        = wasInSlot1 ? 'player1_id' : 'player2_id'
        await supabase.from('matches')
          .update({ [col]: newWinnerId ?? null })
          .eq('id', match.next_match_id)
      } else if (nextMatch && nextMatch.status === 'complete') {
        // Downstream match is also complete — admin must be warned but we cannot
        // safely auto-cascade without corrupting more data. Return a descriptive error.
        return {
          success: false,
          error:   'This match result has already progressed to a completed downstream match. ' +
                   'Please correct the downstream match first before editing this score.',
        }
      }
    }
  }

  // Audit
  const { data: { user } } = await supabase.auth.getUser()
  if (user) {
    await supabase.from('audit_log').insert({
      actor_id: user.id, action: 'delete_game_score', table_name: 'games',
      record_id: matchId, new_data: { game_number: gameNumber, reverted_to: newStatus },
    })
  }

  const champId = (match.tournament as unknown as { championship_id: string | null }).championship_id
  revalidateMatchPaths(match.tournament_id, matchId, champId)

  return { success: true }
}

// ─────────────────────────────────────────────────────────────────────────────
// deleteCarromBoard — mirrors deleteGameScore, but recomputes via
// computeCarromMatchState (cumulative points to target) instead of the
// rally engine's "best of N games" logic, which would give wrong results
// for carrom's board-based completion rule.
// ─────────────────────────────────────────────────────────────────────────────
export async function deleteCarromBoard(
  matchId:     string,
  boardNumber: number,
): Promise<{ success: true } | { success: false; error: string }> {
  const supabase = createClient()
  const { data: { user: delCarromUser } } = await supabase.auth.getUser()
  if (!delCarromUser) return { success: false, error: 'Not authenticated' }

  let match: Awaited<ReturnType<typeof loadMatchWithFormat>>
  try {
    match = await loadMatchWithFormat(supabase, matchId)
  } catch (e) {
    return { success: false, error: (e as Error).message }
  }
  const ownerErrDelCarrom = assertMatchOwner(match, delCarromUser.id)
  if (ownerErrDelCarrom) return { success: false, error: ownerErrDelCarrom }

  const player1Id          = match.player1_id
  const player2Id          = match.player2_id
  const previouslyComplete = match.status === 'complete'
  const previousWinnerId   = match.winner_id

  const lockErrDelCarrom = rrStageLockError(match)
  if (lockErrDelCarrom) return { success: false, error: lockErrDelCarrom }

  const { error: delErr } = await supabase
    .from('games')
    .delete()
    .eq('match_id', matchId)
    .eq('game_number', boardNumber)
  if (delErr) return { success: false, error: delErr.message }

  const remainingGames = await loadGames(supabase, matchId)
  const tournamentCfg = match.tournament as unknown as { carrom_board_target?: number; carrom_max_boards?: number }
  const matchState = computeCarromMatchState(remainingGames, tournamentCfg, player1Id, player2Id)

  const newWinnerId: string | null =
    matchState.outcome === 'player1_wins' ? player1Id :
    matchState.outcome === 'player2_wins' ? player2Id :
    null

  const newStatus = newWinnerId ? 'complete' : (remainingGames.length > 0 ? 'live' : 'pending')

  await supabase.from('matches').update({
    player1_games: matchState.player1Games,
    player2_games: matchState.player2Games,
    winner_id:     newWinnerId,
    status:        newStatus,
    completed_at:  newWinnerId ? new Date().toISOString() : null,
  }).eq('id', matchId)

  if (previouslyComplete && previousWinnerId && match.next_match_id && newWinnerId !== previousWinnerId) {
    const { data: nextMatch } = await supabase
      .from('matches')
      .select('id, player1_id, player2_id, status, next_match_id, winner_id')
      .eq('id', match.next_match_id)
      .single()

    if (nextMatch && nextMatch.status !== 'complete') {
      const wasInSlot1 = nextMatch.player1_id === previousWinnerId
      const col        = wasInSlot1 ? 'player1_id' : 'player2_id'
      await supabase.from('matches').update({ [col]: newWinnerId ?? null }).eq('id', match.next_match_id)
    } else if (nextMatch && nextMatch.status === 'complete') {
      return {
        success: false,
        error:   'This match result has already progressed to a completed downstream match. ' +
                 'Please correct the downstream match first before editing this board.',
      }
    }
  }

  const { data: { user } } = await supabase.auth.getUser()
  if (user) {
    await supabase.from('audit_log').insert({
      actor_id: user.id, action: 'delete_carrom_board', table_name: 'games',
      record_id: matchId, new_data: { board_number: boardNumber, reverted_to: newStatus },
    })
  }

  const champId = (match.tournament as unknown as { championship_id: string | null }).championship_id
  revalidateMatchPaths(match.tournament_id, matchId, champId)

  return { success: true }
}

// ─────────────────────────────────────────────────────────────────────────────
// setMatchLive
// ─────────────────────────────────────────────────────────────────────────────
export async function setMatchLive(matchId: string): Promise<void> {
  const supabase = createClient()
  const { data: { user: liveUser } } = await supabase.auth.getUser()
  if (!liveUser) throw new Error('Not authenticated')

  // Include championship_id via join — avoids a second round-trip later
  const { data: match } = await supabase
    .from('matches')
    .select('tournament_id, status, player1_id, player2_id, match_kind, tournament:tournaments(championship_id, stage1_complete, created_by)')
    .eq('id', matchId)
    .single()

  if (!match) throw new Error('Match not found')
  const ownerErrLive = assertMatchOwner(match, liveUser.id)
  if (ownerErrLive) throw new Error(ownerErrLive)
  if (match.status === 'complete') {
    throw new Error('Cannot re-open a completed match this way. Delete a game score to make corrections.')
  }
  if (!match.player1_id || !match.player2_id) {
    throw new Error('Both players must be assigned before starting a match.')
  }
  const lockErrLive = rrStageLockError(match)
  if (lockErrLive) throw new Error(lockErrLive)

  await supabase.from('matches').update({
    status:     'live',
    started_at: new Date().toISOString(),
  }).eq('id', matchId)

  const champId = (match.tournament as unknown as { championship_id: string | null } | null)?.championship_id ?? null
  revalidateMatchPaths(match.tournament_id, matchId, champId)
}

// ─────────────────────────────────────────────────────────────────────────────
// declareMatchWinner
// Assigns a winner directly without game scores — for walkover, injury, etc.
// ─────────────────────────────────────────────────────────────────────────────
export async function declareMatchWinner(
  matchId:  string,
  winnerId: string,
  reason:   string, // e.g. 'walkover', 'injury', 'declared'
): Promise<{ success: boolean; error?: string }> {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { success: false, error: 'Not authenticated' }

  // Include next_slot + championship_id in the initial select to avoid
  // two follow-up round-trips later in the function.
  const { data: match } = await supabase
    .from('matches')
    .select('tournament_id, player1_id, player2_id, status, next_match_id, next_slot, match_kind, round_name, bracket_side, loser_next_match_id, loser_next_slot, tournament:tournaments(championship_id, stage1_complete, created_by)')
    .eq('id', matchId)
    .single()

  if (!match) return { success: false, error: 'Match not found' }
  const ownerErrDeclare = assertMatchOwner(match, user.id)
  if (ownerErrDeclare) return { success: false, error: ownerErrDeclare }
  if (match.status === 'complete') return { success: false, error: 'Match is already complete.' }
  const lockErrDeclare = rrStageLockError(match)
  if (lockErrDeclare) return { success: false, error: lockErrDeclare }
  // Allow declaring winner for team submatches (player1_id/player2_id are null in DB)
  const isTeamSub = match.match_kind === 'team_submatch'
  if (!isTeamSub && winnerId !== match.player1_id && winnerId !== match.player2_id)
    return { success: false, error: 'Winner must be one of the two players' }

  // For non-team matches: set 1/0 game score so RR standings tiebreakers work
  const p1Wins = !isTeamSub && winnerId === match.player1_id
  const p2Wins = !isTeamSub && winnerId === match.player2_id

  const { error } = await supabase.from('matches').update({
    status:        'complete',
    winner_id:     isTeamSub ? null : winnerId,
    completed_at:  new Date().toISOString(),
    // Inject 1 game win for tiebreakers (only when no real scores exist yet)
    ...(p1Wins ? { player1_games: 1, player2_games: 0 } : {}),
    ...(p2Wins ? { player1_games: 0, player2_games: 1 } : {}),
  }).eq('id', matchId)

  if (error) return { success: false, error: error.message }

  // ── Mirror the same post-completion logic as saveGameScore ─────────────────

  // 1. Team submatch: update parent team_match scores (and mark it complete if first to 3)
  if (isTeamSub) {
    const { updateSubmatchResult } = await import('./teamLeague')
    // updateSubmatchResult uses game scores to determine the winner side.
    // For declared winners with no games we must set player1_games/player2_games first
    // so the function can read who won. p1='TEAM_A' slot wins when winnerId is 'p1'.
    // The winnerId passed here is either match.player1_id (real) or 'p1'/'p2' (team sub slot).
    const teamAWon = winnerId === 'p1' || winnerId === match.player1_id
    // Inject a synthetic game so updateSubmatchResult resolves the correct side
    await supabase.from('matches').update({
      player1_games: teamAWon ? 1 : 0,
      player2_games: teamAWon ? 0 : 1,
    }).eq('id', matchId)
    await updateSubmatchResult(matchId, match.tournament_id)
  }

  // 2-3. KO bracket: propagate winner+loser through the bracket and handle
  // KO-final tournament completion — shared with saveGameScore/
  // bulkSaveGameScores/saveChessResult/saveCarromBoard via
  // propagateMatchCompletion (also guards against clobbering a manually-
  // corrected or already-played downstream match — see safeAdvanceSlot).
  // Team submatches don't advance through the bracket this way (no real
  // next_match_id/winner routing — see step 1 above).
  if (!isTeamSub) {
    const propResult = await propagateMatchCompletion(supabase, matchId, match, winnerId)
    if (propResult.error) return { success: false, error: propResult.error }
  }

  await supabase.from('audit_log').insert({
    actor_id: user.id, action: 'declare_winner', table_name: 'matches',
    record_id: matchId, new_data: { winner_id: winnerId, reason },
  }).then(() => {}) // ignore audit errors

  // championship_id already loaded in the initial select — no extra query needed
  const champId2 = (match.tournament as unknown as { championship_id: string | null } | null)?.championship_id ?? null
  revalidateMatchPaths(match.tournament_id, matchId, champId2)

  return { success: true }
}

// ─────────────────────────────────────────────────────────────────────────────
// updateMatchFormat — sets per-match format override (bo3/bo5/bo7 or null to clear)
// ─────────────────────────────────────────────────────────────────────────────
export async function updateMatchFormat(
  matchId: string,
  format: MatchFormat | null,
): Promise<{ success: boolean; error?: string }> {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { success: false, error: 'Not authenticated' }

  const { data: match } = await supabase
    .from('matches')
    .select('tournament_id, status, tournament:tournaments(created_by)')
    .eq('id', matchId)
    .single()
  if (!match) return { success: false, error: 'Match not found' }
  const ownerErrFmt = assertMatchOwner(match, user.id)
  if (ownerErrFmt) return { success: false, error: ownerErrFmt }
  // Allow format changes even on completed matches — format is display metadata
  // The edit flow needs to change format BEFORE resetting scores

  const { error } = await supabase
    .from('matches')
    .update({ match_format: format })
    .eq('id', matchId)
  if (error) {
    // Column may not exist if migration v7 hasn't been run
    if (error.message?.includes('match_format') || error.code === 'PGRST204') {
      return { success: false, error: 'Run migration v7 in Supabase to enable per-match format. See schema-migration-v7-match-format.sql' }
    }
    return { success: false, error: error.message }
  }

  const { data: tRow } = await supabase
    .from('tournaments').select('championship_id').eq('id', match.tournament_id).single()
  revalidateMatchPaths(match.tournament_id, matchId, tRow?.championship_id ?? null)
  return { success: true }
}

// ─────────────────────────────────────────────────────────────────────────────
// bulkSaveGameScores — saves all games for a match in a single optimised pass.
//
// Replaces the sequential loop of saveGameScore() calls in the client.
// One DB round-trip to load, one upsert per game (can be batched), one match
// update, one revalidate — instead of N × 5 round-trips.
// ─────────────────────────────────────────────────────────────────────────────
export async function bulkSaveGameScores(
  matchId: string,
  entries: Array<{ gameNumber: number; score1: number; score2: number }>,
  /** When true, clears all existing game rows before saving (edit of a completed match).
   *  The clear happens server-side AFTER validation so data is never lost on a bad save. */
  clearExistingFirst = false,
): Promise<
  | { success: true; skippedCount: number; decidingGameNumber: number | null }
  | { success: false; error: string }
> {
  if (!entries.length) return { success: true, skippedCount: 0, decidingGameNumber: null }

  const supabase = createClient()
  const { data: { user: bulkUser } } = await supabase.auth.getUser()
  if (!bulkUser) return { success: false, error: 'Not authenticated' }

  // ── 1. Load match + existing games in parallel ──────────────────────────
  let match: Awaited<ReturnType<typeof loadMatchWithFormat>>
  let existingGames: Game[]
  try {
    ;[match, existingGames] = await Promise.all([
      loadMatchWithFormat(supabase, matchId),
      loadGames(supabase, matchId),
    ])
  } catch (e) {
    return { success: false, error: (e as Error).message }
  }
  const ownerErrBulk = assertMatchOwner(match, bulkUser.id)
  if (ownerErrBulk) return { success: false, error: ownerErrBulk }

  const lockErrBulk = rrStageLockError(match)
  if (lockErrBulk) return { success: false, error: lockErrBulk }

  const tournamentFormat = (match.tournament as unknown as { format: MatchFormat }).format
  const rawFormatBulk = (match as unknown as { match_format?: MatchFormat | null }).match_format ?? tournamentFormat
  const format: MatchFormat = (['bo1', 'bo3', 'bo5', 'bo7'] as MatchFormat[]).includes(rawFormatBulk) ? rawFormatBulk : 'bo5'
  const player1Id = match.player1_id
  const player2Id = match.player2_id
  const isTeamSubmatch = match.match_kind === 'team_submatch'
  const p1 = player1Id ?? (isTeamSubmatch ? 'TEAM_A' : null)
  const p2 = player2Id ?? (isTeamSubmatch ? 'TEAM_B' : null)

  if (!p1 || !p2) {
    return { success: false, error: 'Both players must be assigned before entering scores.' }
  }

  // ── 2. Validate ALL scores FIRST — before any DB mutations ──────────────
  // This guarantees we never delete old data and then fail to write new data.
  const sport = getSportType(match)
  for (const { gameNumber, score1, score2 } of entries) {
    const vr = validateGameScore({ score1, score2 }, sport)
    if (!vr.ok) {
      return { success: false, error: `Game ${gameNumber}: ${formatValidationErrors(vr)}` }
    }
  }

  // ── 3. Filter out games that come after match winner is decided ──────────
  // Exclude from existingGames any game numbers being overwritten by new entries,
  // so filterGamesToSave doesn't double-count wins for re-entered games.
  const incomingNums = new Set(entries.map(e => e.gameNumber))
  const priorGames   = clearExistingFirst
    ? []
    : existingGames.filter(g => !incomingNums.has(g.game_number))
  const entriesToFilter = entries.map(e => ({ game_number: e.gameNumber, score1: e.score1, score2: e.score2 }))
  const filterResult = filterGamesToSave(entriesToFilter, priorGames, format, p1, p2)
  const validEntries = filterResult.validGames.map(g => ({ gameNumber: g.game_number, score1: g.score1, score2: g.score2 }))
  const skippedCount = filterResult.skippedCount

  // If all games were skipped, we're done
  if (!validEntries.length && filterResult.skippedCount > 0) {
    return { success: true, skippedCount, decidingGameNumber: filterResult.decidingGameNumber }
  }

  // ── 4. If editing a completed match: reset atomically on the server ──────
  // Only after validation passes do we clear old data.
  if (clearExistingFirst && existingGames.length > 0) {
    const { error: delErr } = await supabase
      .from('games')
      .delete()
      .eq('match_id', matchId)
    if (delErr) return { success: false, error: `Could not reset match: ${delErr.message}` }

    const { error: resetErr } = await supabase
      .from('matches')
      .update({ status: 'pending', winner_id: null, player1_games: 0, player2_games: 0, completed_at: null })
      .eq('id', matchId)
    if (resetErr) return { success: false, error: `Could not reset match status: ${resetErr.message}` }

    existingGames = [] // cleared
  }

  // Only proceed with upsert if we have valid games
  if (validEntries.length > 0) {
    // ── 5. Upsert all VALID game rows ──────────────────────────────────────────────
    const gameRows = validEntries.map(({ gameNumber, score1, score2 }) => {
      const gameWinnerId = isTeamSubmatch ? null : deriveGameWinnerId(score1, score2, p1, p2)
      return { match_id: matchId, game_number: gameNumber, score1, score2, winner_id: gameWinnerId }
    })

    const { error: upsertErr } = await supabase
      .from('games')
      .upsert(gameRows, { onConflict: 'match_id,game_number' })
    if (upsertErr) return { success: false, error: upsertErr.message }

    // ── 6. Build final game list in memory ───────────────────────────────────
    const upsertedByNum = new Map(gameRows.map(g => [g.game_number, g]))
    const allGames: Game[] = [
      ...existingGames.filter(g => !upsertedByNum.has(g.game_number)),
      ...gameRows.map(g => ({ ...g } as unknown as Game)),
    ].sort((a, b) => a.game_number - b.game_number)

    // ── 7. Compute final match state ─────────────────────────────────────────
    const matchState = computeMatchState(allGames, format, p1, p2)
    const matchWinnerId: string | null = isTeamSubmatch
      ? null
      : matchState.outcome === 'player1_wins' ? p1
      : matchState.outcome === 'player2_wins' ? p2
      : null
    const isMatchComplete = isTeamSubmatch
      ? matchState.outcome !== 'in_progress'
      : !!matchWinnerId
    const newStatus = isMatchComplete ? 'complete' : (allGames.length > 0 ? 'live' : 'pending')

    // ── 8. Update match row ──────────────────────────────────────────────────
    const { error: matchUpdateErr } = await supabase
      .from('matches')
      .update({
        player1_games: matchState.player1Games,
        player2_games: matchState.player2Games,
        winner_id:     matchWinnerId,
        status:        newStatus,
        started_at:    match.started_at ?? new Date().toISOString(),
        completed_at:  isMatchComplete ? new Date().toISOString() : null,
      })
      .eq('id', matchId)
    if (matchUpdateErr) return { success: false, error: matchUpdateErr.message }

    // ── 9. Team submatch: update parent team_match scores ──────────────────
    if (isTeamSubmatch && isMatchComplete) {
      const { updateSubmatchResult } = await import('./teamLeague')
      await updateSubmatchResult(matchId, match.tournament_id)
    }

    // ── 10-12. Propagate winner+loser through the bracket and handle KO-final
    // tournament completion — shared with saveGameScore/saveChessResult/
    // saveCarromBoard/declareMatchWinner via propagateMatchCompletion (also
    // guards against clobbering a manually-corrected or already-played
    // downstream match — see safeAdvanceSlot).
    if (isMatchComplete) {
      const propResult = await propagateMatchCompletion(supabase, matchId, match, matchWinnerId)
      if (propResult.error) return { success: false, error: propResult.error }
    }

    // ── 13. Audit log (fire and forget) ───────────────────────────────────────
    void supabase.auth.getUser().then(({ data }: { data: { user: { id: string } | null } }) => {
      const user = data.user
      if (user) {
        void supabase.from('audit_log').insert({
          actor_id:   user.id,
          action:     clearExistingFirst ? 'edit_bulk_game_scores' : 'bulk_save_game_scores',
          table_name: 'games',
          record_id:  matchId,
          new_data:   { games_saved: validEntries.length, games_skipped: skippedCount, match_status: newStatus, match_winner: matchWinnerId },
        })
      }
    })

    // ── 14. Revalidate ─────────────────────────────────────────────────────────
    const champId = (match.tournament as unknown as { championship_id: string | null }).championship_id
    revalidateMatchPaths(match.tournament_id, matchId, champId)
  }

  return { success: true, skippedCount, decidingGameNumber: filterResult.decidingGameNumber }
}
