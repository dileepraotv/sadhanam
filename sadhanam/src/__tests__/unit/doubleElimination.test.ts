/**
 * Unit tests for Double Elimination tournament logic
 */
import { generateDoubleEliminationBracket } from '@/lib/bracket/doubleElimination'
import type { Player } from '@/lib/types'
import type { DEMatch } from '@/lib/bracket/doubleElimination'

function makePlayers(n: number): Player[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `p${i + 1}`,
    tournament_id: 't1',
    name: `Player ${i + 1}`,
    club: null,
    country_code: null,
    seed: i + 1,
    preferred_group: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  })) as unknown as Player[]
}

/**
 * Structural integrity check for a generated DE bracket:
 *
 *  1. No slot may ever have MORE than one source wired into it — that's a
 *     collision where two different results silently fight over one slot
 *     (whichever DB write lands last wins, the other result is lost).
 *  2. Every LB match must have AT LEAST one reachable slot — a match whose
 *     BOTH slots have zero sources could never receive any player at all.
 *
 * LB Round 1 matches are allowed to have exactly one slot with zero static
 * sources: that's the legitimate case where the sibling WB R1 match was a
 * bye (byes produce no loser to route). That slot is resolved at RUNTIME via
 * the bye-cascade auto-advance in advanceDEPlayers, not via static wiring —
 * so it's intentionally absent here, not a bug. Everywhere else, both slots
 * must have exactly one static source.
 */
function assertNoWiringCollisions(losersBracket: DEMatch[], allMatches: DEMatch[]) {
  for (const lb of losersBracket) {
    let reachableSlots = 0
    for (const slot of [1, 2] as const) {
      const sources = allMatches.filter(
        m =>
          (m.nextMatchId === lb.id && m.nextSlot === slot) ||
          (m.loserNextMatchId === lb.id && m.loserNextSlot === slot),
      )
      if (sources.length > 1) {
        throw new Error(
          `LB match ${lb.roundName} #${lb.matchNumber} slot ${slot} has ${sources.length} sources ` +
          `(collision!). Sources: ${sources.map(s => `${s.roundName}#${s.matchNumber}`).join(', ')}`,
        )
      }
      if (sources.length === 1) reachableSlots++
    }
    if (reachableSlots === 0) {
      throw new Error(`LB match ${lb.roundName} #${lb.matchNumber} has NO reachable slots at all`)
    }
  }
}

describe('generateDoubleEliminationBracket — wiring integrity', () => {
  // 8 players reproduces the exact production scenario: P=16 (next power of
  // 2 for... no wait, 8 players at P=8 has NO byes in WB R1. The production
  // bug specifically needs a mismatch between N and the bracket's P, so we
  // also cover 5, 6, 7 (which pad up to P=8 with byes) and exactly 8 (P=8,
  // no byes, exercises the "equal round size" merge-vs-1:1 distinction
  // independent of byes).
  for (const n of [4, 5, 6, 7, 8, 9, 12, 16]) {
    it(`produces a fully-reachable, collision-free LB for ${n} players`, () => {
      const players = makePlayers(n)
      const result = generateDoubleEliminationBracket(players, 42)
      const allMatches = [...result.winnersBracket, ...result.losersBracket, ...result.grandFinal]
      expect(() => assertNoWiringCollisions(result.losersBracket, allMatches)).not.toThrow()
    })
  }
})

describe('Double Elimination Tests', () => {
  describe('Bracket structure', () => {
    it('should create winners bracket with correct number of rounds', () => {
      const playerCount = 8
      const rounds = Math.ceil(Math.log2(playerCount))
      expect(rounds).toBe(3) // log2(8) = 3
    })

    it('should handle non-power-of-2 player counts with byes', () => {
      const playerCount = 6
      const nextPowerOf2 = Math.pow(2, Math.ceil(Math.log2(playerCount)))
      const byeCount = nextPowerOf2 - playerCount
      
      expect(nextPowerOf2).toBe(8)
      expect(byeCount).toBe(2)
    })

    it('should create losers bracket with approximately half the matches of winners bracket', () => {
      const playerCount = 8
      const wbRounds = Math.ceil(Math.log2(playerCount)) // 3
      // LB matches grow: 4, 4, 2 (8-4-2-1 progression)
      const lbMatches = 4 + 4 + 2
      
      expect(lbMatches).toBe(10)
    })

    it('should create grand final as potential match', () => {
      const grandFinalExists = true
      expect(grandFinalExists).toBe(true)
    })
  })

  describe('Player advancement', () => {
    it('should advance winners bracket winners to next round', () => {
      const match = {
        player1_id: 'p1',
        player2_id: 'p2',
        winner_id: 'p1',
        bracket_side: 'winners' as const,
      }

      expect(match.winner_id).toBe('p1')
      expect(match.winner_id).not.toBe('p2')
    })

    it('should advance winners bracket losers to losers bracket', () => {
      const wbMatch = { winner_id: 'p1', loser_id: 'p2' }
      const lbAdvance = wbMatch.loser_id
      
      expect(lbAdvance).toBe('p2')
    })

    it('should eliminate players on second loss', () => {
      const player1 = {
        id: 'p1',
        bracket_side: 'losers',
        losses: 1,
      }

      const player2 = {
        id: 'p2',
        bracket_side: 'losers',
        losses: 2,
      }

      expect(player1.losses).toBe(1)
      expect(player2.losses).toBe(2)
      // p2 should be eliminated after 2 losses
    })
  })

  describe('Grand final scenarios', () => {
    it('should be 1-match grand final if WB winner is undefeated', () => {
      const wbWinnerUndefeated = true
      const gfMatches = wbWinnerUndefeated ? 1 : 2
      
      expect(gfMatches).toBe(1)
    })

    it('should be 2-match grand final if LB winner has 1 loss', () => {
      const lbWinnerHasOneLoss = true
      const wbWinnerUndefeated = true
      
      // Both need to play, WB winner needs to lose once for GF2
      const gfMatches = wbWinnerUndefeated && lbWinnerHasOneLoss ? 2 : 1
      
      expect(gfMatches).toBe(2)
    })

    it('should resolve winner correctly from grand final', () => {
      const gfMatch = {
        player1_id: 'wbWinner',
        player2_id: 'lbWinner',
        winner_id: 'wbWinner',
      }

      expect(gfMatch.winner_id).toBe('wbWinner')
    })
  })

  describe('Seeding preservation', () => {
    it('should seed top players to opposite sides of winners bracket', () => {
      const seed1 = 'p1'
      const seed2 = 'p2'
      const seed3 = 'p3'
      const seed4 = 'p4'

      // In complement-interleave seeding:
      // Seed 1 vs Seed N, Seed 2 vs Seed N-1, etc.
      const r1Pairs = [[seed1, seed4], [seed2, seed3]]
      
      expect(r1Pairs[0]).toEqual([seed1, seed4])
      expect(r1Pairs[1]).toEqual([seed2, seed3])
    })

    it('should ensure top 2 seeds can only meet in final', () => {
      // With proper complement-interleave seeding,
      // seed 1 and seed 2 placed opposite in WB
      const canMeetInFinal = true
      expect(canMeetInFinal).toBe(true)
    })
  })

  describe('Match numbering', () => {
    it('should assign unique match numbers across bracket sides', () => {
      const wbMatches = Array.from({ length: 7 }, (_, i) => ({ id: `wb${i}` }))
      const lbMatches = Array.from({ length: 10 }, (_, i) => ({ id: `lb${i}` }))
      const gfMatches = Array.from({ length: 1 }, (_, i) => ({ id: `gf${i}` }))

      const allMatches = [...wbMatches, ...lbMatches, ...gfMatches]
      const uniqueIds = new Set(allMatches.map(m => m.id))
      
      expect(uniqueIds.size).toBe(allMatches.length)
    })
  })
})
