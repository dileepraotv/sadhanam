'use server'

/**
 * actions/roundRobin.ts
 *
 * Round-robin specific operations.
 *
 * Relationship to existing roundrobin.ts:
 *   The old `src/lib/actions/roundrobin.ts` contains createRoundRobinStage,
 *   assignPlayersToGroups, etc. — retained for backward compat.
 *   THIS file is the new clean API called by the multi-stage UI:
 *     • generateGroups     — snake-seeds players into rr_groups
 *     • generateFixtures   — circle-method schedule → match rows
 *     • getStageData       — SSR: loads stage + groups + matches + standings
 *
 * Data flow:
 *   Admin configures → createRRStage (stages.ts)
 *   Players added   → generateGroups (this file) → rr_group_members rows
 *   Fixtures gen'd  → generateFixtures (this file) → matches rows
 *   Scores entered  → existing saveGameScore (matches.ts) — unchanged
 *   Standings view  → getStageData (this file) → computeAllGroupStandings (standings.ts)
 */

import { revalidatePath }  from 'next/cache'
import { createClient }    from '@/lib/supabase/server'
import type { MatchFormat, Stage, RRStageConfig, SportType } from '@/lib/types'
import { generateMultiGroupSchedule } from '@/lib/roundrobin/scheduler'
import {
  computeAllGroupStandings,
  groupProgress,
} from '@/lib/roundrobin/standings'
import type { RRGroup, GroupStandings } from '@/lib/roundrobin/types'
import { BYE_PLAYER_ID } from '@/lib/roundrobin/types'
import { revalidateTournamentPaths } from '@/lib/actions/stages'
import { assignSeededPlayersToGroups, pickClubAwareGroup, recordClub } from '@/lib/roundrobin/seeding'

// ─────────────────────────────────────────────────────────────────────────────
// generateGroups
// Distributes players into rr_groups using a three-pass algorithm.
//
// Group count invariant ("fill-then-spill"):
//   The UI computes numGroups = floor(N / PPG) so that NO group is ever
//   smaller than the requested PPG.  Leftover players (N mod PPG) are
//   distributed one-per-group, making some groups PPG+1 rather than
//   creating an under-sized group.  This function receives the already-
//   created rr_groups rows and simply fills them evenly.
//
//  Pass 1 — Preferred groups (from Excel upload)
//    Players with preferred_group set are placed into their designated group
//    first (1=A, 2=B, …). If a preferred_group is out of range it is ignored.
//
//  Pass 2 — Sport-aware seed placement (src/lib/roundrobin/seeding.ts)
//    table_tennis  — "Modified Snake" (ITTF): seeds 1..G go directly to
//      Groups 1..G in order; every later band of G seeds gives each group
//      exactly one player from that band, but which seed lands where is
//      drawn by lot (randomized) rather than fixed alternation.
//    badminton     — BWF draw: Seed 1 -> Group A, Seed 2 -> Group B (fixed);
//      seeds 3-4, 5-8, 9-16, … are drawn by lot into the remaining group
//      tops (band size doubling) until every group has one seed.
//    Both sports apply best-effort club/association separation — a same-club
//    clash is avoided when an alternative eligible group exists.
//
//  Pass 3 — Remaining unseeded players round-robin into remaining slots
//    Shuffled randomly, then assigned cyclically so no group is starved,
//    with the same best-effort club-separation preference as Pass 2.
//
// Idempotent: clears existing member rows before inserting.
// ─────────────────────────────────────────────────────────────────────────────
export async function generateGroups(
  stageId:      string,
  tournamentId: string,
  rngSeed?:     number,   // optional deterministic shuffle seed (for tests)
): Promise<{ error?: string }> {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  // Load groups for this stage, and the tournament's sport (drives seeding method)
  const [groupsRes, tournamentRes] = await Promise.all([
    supabase.from('rr_groups').select('id, group_number').eq('stage_id', stageId).order('group_number'),
    supabase.from('tournaments').select('sport_type').eq('id', tournamentId).maybeSingle(),
  ])
  const { data: groups, error: grpErr } = groupsRes
  const sport: SportType = (tournamentRes.data?.sport_type as SportType | undefined) ?? 'table_tennis'

  if (grpErr || !groups?.length) return { error: 'No groups found for this stage' }

  // Load all players WITH preferred_group + club (best-effort club/association separation)
  const { data: players, error: pErr } = await supabase
    .from('players')
    .select('id, name, seed, preferred_group, club')
    .eq('tournament_id', tournamentId)

  if (pErr) return { error: pErr.message }
  if (!players?.length) return { error: 'No players found. Add players first.' }

  const G        = groups.length
  const groupIds = groups.map(g => g.id)

  // Build assignment map: groupId → [playerId, …]
  const groupAssign: Map<string, string[]> = new Map(groups.map(g => [g.id, []]))
  // Tracks which clubs already have a player in each group, for best-effort separation.
  const groupClubs: Map<string, Set<string>> = new Map()

  // ── PASS 1: Honour preferred_group from Excel ─────────────────────────────
  const unassigned: typeof players = []
  for (const p of players) {
    const pg = p.preferred_group
    if (pg != null && pg >= 1 && pg <= G) {
      // Convert 1-based preferred_group → group index
      const targetId = groupIds[pg - 1]
      groupAssign.get(targetId)!.push(p.id)
      recordClub(targetId, p.club ?? null, groupClubs)
    } else {
      unassigned.push(p)
    }
  }

  // ── PASS 2 + 3: Distribute remaining players ────────────────────────────────
  // Strategy: assign each unassigned player to the group with the most room,
  // using round-robin to break ties evenly — this prevents lower-indexed groups
  // from being over-favoured when multiple groups are at the same size.
  //
  // Over-filled preferred groups are excluded from further assignments unless
  // every other group is already at the global ceil target.

  const totalPlayers = players.length
  // Maximum players per group: ceil(total / numGroups).
  const globalCeil   = Math.ceil(totalPlayers / G)

  // ── Sport-aware seed placement (Modified Snake / BWF draw, see seeding.ts) ──
  const remainingSeeded   = unassigned
    .filter(p => p.seed != null)
    .sort((a, b) => a.seed! - b.seed!)
    .map(p => ({ id: p.id, seed: p.seed!, club: p.club ?? null }))
  const remainingUnseeded = unassigned.filter(p => p.seed == null)
  shuffleArray(remainingUnseeded, rngSeed)

  const rng = rngSeed !== undefined ? mulberry32(rngSeed + 1) : Math.random
  const seededPlacements = assignSeededPlayersToGroups(sport, remainingSeeded, groupIds, groupClubs, rng)
  for (const [gid, pids] of seededPlacements) {
    groupAssign.get(gid)!.push(...pids)
  }

  // ── Round-robin fill for unseeded players (club-aware) ────────────────────
  let rrTie = 0
  function pickBestGroup(playerId: string, club: string | null) {
    const eligible = groupIds.filter(gid => groupAssign.get(gid)!.length < globalCeil)
    const pool     = eligible.length ? eligible : groupIds
    const minSize  = Math.min(...pool.map(gid => groupAssign.get(gid)!.length))
    const smallest = pool.filter(gid => groupAssign.get(gid)!.length === minSize)
    const defaultChoice = smallest[rrTie % smallest.length]
    rrTie++
    const chosen = pickClubAwareGroup(smallest, club, groupClubs, defaultChoice)
    groupAssign.get(chosen)!.push(playerId)
    recordClub(chosen, club, groupClubs)
  }

  for (const p of remainingUnseeded) pickBestGroup(p.id, p.club ?? null)

  // ── Validate: every group must have ≥ 2 players to be playable ───────────
  // With the fill-then-spill algorithm this should never fire (the UI prevents
  // it), but guard defensively in case of API calls bypassing the UI.
  for (const [gid, pids] of groupAssign) {
    if (pids.length < 2) {
      const grp = groups.find(g => g.id === gid)
      return { error: `Group ${grp?.group_number ?? '?'} has only ${pids.length} player(s) — reduce the number of groups or add more players.` }
    }
  }

  // ── Write to DB ───────────────────────────────────────────────────────────
  await supabase.from('rr_group_members').delete().in('group_id', groupIds)

  const memberRows: { group_id: string; player_id: string }[] = []
  for (const [groupId, pids] of groupAssign) {
    for (const pid of pids) memberRows.push({ group_id: groupId, player_id: pid })
  }

  const { error: insErr } = await supabase.from('rr_group_members').insert(memberRows)
  if (insErr) return { error: insErr.message }

  await revalidateTournamentPaths(supabase, tournamentId)
  return {}
}

// ─────────────────────────────────────────────────────────────────────────────
// generateFixtures
// Reads group membership from DB, runs the circle-method scheduler,
// and inserts all fixtures as match rows (match_kind='round_robin').
// Idempotent: deletes existing RR matches for this stage first.
//
// Uniqueness guarantee:
//   (tournament_id, round, match_number) is unique.
//   We start match_number from max(existing)+1 to avoid collisions with
//   any KO matches that may already exist.
// ─────────────────────────────────────────────────────────────────────────────
export async function generateFixtures(
  stageId:      string,
  tournamentId: string,
): Promise<{ error?: string; matchCount?: number }> {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  // Parallelize: stage config, group membership, and max match_number are independent
  const [stageRes2, groupRes2, maxRow] = await Promise.all([
    supabase.from('stages').select('id, config').eq('id', stageId).single(),
    supabase.from('rr_groups')
      .select('id, name, group_number, rr_group_members(player_id)')
      .eq('stage_id', stageId).order('group_number'),
    supabase.from('matches')
      .select('match_number')
      .eq('tournament_id', tournamentId)
      .order('match_number', { ascending: false })
      .limit(1)
      .maybeSingle()
      .then(r => r.data),
  ])

  const stage = stageRes2.data
  if (!stage) return { error: 'Stage not found' }

  const cfg = stage.config as RRStageConfig
  const matchFormat: MatchFormat = cfg.matchFormat ?? 'bo3'

  const groups = groupRes2.data
  const grpErr = groupRes2.error

  if (grpErr || !groups?.length) return { error: 'No groups found. Generate groups first.' }

  // Validate all groups have ≥2 members
  for (const g of groups) {
    const members = (g.rr_group_members as { player_id: string }[])
    if (members.length < 2) {
      return { error: `Group ${g.group_number} has ${members.length} player(s). Each group needs at least 2.` }
    }
  }

  const matchNumOffset = maxRow?.match_number ?? 0

  // Build schedule
  const groupsInput = groups.map(g => ({
    groupNumber: g.group_number,
    playerIds:   (g.rr_group_members as { player_id: string }[]).map(m => m.player_id),
  }))

  let fixtures: ReturnType<typeof generateMultiGroupSchedule>
  try {
    fixtures = generateMultiGroupSchedule(groupsInput, matchNumOffset)
  } catch (e) {
    return { error: (e as Error).message }
  }

  const groupIdByNumber: Map<number, string> = new Map(groups.map(g => [g.group_number, g.id]))

  // Build match rows
  const matchRows = fixtures.map(f => {
    const groupId = groupIdByNumber.get(f.groupIndex + 1) ?? null
    return {
      tournament_id:  tournamentId,
      stage_id:       stageId,
      group_id:       groupId,
      round:          f.round,
      match_number:   f.matchNumber,
      player1_id:     f.player1Id === BYE_PLAYER_ID ? null : f.player1Id,
      player2_id:     f.player2Id === BYE_PLAYER_ID ? null : f.player2Id,
      player1_games:  0,
      player2_games:  0,
      winner_id:      null,
      status:         f.isBye ? 'bye' : 'pending',
      match_kind:     'round_robin',
      round_name:     `Match ${f.matchNumber}`,
      // Was previously omitted — match.match_format defaulted to null, which
      // falls back to the TOURNAMENT's top-level format (e.g. 'bo5') on the
      // scoring page, silently ignoring whatever Best-of-N the admin picked
      // in the Stage 1 config panel (RRConfigPanel). Write it explicitly so
      // each generated match honours the stage's chosen match format.
      match_format:   matchFormat,
    }
  })

  // Idempotent: delete existing RR matches for this stage
  await supabase.from('matches')
    .delete()
    .eq('tournament_id', tournamentId)
    .eq('stage_id', stageId)
    .eq('match_kind', 'round_robin')

  const { error: insErr } = await supabase.from('matches').insert(matchRows)
  if (insErr) return { error: insErr.message }

  // Activate stage + tournament
  await supabase.from('stages').update({ status: 'active' }).eq('id', stageId)
  await supabase.from('tournaments')
    .update({ status: 'active', published: true })
    .eq('id', tournamentId)
    .eq('status', 'setup')

  await revalidateTournamentPaths(supabase, tournamentId)
  return { matchCount: matchRows.length }
}

// ─────────────────────────────────────────────────────────────────────────────
// getStageData
// SSR loader: returns everything needed to render the Stage 1 Groups tab.
// Called from the server component, not from client actions.
// ─────────────────────────────────────────────────────────────────────────────
export async function getStageData(
  tournamentId: string,
  stageId:      string,
): Promise<{
  stage:       Stage | null
  groups:      Array<RRGroup & { playerIds: string[] }>
  standings:   GroupStandings[]
  progress:    { completed: number; total: number; allDone: boolean }
  hasScores:   boolean
} | null> {
  const supabase = createClient()

  // All three dependent queries share the same stageId/tournamentId — run in parallel.
  const [stageRes, groupRes, matchRes, playerRes] = await Promise.all([
    supabase.from('stages').select('*').eq('id', stageId).maybeSingle(),
    supabase.from('rr_groups')
      .select('id, stage_id, name, group_number, rr_group_members(player_id)')
      .eq('stage_id', stageId).order('group_number'),
    supabase.from('matches')
      .select('*, player1:player1_id(id,name,seed,club,partner_name), player2:player2_id(id,name,seed,club,partner_name), winner:winner_id(id,name,seed,club,partner_name), games(id,game_number,score1,score2,winner_id,created_at,updated_at)')
      .eq('tournament_id', tournamentId).eq('stage_id', stageId)
      .order('round').order('match_number'),
    supabase.from('players').select('*').eq('tournament_id', tournamentId),
  ])

  const stage = stageRes.data
  if (!stage) return null

  const cfg = stage.config as RRStageConfig

  const groups: Array<RRGroup & { playerIds: string[] }> = (groupRes.data ?? []).map(g => ({
    id:          g.id,
    stageId:     g.stage_id,
    name:        g.name,
    groupNumber: g.group_number,
    playerIds:   (g.rr_group_members as { player_id: string }[]).map(m => m.player_id),
  }))

  if (!groups.length) {
    return {
      stage:     stage as unknown as Stage,
      groups:    [],
      standings: [],
      progress:  { completed: 0, total: 0, allDone: false },
      hasScores: false,
    }
  }

  const matchList = (matchRes.data ?? []) as unknown as import('@/lib/types').Match[]
  const players   = playerRes.data

  const allGames = matchList.flatMap(m => m.games ?? [])
  const hasScores = allGames.some(g => g.score1 != null || g.score2 != null)

  // Compute standings using pure engine
  const standings = computeAllGroupStandings(
    groups,
    (players ?? []) as unknown as import('@/lib/types').Player[],
    matchList,
    allGames,
    cfg.advanceCount ?? 2,
  )

  const progress = groupProgress(matchList)

  return {
    stage:     stage as unknown as Stage,
    groups,
    standings,
    progress,
    hasScores,
  }
}

// ── Utility: deterministic Fisher-Yates shuffle ───────────────────────────────

function mulberry32(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s += 0x6d2b79f5
    let z = s
    z = Math.imul(z ^ (z >>> 15), z | 1)
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61)
    return ((z ^ (z >>> 14)) >>> 0) / 0xffffffff
  }
}

function shuffleArray<T>(arr: T[], seed?: number): void {
  const rng = seed !== undefined ? mulberry32(seed) : Math.random
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
}
