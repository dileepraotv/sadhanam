/**
 * scoring/engine.ts
 *
 * Pure TypeScript scoring logic — no database, no side effects.
 *
 * Table tennis scoring rules implemented here:
 *   • A game is played to 11 points minimum.
 *   • A player must win by 2 clear points (deuce rule).
 *   • In deuce (10–10), play continues until one player leads by 2.
 *     e.g. 12–10, 13–11, 25–23 are all valid game scores.
 *   • A match is best-of-K where K ∈ {3, 5, 7}.
 *   • Win condition: first to ceil(K/2) games.
 *     Bo3 → 2,  Bo5 → 3,  Bo7 → 4.
 *   • No more games may be played once the win condition is reached.
 *
 * All functions are deterministic and side-effect-free, making them
 * trivial to unit-test and safe to call from both client and server.
 */

import type {
  GameScoreInput,
  ChessResultInput,
  ComputedGame,
  ComputedMatchState,
  CanAddGameResult,
  ValidationResult,
  ValidationError,
  GameOutcome,
  MatchOutcome,
  SportRuleSet,
} from './types'
import { FORMAT_CONFIGS, SPORT_RULES, DEFAULT_SPORT } from './types'
import type { MatchFormat, Game, SportType, Tournament } from '@/lib/types'

// ─────────────────────────────────────────────────────────────────────────────
// 1. validateGameScore
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Validates a single game score against table tennis rules.
 *
 * Validation order (each check builds on the previous):
 *  1. Type/range checks (integers, non-negative)
 *  2. Tie check — equal scores must be in deuce territory (both ≥ 10)
 *  3. Winner identification — one player must have more points
 *  4. Minimum score — winner must have ≥ 11 points
 *  5. Win-by-2 — margin must be exactly 2 (enforces deuce rule)
 *
 * Returns all errors found, not just the first, so the UI can highlight
 * every problem at once.
 *
 * @example
 * validateGameScore({ score1: 11, score2: 9 })  // { ok: true }
 * validateGameScore({ score1: 12, score2: 10 }) // { ok: true }  ← deuce
 * validateGameScore({ score1: 11, score2: 10 }) // { ok: false } ← no 2-point lead
 * validateGameScore({ score1: 10, score2: 10 }) // { ok: false } ← game not finished
 * validateGameScore({ score1: 9,  score2: 7  }) // { ok: false } ← below 11
 */
export function validateGameScore(input: GameScoreInput, sport: SportType = DEFAULT_SPORT): ValidationResult {
  const rules = SPORT_RULES[sport] ?? SPORT_RULES[DEFAULT_SPORT]

  // Carrom boards and chess results use entirely different validators —
  // see validateCarromBoard / validateChessResult below. Routing a carrom/
  // chess score through the rally validator would reject nearly everything.
  if (rules.scoringModel === 'board') return validateCarromBoard(input, rules)
  if (rules.scoringModel === 'result') {
    return { ok: false, errors: [{ code: 'MISSING_PLAYER', message: 'Chess games are scored with validateChessResult, not point scores.', field: 'both' }] }
  }

  const errors: ValidationError[] = []
  const { score1, score2 } = input
  const winThreshold = rules.unitWinThreshold ?? 11
  const deuceAt       = rules.deuceAt ?? 10
  const cap           = rules.maxPoints
  const unit = rules.unitLabel.toLowerCase()

  // ── 1. Type checks ──────────────────────────────────────────────────────────
  if (!Number.isInteger(score1) || !Number.isInteger(score2)) {
    errors.push({
      code:    'SCORE_NOT_INTEGER',
      message: 'Scores must be whole numbers.',
      field:   'both',
    })
    return { ok: false, errors }   // cannot proceed without integers
  }

  if (score1 < 0) {
    errors.push({ code: 'SCORE_NEGATIVE', message: 'Player 1 score cannot be negative.', field: 'score1' })
  }
  if (score2 < 0) {
    errors.push({ code: 'SCORE_NEGATIVE', message: 'Player 2 score cannot be negative.', field: 'score2' })
  }
  if (errors.length) return { ok: false, errors }

  // ── 2. Both zero ─────────────────────────────────────────────────────────────
  if (score1 === 0 && score2 === 0) {
    return {
      ok: false,
      errors: [{ code: 'SCORE_BOTH_ZERO', message: 'A 0–0 game is not a valid result.', field: 'both' }],
    }
  }

  // ── 3. Hard cap (badminton only — table tennis has no `cap`, so this never
  // triggers for sport='table_tennis' and behavior there is unchanged) ────────
  if (cap !== undefined && (score1 > cap || score2 > cap)) {
    return {
      ok: false,
      errors: [{
        code:    'WINNER_EXCEEDS_NORMAL',
        message: `A score cannot exceed ${cap} points — the ${unit} ends automatically at ${cap}.`,
        field:   score1 > cap ? 'score1' : 'score2',
      }],
    }
  }

  // ── 4. Tie check ─────────────────────────────────────────────────────────────
  if (score1 === score2) {
    if (score1 < deuceAt) {
      // Tied below deuceAt is impossible — one player must win a point to advance
      return {
        ok: false,
        errors: [{
          code:    'SCORE_TIE_NOT_DEUCE',
          message: `A ${score1}–${score2} tie is impossible. Games can only tie at ${deuceAt}–${deuceAt} or higher (deuce).`,
          field:   'both',
        }],
      }
    }
    if (cap !== undefined && score1 >= cap) {
      // Tied at/above the cap is impossible — one side would already have won
      return {
        ok: false,
        errors: [{
          code:    'SCORE_TIE_NOT_DEUCE',
          message: `A ${score1}–${score2} tie is impossible — the ${unit} ends automatically at ${cap} points.`,
          field:   'both',
        }],
      }
    }
    // score1 === score2 ≥ deuceAt (and below any cap) → deuce, game still in progress
    return {
      ok: false,
      errors: [{
        code:    'GAME_WINNER_UNCLEAR',
        message: `At ${score1}–${score2} the game is still in progress (deuce). Enter the final score when a player leads by 2.`,
        field:   'both',
      }],
    }
  }

  // ── 5. Identify winner and loser ─────────────────────────────────────────────
  const [winnerScore, loserScore] =
    score1 > score2 ? [score1, score2] : [score2, score1]
  const margin = winnerScore - loserScore
  const winnerField: 'score1' | 'score2' = score1 > score2 ? 'score1' : 'score2'
  // BWF cap-arrival score (e.g. 30–29) is the ONE legitimate margin-of-1 finish —
  // never true for table tennis since `cap` is undefined there.
  const capWin = cap !== undefined && winnerScore === cap && loserScore === cap - 1

  // ── 6. Minimum winning score ─────────────────────────────────────────────────
  if (winnerScore < winThreshold) {
    errors.push({
      code:    'WINNER_BELOW_MINIMUM',
      message: `The winning score must be at least ${winThreshold}. Got ${winnerScore}.`,
      field:   winnerField,
    })
  }

  // ── 7. Win-by-2 rule ─────────────────────────────────────────────────────────
  // In normal play (no deuce) the margin is exactly winnerScore - loserScore.
  // In deuce (both ≥ deuceAt) the margin must be exactly 2.
  // In ALL cases, the margin must be ≥ 2 — EXCEPT the exact cap-arrival score.
  if (!capWin && margin < 2) {
    errors.push({
      code:    'LEAD_TOO_SMALL',
      message: `A game must be won by 2 clear points. The current margin is only ${margin}.`,
      field:   'both',
    })
  }

  // ── 8. Non-deuce: winner must be exactly winThreshold ────────────────────────
  // If the loser has fewer than deuceAt points, deuce never happened.
  // The game ends the moment someone reaches winThreshold, so the winner cannot
  // exceed it. e.g. 18–5 is impossible in TT — the game would have ended at 11–5.
  if (loserScore < deuceAt && winnerScore > winThreshold) {
    errors.push({
      code:    'WINNER_EXCEEDS_NORMAL',
      message: `If the opponent has ${loserScore} points, the game ends at ${winThreshold}–${loserScore}. A score of ${winnerScore}–${loserScore} is impossible — did you mean ${winThreshold}–${loserScore}?`,
      field:   winnerField,
    })
  }

  // ── 9. Deuce territory: margin must be exactly 2 ─────────────────────────────
  // In deuce (both ≥ deuceAt), margin must be EXACTLY 2 — not 3, 4, etc.
  // (A margin of 3+ means someone failed to call game at the right point.)
  // capWin always has margin=1, so it never reaches this branch (margin > 2).
  if (loserScore >= deuceAt && margin > 2) {
    errors.push({
      code:    'DEUCE_NOT_WIN_BY_TWO',
      message: `In deuce the margin must be exactly 2. Got ${winnerScore}–${loserScore} (margin ${margin}). Did you mean ${loserScore + 2}–${loserScore}?`,
      field:   'both',
    })
  }

  if (errors.length) return { ok: false, errors }
  return { ok: true }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1b. validateCarromBoard / validateChessResult
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Validates a single carrom board score.
 *
 * Unlike rally sports, only ONE side scores per board — the winner is
 * credited with the value of the loser's remaining coins (+ queen if they
 * also cleared it), so a valid board always has exactly one side at 0.
 * Per ICF/Indian Carrom Federation Laws of Carrom, a board caps at
 * `maxPointsPerBoard` (12 = 9 coins + 3pt queen, official rules).
 */
export function validateCarromBoard(input: GameScoreInput, rules: SportRuleSet): ValidationResult {
  const { score1, score2 } = input
  const cap = rules.maxPointsPerBoard ?? 12

  if (!Number.isInteger(score1) || !Number.isInteger(score2)) {
    return { ok: false, errors: [{ code: 'SCORE_NOT_INTEGER', message: 'Board points must be whole numbers.', field: 'both' }] }
  }
  if (score1 < 0 || score2 < 0) {
    return { ok: false, errors: [{ code: 'SCORE_NEGATIVE', message: 'Board points cannot be negative.', field: score1 < 0 ? 'score1' : 'score2' }] }
  }
  if (score1 === 0 && score2 === 0) {
    return { ok: false, errors: [{ code: 'SCORE_BOTH_ZERO', message: 'A board must have a winner — one side must score at least 1 point.', field: 'both' }] }
  }
  if (score1 > 0 && score2 > 0) {
    return { ok: false, errors: [{ code: 'GAME_WINNER_UNCLEAR', message: 'Only the board winner scores points in carrom — the loser\u2019s side must be 0.', field: 'both' }] }
  }
  const winnerScore = Math.max(score1, score2)
  if (winnerScore > cap) {
    return { ok: false, errors: [{ code: 'WINNER_EXCEEDS_NORMAL', message: `A board cannot exceed ${cap} points (all coins + queen).`, field: score1 > score2 ? 'score1' : 'score2' }] }
  }
  return { ok: true }
}

/** Validates a chess game result. Every choice is a legal outcome — this exists mainly for a uniform call shape with the other sports. */
export function validateChessResult(input: ChessResultInput): ValidationResult {
  if (input.outcome !== 'player1_wins' && input.outcome !== 'draw' && input.outcome !== 'player2_wins') {
    return { ok: false, errors: [{ code: 'GAME_WINNER_UNCLEAR', message: 'Choose a result: Player 1 wins, Draw, or Player 2 wins.', field: 'both' }] }
  }
  return { ok: true }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. computeMatchState
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Derives the full match state from a list of saved game rows.
 *
 * The function is intentionally forgiving about out-of-order game numbers —
 * it sorts by game_number before processing, so database insertion order
 * doesn't affect the result.
 *
 * Games beyond the deciding game are counted but flagged; this lets the UI
 * show them as "surplus" and give the admin a chance to delete them.
 *
 * @param games       Raw game rows from the database (may be empty).
 * @param format      The tournament format ('bo1' | 'bo3' | 'bo5' | 'bo7').
 * @param player1Id   UUID of player 1 (used to interpret winner_id).
 * @param player2Id   UUID of player 2.
 */
export function computeMatchState(
  games:     Game[],
  format:    MatchFormat,
  player1Id: string | null,
  player2Id: string | null,
): ComputedMatchState {
  const { gamesNeeded, maxGames } = FORMAT_CONFIGS[format] ?? FORMAT_CONFIGS['bo5']

  // Sort games by game_number ascending
  const sorted = [...games].sort((a, b) => a.game_number - b.game_number)

  let p1Games     = 0
  let p2Games     = 0
  let decidingGame: number | undefined
  const computed: ComputedGame[] = []

  for (const g of sorted) {
    // Once the match is decided, subsequent games are surplus
    if (decidingGame !== undefined) {
      // Still include them in computed so UI can display and offer deletion
      computed.push(buildComputedGame(g, player1Id, player2Id))
      continue
    }

    const cg = buildComputedGame(g, player1Id, player2Id)
    computed.push(cg)

    if (cg.outcome === 'player1_wins') p1Games++
    else if (cg.outcome === 'player2_wins') p2Games++

    if (p1Games >= gamesNeeded || p2Games >= gamesNeeded) {
      decidingGame = g.game_number
    }
  }

  let outcome: MatchOutcome = 'in_progress'
  if (p1Games >= gamesNeeded) outcome = 'player1_wins'
  else if (p2Games >= gamesNeeded) outcome = 'player2_wins'

  // Games remaining = how many more could be played before format limit
  const playedCount  = sorted.filter(g => g.game_number <= (decidingGame ?? Infinity)).length
  const gamesRemaining = outcome !== 'in_progress'
    ? 0
    : maxGames - playedCount

  return {
    player1Games: p1Games,
    player2Games: p2Games,
    outcome,
    games:        computed,
    decidingGame,
    gamesRemaining,
  }
}

/** Convert a raw DB game row into a ComputedGame. */
function buildComputedGame(
  g:         Game,
  player1Id: string | null,
  player2Id: string | null,
): ComputedGame {
  const s1 = g.score1 ?? 0
  const s2 = g.score2 ?? 0

  let outcome: GameOutcome
  if (s1 > s2) outcome = 'player1_wins'
  else outcome = 'player2_wins'   // tie → treated as p2 wins (shouldn't happen if validated)

  return {
    gameNumber: g.game_number,
    score1:     s1,
    score2:     s2,
    outcome,
    isDeuce:    s1 >= 10 && s2 >= 10,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2b. computeCarromMatchState / computeChessMatchState
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Carrom match completion is NOT "best of N boards won" — it's cumulative
 * board points racing to a target (25 pts / 8 boards by ICF default, but
 * organizer-configurable per tournament — see Tournament.carrom_board_target
 * etc). If still tied after the board cap, an extra sudden-death board is
 * required (game_number may legitimately exceed maxBoards in that case).
 */
export function computeCarromMatchState(
  games:      Game[],
  tournament: Pick<Tournament, 'carrom_board_target' | 'carrom_max_boards'>,
  player1Id:  string | null,
  player2Id:  string | null,
): ComputedMatchState {
  const rules      = SPORT_RULES.carrom
  const boardTarget = tournament.carrom_board_target ?? rules.boardTarget ?? 25
  const maxBoards    = tournament.carrom_max_boards   ?? rules.maxBoards   ?? 8

  const sorted = [...games].sort((a, b) => a.game_number - b.game_number)

  let p1Boards = 0, p2Boards = 0
  let p1Points = 0, p2Points = 0
  let decidingGame: number | undefined
  const computed: ComputedGame[] = []

  for (const g of sorted) {
    if (decidingGame !== undefined) { computed.push(buildComputedGame(g, player1Id, player2Id)); continue }

    const cg = buildComputedGame(g, player1Id, player2Id)
    computed.push(cg)
    p1Points += cg.score1
    p2Points += cg.score2
    if (cg.outcome === 'player1_wins') p1Boards++
    else if (cg.outcome === 'player2_wins') p2Boards++

    const boardsPlayed  = g.game_number
    const pointsDiffer  = p1Points !== p2Points
    // A tie — whether it's a tie exactly AT the target (e.g. both hit 25 on
    // the same board) or a tie at the board cap — is NOT a decision. Both
    // cases require an extra sudden-death board before the match is over.
    const reachedTarget = pointsDiffer && (p1Points >= boardTarget || p2Points >= boardTarget)
    const capReached    = pointsDiffer && boardsPlayed >= maxBoards
    if (reachedTarget || capReached) decidingGame = g.game_number
  }

  let outcome: MatchOutcome = 'in_progress'
  if (decidingGame !== undefined) outcome = p1Points > p2Points ? 'player1_wins' : 'player2_wins'

  const boardsPlayed  = sorted.length
  const gamesRemaining = outcome !== 'in_progress'
    ? 0
    : (boardsPlayed >= maxBoards ? 1 /* sudden-death board */ : maxBoards - boardsPlayed)

  return {
    player1Games: p1Boards,
    player2Games: p2Boards,
    player1Points: p1Points,
    player2Points: p2Points,
    outcome,
    games: computed,
    decidingGame,
    gamesRemaining,
  }
}

/**
 * Chess match state — per product decision, a chess "match" is a single
 * decisive game (Win/Draw/Loss), not best-of-N. `games[0]` (if present) is
 * the entire match.
 */
export function computeChessMatchState(
  games:     Game[],
  player1Id: string | null,
  player2Id: string | null,
): ComputedMatchState {
  const g = games.find(g => g.game_number === 1)

  if (!g) {
    return { player1Games: 0, player2Games: 0, outcome: 'in_progress', games: [], gamesRemaining: 1 }
  }

  let outcome: MatchOutcome
  let cgOutcome: GameOutcome
  if (g.is_draw) { outcome = 'draw'; cgOutcome = 'draw' }
  else if (g.winner_id && g.winner_id === player1Id) { outcome = 'player1_wins'; cgOutcome = 'player1_wins' }
  else if (g.winner_id && g.winner_id === player2Id) { outcome = 'player2_wins'; cgOutcome = 'player2_wins' }
  else { outcome = 'in_progress'; cgOutcome = 'draw' /* unreachable in practice */ }

  const computed: ComputedGame = {
    gameNumber: 1, score1: 0, score2: 0, outcome: cgOutcome, isDeuce: false, isDraw: g.is_draw,
  }

  return {
    player1Games:  outcome === 'player1_wins' ? 1 : 0,
    player2Games:  outcome === 'player2_wins' ? 1 : 0,
    outcome,
    games:         outcome === 'in_progress' ? [] : [computed],
    decidingGame:  outcome === 'in_progress' ? undefined : 1,
    gamesRemaining: outcome === 'in_progress' ? 1 : 0,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. canAddAnotherGame
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Determines whether a new game row can be saved to the database.
 *
 * Checks (in order):
 *  1. Both player slots must be filled (not TBD).
 *  2. The match must not already be complete.
 *  3. The game number must not exceed the format's maximum.
 *  4. The game number must not be beyond where the match was decided
 *     (e.g., cannot add game 4 if player already won 3–0 in Bo5).
 *
 * Always returns the next expected game_number so the UI can
 * pre-fill it without the caller doing any arithmetic.
 *
 * @param existingGames  Games already saved for this match.
 * @param format         Tournament format.
 * @param player1Id      UUID of player 1 (null → slot not yet filled).
 * @param player2Id      UUID of player 2 (null → slot not yet filled).
 * @param gameNumber     The game_number the admin is trying to save (1-based).
 */
export function canAddAnotherGame(
  existingGames: Game[],
  format:        MatchFormat,
  player1Id:     string | null,
  player2Id:     string | null,
  gameNumber:    number,
): CanAddGameResult {
  const { maxGames } = FORMAT_CONFIGS[format] ?? FORMAT_CONFIGS['bo5']
  const state        = computeMatchState(existingGames, format, player1Id, player2Id)
  const nextGameNum  = (existingGames.length > 0
    ? Math.max(...existingGames.map(g => g.game_number))
    : 0) + 1

  // 1. Players must both be assigned
  if (!player1Id || !player2Id) {
    return {
      allowed:        false,
      reason:         'Both player slots must be filled before scores can be entered.',
      nextGameNumber: nextGameNum,
    }
  }

  // 2. Match already complete
  if (state.outcome !== 'in_progress') {
    const winner = state.outcome === 'player1_wins' ? 'Player 1' : 'Player 2'
    return {
      allowed:        false,
      reason:         `The match is already complete — ${winner} won. Delete the deciding game first to make a correction.`,
      nextGameNumber: nextGameNum,
    }
  }

  // 3. Exceeds format maximum
  if (gameNumber > maxGames) {
    return {
      allowed:        false,
      reason:         `Game ${gameNumber} exceeds the maximum of ${maxGames} games for this format.`,
      nextGameNumber: nextGameNum,
    }
  }

  // 4. Beyond deciding game (shouldn't happen in normal flow, but guards corrections)
  if (state.decidingGame !== undefined && gameNumber > state.decidingGame) {
    return {
      allowed:        false,
      reason:         `The match was decided in game ${state.decidingGame}. Game ${gameNumber} should not exist.`,
      nextGameNumber: nextGameNum,
    }
  }

  return { allowed: true, nextGameNumber: nextGameNum }
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. deriveGameWinnerId
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Given a validated game score, return the winner's player ID.
 * Call this ONLY after validateGameScore returns { ok: true }.
 */
export function deriveGameWinnerId(
  score1:    number,
  score2:    number,
  player1Id: string,
  player2Id: string,
): string {
  return score1 > score2 ? player1Id : player2Id
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Convenience: formatValidationErrors
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Flatten all validation errors into a single user-facing string.
 * Useful when there is only one place to show errors (toast, alert, etc.)
 */
export function formatValidationErrors(result: ValidationResult): string {
  if (result.ok) return ''
  return result.errors.map(e => e.message).join(' ')
}

/**
 * Get errors that apply to a specific field (or to 'both' fields).
 * Useful to show field-level error messages directly below each input.
 */
export function errorsForField(
  result: ValidationResult,
  field:  'score1' | 'score2',
): ValidationError[] {
  if (result.ok) return []
  return result.errors.filter(e => e.field === field || e.field === 'both')
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. inferGameNumbersToShow
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns the list of game numbers (1-based) that should be rendered in the
 * scoring UI. Always shows ALL possible game rows at once so scores can be
 * entered for every game in a single step (Save All workflow).
 *
 * Examples:
 *   Bo5, 0 games saved        → [1, 2, 3, 4, 5]  (all rows, all empty)
 *   Bo5, games 1–3 saved      → [1, 2, 3, 4, 5]  (all rows, 1-3 filled)
 *   Bo5, match complete 3–0   → [1, 2, 3]         (only through deciding game)
 */
export function inferGameNumbersToShow(
  existingGames: Game[],
  format:        MatchFormat,
  player1Id:     string | null,
  player2Id:     string | null,
): number[] {
  const { maxGames } = FORMAT_CONFIGS[format] ?? FORMAT_CONFIGS['bo5']
  const state = computeMatchState(existingGames, format, player1Id, player2Id)

  if (state.outcome !== 'in_progress') {
    // Show only through the deciding game once the match is complete
    const upTo = state.decidingGame ?? existingGames.length
    return Array.from({ length: upTo }, (_, i) => i + 1)
  }

  // Always show all game rows so scores can be entered at once
  return Array.from({ length: maxGames }, (_, i) => i + 1)
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. filterGamesToSave
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Determines which games from a list should actually be saved to the database.
 *
 * When a user enters multiple game scores at once, some might come after
 * the match winner is already decided. This function filters them out.
 *
 * Example: Best of 3, user enters all 3 games
 *   - Game 1: Player A 11–9
 *   - Game 2: Player A 11–8  ← Player A now has 2 wins (match decided)
 *   - Game 3: [ignored, would be discarded]
 *
 * Uses the existing games plus newly entered ones to compute cumulative wins.
 *
 * @param gamesToSave       Games the user entered (not yet in DB)
 * @param existingGames     Games already in database
 * @param format            Match format (Bo3, Bo5, Bo7)
 * @param player1Id         Player 1 ID (null → TBD)
 * @param player2Id         Player 2 ID (null → TBD)
 * @returns Object with:
 *   - validGames: Games that should be saved (up to match decision point)
 *   - skippedCount: How many games were skipped
 *   - matchWonByPlayer1: true if player 1 wins; false if player 2; null if incomplete
 */
export function filterGamesToSave(
  gamesToSave:   Array<{ game_number: number; score1: number; score2: number }>,
  existingGames: Game[],
  format:        MatchFormat,
  player1Id:     string | null,
  player2Id:     string | null,
): {
  validGames: Array<{ game_number: number; score1: number; score2: number }>
  skippedCount: number
  matchWonByPlayer1: boolean | null
  decidingGameNumber: number | null
} {
  const { gamesNeeded } = FORMAT_CONFIGS[format] ?? FORMAT_CONFIGS['bo5']

  // Start with cumulative wins from existing games
  const existingState = computeMatchState(existingGames, format, player1Id, player2Id)
  let p1Wins = existingState.player1Games
  let p2Wins = existingState.player2Games

  const validGames: typeof gamesToSave = []
  let skippedCount = 0
  let decidingGameNumber: number | null = null
  let matchWonByPlayer1: boolean | null = null

  for (const game of gamesToSave) {
    // If match is already decided, skip this and remaining games
    if (p1Wins >= gamesNeeded || p2Wins >= gamesNeeded) {
      skippedCount++
      continue
    }

    // Include this game
    validGames.push(game)

    // Update cumulative wins
    if (game.score1 > game.score2) {
      p1Wins++
    } else {
      p2Wins++
    }

    // Check if match is now decided
    if (p1Wins >= gamesNeeded) {
      decidingGameNumber = game.game_number
      matchWonByPlayer1 = true
    } else if (p2Wins >= gamesNeeded) {
      decidingGameNumber = game.game_number
      matchWonByPlayer1 = false
    }
  }

  return {
    validGames,
    skippedCount,
    matchWonByPlayer1,
    decidingGameNumber,
  }
}
