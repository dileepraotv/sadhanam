'use client'
// cache-bust: 1773802195

/**
 * PublicMultiStageClient.tsx
 *
 * Audience-facing view for multi-stage (RR → KO) tournaments.
 *
 * Architecture:
 *   • Shares the same useRealtimeTournament hook as PublicTournamentClient —
 *     the hook's filter is `tournament_id=eq.${id}` which already covers
 *     both RR and KO matches (they're all in the matches table).
 *   • When a match Realtime event arrives, we re-compute RR standings
 *     from the updated match list (pure client-side, no extra DB call).
 *   • KO bracket uses the existing BracketView component unchanged.
 *
 * Tabs:
 *   "Groups"   — RR standings tables + fixture lists per group, live-updating
 *   "Knockout" — BracketView, live-updating (visible only after Stage 2 exists)
 */

import { useMemo, useState } from 'react'
import { Trophy, Users, ChevronRight, Swords } from 'lucide-react'
import { WinnerTrophy, matchStatusClasses } from '@/components/shared/MatchUI'
import { sportUi, type SportUiClasses } from '@/components/shared/SportBadge'
import { cn, playerDisplayName }  from '@/lib/utils'
import type { Tournament, Match, Player, Stage, RRStageConfig } from '@/lib/types'
import type { RRGroup, GroupStandings } from '@/lib/roundrobin/types'
import { computeAllGroupStandings } from '@/lib/roundrobin/standings'
import { BracketView }             from '@/components/bracket/BracketView'
import { useRealtimeTournament }   from '@/lib/realtime/useRealtimeTournament'

interface Props {
  tournament:     Tournament
  initialMatches: Match[]
  players:        Player[]
  rrStage:        Stage | null
  rrGroups:       RRGroup[]
  advanceCount:   number
  allowBestThird?: boolean
  bestThirdCount?: number
}

export function PublicMultiStageClient({
  tournament,
  initialMatches,
  players,
  rrStage,
  rrGroups,
  advanceCount,
  allowBestThird = false,
  bestThirdCount = 0,
}: Props) {
  const { matches } = useRealtimeTournament(tournament, initialMatches)

  const [activeTab, setActiveTab] = useState<'groups' | 'knockout'>('groups')

  const rrMatches = useMemo(
    () => matches.filter(m => m.match_kind === 'round_robin'),
    [matches],
  )
  const koMatches = useMemo(
    () => matches.filter(m => m.match_kind === 'knockout' || !m.match_kind),
    [matches],
  )

  // Recompute standings live on every match update — pure, fast
  const standings: GroupStandings[] = useMemo(() => {
    if (!rrGroups.length) return []
    const allGames = rrMatches.flatMap(m => m.games ?? [])
    return computeAllGroupStandings(rrGroups, players, rrMatches, allGames, advanceCount)
  }, [rrGroups, players, rrMatches, advanceCount])

  const hasKO          = tournament.stage2_bracket_generated
  const stage1Complete = tournament.stage1_complete

  const rrLive = rrMatches.some(m => m.status === 'live')
  const koLive = koMatches.some(m => m.status === 'live')

  return (
    <div className="page-content">
      {/* Stage status banner */}
      {stage1Complete && !hasKO && (
        <div className="mb-4 rounded-xl bg-amber-50 border border-amber-200 px-4 py-3 flex items-center gap-3">
          <Trophy className="h-4 w-4 text-amber-500 shrink-0" />
          <p className="text-sm text-amber-800 font-medium">
            Group stage complete — knockout bracket coming soon.
          </p>
        </div>
      )}

      {/* Tab switcher — white surface so tabs are visible on the orange page background */}
      <div className="border-b border-border/60 -mx-4 sm:mx-0 px-4 py-3">
        <div className="flex gap-2">
        <button
          onClick={() => setActiveTab('groups')}
          className={cn(
            'flex items-center gap-1.5 px-4 py-2 rounded-full text-sm font-semibold border transition-colors',
            activeTab === 'groups'
              ? 'bg-primary text-primary-foreground border-primary'
              : 'bg-card text-foreground border-border hover:border-orange-400',
          )}
        >
          <Users className="h-3.5 w-3.5" />
          Groups
          {rrLive && <span className="h-1.5 w-1.5 rounded-full bg-red-400 animate-pulse" />}
        </button>

        <button
          onClick={() => hasKO && setActiveTab('knockout')}
          className={cn(
            'flex items-center gap-1.5 px-4 py-2 rounded-full text-sm font-semibold border transition-colors',
            !hasKO && 'opacity-40 cursor-not-allowed',
            activeTab === 'knockout' && hasKO
              ? 'bg-orange-500 text-white border-orange-500'
              : hasKO
                ? 'bg-card text-foreground border-border hover:border-orange-400'
                : 'bg-card text-muted-foreground border-border',
          )}
          title={hasKO ? undefined : 'Knockout bracket not yet generated'}
        >
          <Trophy className="h-3.5 w-3.5" />
          Knockout
          {koLive && <span className="h-1.5 w-1.5 rounded-full bg-red-400 animate-pulse" />}
        </button>
        </div>
      </div>

      {activeTab === 'groups' && (
        <PublicGroupsView
          standings={standings}
          allMatches={rrMatches}
          advanceCount={advanceCount}
          allowBestThird={allowBestThird}
          bestThirdCount={bestThirdCount}
          stage1Complete={stage1Complete ?? false}
          ui={sportUi(tournament.sport_type)}
        />
      )}

      {activeTab === 'knockout' && hasKO && (
        <div className="surface-card p-4 sm:p-6">
          <BracketView
            tournament={tournament}
            matches={koMatches}
            isAdmin={false}
            rrStandings={standings}
            rrMatches={rrMatches}
            rrAdvanceCount={advanceCount}
            rrAllowBestThird={allowBestThird}
            rrBestThirdCount={bestThirdCount}
          />
        </div>
      )}
    </div>
  )
}

// ── Groups view ────────────────────────────────────────────────────────────────

function PublicGroupsView({
  standings,
  allMatches,
  advanceCount,
  allowBestThird,
  bestThirdCount,
  stage1Complete,
  ui,
}: {
  standings:      GroupStandings[]
  allMatches:     Match[]
  advanceCount:   number
  allowBestThird: boolean
  bestThirdCount: number
  stage1Complete: boolean
  ui:             SportUiClasses
}) {
  const [activeGroup, setActiveGroup] = useState(0)

  if (!standings.length) {
    return (
      <div className="surface-card p-8 text-center">
        <Users className="h-8 w-8 text-muted-foreground/40 mx-auto mb-2" />
        <p className="text-muted-foreground text-sm">Groups not yet drawn.</p>
      </div>
    )
  }

  const { group, standings: groupRows } = standings[activeGroup]
  const groupMatches = allMatches.filter(m => m.group_id === group.id && m.status !== 'bye')
  const matchdays    = Array.from(new Set(groupMatches.map(m => m.round))).sort((a, b) => a - b)

  // Identify best-third players across ALL groups (for the amber highlight)
  const allThirds = standings
    .map(gs => gs.standings.find(s => s.rank === advanceCount + 1))
    .filter(Boolean)
    .sort((a, b) => {
      if (b!.wins !== a!.wins) return b!.wins - a!.wins
      if (b!.gameDifference !== a!.gameDifference) return b!.gameDifference - a!.gameDifference
      return b!.pointsDifference - a!.pointsDifference
    })
  const bestThirdIds = new Set(
    allowBestThird ? allThirds.slice(0, bestThirdCount).map(s => s!.playerId) : [],
  )

  return (
    <div className="flex flex-col gap-6">
      {/* Group selector — rich cards matching admin view */}
      <div className="flex flex-wrap gap-2">
        {standings.map((gs, idx) => {
          const played  = gs.standings.some(s => s.matchesPlayed > 0)
          const allDone = gs.standings.length > 0 && gs.standings.every(s =>
            s.matchesPlayed === gs.standings.length - 1
          )
          const isActive = activeGroup === idx
          return (
            <button
              key={gs.group.id}
              onClick={() => setActiveGroup(idx)}
              className={cn(
                'flex flex-col gap-2 px-4 py-3 rounded-xl border text-left transition-all min-w-[140px]',
                isActive
                  ? 'bg-orange-500 text-white border-orange-500 shadow-md shadow-orange-200/40 dark:shadow-orange-900/20'
                  : 'bg-card text-foreground border-border hover:border-orange-400 hover:shadow-sm',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-bold">{gs.group.name}</span>
                {allDone && <span className={cn('text-[10px] font-bold', isActive ? 'text-white/80' : 'text-emerald-500')}>✓ Done</span>}
                {!allDone && played && <span className={cn('h-2 w-2 rounded-full shrink-0 animate-pulse', isActive ? 'bg-white/60' : 'bg-orange-400')} />}
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                {gs.standings.slice(0, 6).map((s, si) => (
                  <span key={s.playerId} title={s.playerName}
                    className={cn(
                      'text-[10px] font-medium truncate max-w-[70px]',
                      isActive ? 'text-white/90' : 'text-muted-foreground',
                    )}>
                    <span className={cn('font-mono opacity-60 mr-0.5', isActive ? 'text-white/60' : '')}>{si + 1}.</span>{s.playerName.split(' ')[0]}
                  </span>
                ))}
                {gs.standings.length > 6 && (
                  <span className={cn('text-[10px]', isActive ? 'text-white/60' : 'text-muted-foreground/50')}>
                    +{gs.standings.length - 6}
                  </span>
                )}
              </div>
            </button>
          )
        })}
      </div>

      <div className="surface-card overflow-hidden">
        {/* Standings */}
        <div className="p-4 sm:p-6">
          <h3 className="text-xs font-semibold uppercase tracking-widest text-muted-foreground mb-4">
            Standings — {group.name}
          </h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border">
                  {['#','Player','MP','W','L','GD','PD'].map(h => (
                    <th key={h} className={cn(
                      'py-2 text-xs text-muted-foreground font-medium',
                      h === 'Player' ? 'text-left pr-3' : 'text-center px-2',
                      h === 'PD' && 'hidden sm:table-cell',
                    )}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {groupRows.map(s => {
                  const qualifies   = s.rank <= advanceCount
                  const isBestThird = !qualifies && bestThirdIds.has(s.playerId)

                  return (
                    <tr
                      key={s.playerId}
                      className={cn(
                        'border-b border-border/40 last:border-0 transition-colors',
                        qualifies   && 'bg-green-50/60 dark:bg-green-950/20',
                        isBestThird && 'bg-amber-50/60 dark:bg-amber-950/20',
                      )}
                    >
                      <td className="py-2.5 pr-3 text-center">
                        <span className={cn(
                          'inline-flex items-center justify-center h-5 w-5 rounded-full text-xs font-bold',
                          qualifies   && 'bg-green-500 text-white',
                          isBestThird && 'bg-amber-400 text-white',
                          !qualifies && !isBestThird && 'bg-muted text-muted-foreground',
                        )}>
                          {s.rank}
                        </span>
                      </td>
                      <td className="py-2.5 pr-3">
                        <div className="flex items-center gap-1.5">
                          {s.playerSeed && (
                            <span className="seed-badge shrink-0">{s.playerSeed}</span>
                          )}
                          <span className="font-medium text-foreground">{s.playerName}</span>
                          {s.playerClub && (
                            <span className="text-xs text-muted-foreground hidden sm:inline">
                              {s.playerClub}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-2 text-center tabular-nums text-muted-foreground text-xs">{s.matchesPlayed}</td>
                      <td className="py-2.5 px-2 text-center tabular-nums font-semibold text-green-700 dark:text-green-400">{s.wins}</td>
                      <td className="py-2.5 px-2 text-center tabular-nums text-red-600 dark:text-red-400">{s.losses}</td>
                      <td className="py-2.5 px-2 text-center tabular-nums">
                        <span className={cn(
                          'font-medium text-sm',
                          s.gameDifference > 0 ? 'text-green-700 dark:text-green-400' :
                          s.gameDifference < 0 ? 'text-red-600 dark:text-red-400' :
                          'text-muted-foreground',
                        )}>
                          {s.gameDifference > 0 ? '+' : ''}{s.gameDifference}
                        </span>
                      </td>
                      <td className="py-2.5 px-2 text-center tabular-nums hidden sm:table-cell">
                        <span className={cn(
                          'text-xs',
                          s.pointsDifference > 0 ? 'text-green-700 dark:text-green-400' :
                          s.pointsDifference < 0 ? 'text-red-600 dark:text-red-400' :
                          'text-muted-foreground',
                        )}>
                          {s.pointsDifference > 0 ? '+' : ''}{s.pointsDifference}
                        </span>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          {/* Legend */}
          <div className="flex flex-wrap gap-4 mt-3 pt-3 border-t border-border/40">
            <div className="flex items-center gap-1.5">
              <div className="h-3 w-3 rounded-sm bg-green-500 opacity-70" />
              <span className="text-xs text-muted-foreground">Qualifies (top {advanceCount})</span>
            </div>
            {allowBestThird && bestThirdCount > 0 && (
              <div className="flex items-center gap-1.5">
                <div className="h-3 w-3 rounded-sm bg-amber-400 opacity-70" />
                <span className="text-xs text-muted-foreground">
                  Best-third ({bestThirdCount} across all groups)
                </span>
              </div>
            )}
            <div className="flex items-center gap-1.5 ml-auto">
              <span className="text-xs text-muted-foreground">
                MP = matches played · GD = game diff · PD = point diff
              </span>
            </div>
          </div>
        </div>

        {/* Divider */}
        <div className="border-t border-border/40" />

        {/* Fixtures */}
        <div className="p-4 sm:p-6">
          <h3 className="text-xs font-semibold uppercase tracking-widest text-muted-foreground mb-4">
            Fixtures — {group.name}
          </h3>
          {matchdays.length === 0 ? (
            <p className="text-sm text-muted-foreground">Fixtures not yet generated.</p>
          ) : (
            <div className="flex flex-col gap-4">
              {matchdays.map(day => (
                <div key={day}>
                  <p className="text-xs font-semibold text-orange-600 dark:text-orange-400 mb-2">Round {day}</p>
                  <div className="flex flex-col gap-1.5">
                    {groupMatches
                      .filter(m => m.round === day)
                      .map(m => <PublicFixtureRow key={m.id} match={m} ui={ui} />)
                    }
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ── Fixture row (public, no links) ─────────────────────────────────────────────

function PublicFixtureRow({ match: m, ui }: { match: Match; ui: SportUiClasses }) {
  const isComplete = m.status === 'complete'
  const isLive     = m.status === 'live'
  const p1Won      = isComplete && m.winner_id === m.player1_id
  const p2Won      = isComplete && m.winner_id === m.player2_id

  const games = m.games
    ? [...m.games].sort((a, b) => a.game_number - b.game_number).filter(g => g.score1 != null)
    : []
  const isDeclared = isComplete && games.length === 0

  return (
    <div className={cn(
      'rounded-lg border text-sm',
      isComplete && cn(ui.bgFaint, 'border-border/40'),
      isLive     && 'border-orange-400/70 bg-orange-50/50 dark:bg-orange-950/15 shadow-sm',
      !isComplete && !isLive && 'bg-card border-border',
    )}>
      <div className="px-3 py-2">
        {/* Player 1 row */}
        <div className={cn(
          'flex items-center gap-2 py-1 px-1 rounded',
          p1Won && cn(ui.borderLight, ui.bgSoft, 'border'),
        )}>
          <WinnerTrophy show={p1Won} size="sm" />
          <span className={cn(
            'flex-1 min-w-0 truncate text-xs',
            p1Won ? 'font-bold text-foreground' : p2Won ? 'font-normal text-muted-foreground' : 'font-medium text-foreground',
          )}>{playerDisplayName(m.player1)}</span>
          {(isComplete || isLive) && (
            <span className={cn(
              'font-mono font-bold tabular-nums w-5 text-right shrink-0 text-xs',
              p1Won ? 'text-foreground' : 'text-muted-foreground/50',
            )}>{m.player1_games}</span>
          )}
        </div>

        {/* Divider */}
        <div className="border-b border-border/30 mx-1 my-0.5" />

        {/* Player 2 row */}
        <div className={cn(
          'flex items-center gap-2 py-1 px-1 rounded',
          p2Won && cn(ui.borderLight, ui.bgSoft, 'border'),
        )}>
          <WinnerTrophy show={p2Won} size="sm" />
          <span className={cn(
            'flex-1 min-w-0 truncate text-xs',
            p2Won ? 'font-bold text-foreground' : p1Won ? 'font-normal text-muted-foreground' : 'font-medium text-foreground',
          )}>{playerDisplayName(m.player2)}</span>
          {(isComplete || isLive) && (
            <span className={cn(
              'font-mono font-bold tabular-nums w-5 text-right shrink-0 text-xs',
              p2Won ? 'text-foreground' : 'text-muted-foreground/50',
            )}>{m.player2_games}</span>
          )}
        </div>
      </div>

      {/* Game chips at bottom */}
      {games.length > 0 && (
        <div className="flex gap-1 px-3 pb-2 flex-wrap border-t border-border/20 pt-1.5">
          {games.map((g, i) => {
            const p1WonGame = g.winner_id === m.player1_id
            return (
              <span key={g.id ?? i} className={cn(
                'text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded border tabular-nums',
                p1WonGame
                  ? cn(ui.bgLight, ui.borderLight, ui.text)
                  : 'bg-muted/40 border-border/30 text-muted-foreground',
              )}>
                {g.score1}–{g.score2}
              </span>
            )
          })}
        </div>
      )}
      {isDeclared && (
        <div className="px-3 pb-2 border-t border-border/20 pt-1.5">
          <span className="text-[10px] text-muted-foreground/60 italic">Admin-declared result</span>
        </div>
      )}
    </div>
  )
}
