/**
 * Regression test for a cross-tenant authorization gap: createEvent() used to
 * insert a new tournament/event row under a caller-supplied championship id
 * with no check that the caller actually owns that championship. Since
 * championship ids are visible in every public URL, this allowed any
 * authenticated user to inject an event into someone else's championship.
 *
 * createEvent() must now verify ownership (created_by = current user) before
 * inserting, and must throw without touching the `tournaments` table at all
 * when that check fails.
 */
import { createEvent } from '@/lib/actions/championships'
import { createClient } from '@/lib/supabase/server'

jest.mock('@/lib/supabase/server', () => ({
  createClient: jest.fn(),
}))
jest.mock('next/navigation', () => ({
  redirect: jest.fn(),
}))
jest.mock('next/cache', () => ({
  revalidatePath: jest.fn(),
}))

const mockedCreateClient = createClient as jest.Mock

/** Minimal chainable query-builder stub supporting the calls createEvent makes. */
function buildChain(finalResult: { data: unknown; error: unknown }) {
  const chain: { eq: jest.Mock; select: jest.Mock; single: jest.Mock } = {
    eq: jest.fn(),
    select: jest.fn(),
    single: jest.fn(async () => finalResult),
  }
  chain.eq.mockImplementation(() => chain)
  chain.select.mockImplementation(() => chain)
  return chain
}

function makeFormData(overrides: Record<string, string> = {}) {
  const fd = new FormData()
  fd.set('name', 'New Event')
  fd.set('format', 'bo5')
  fd.set('format_type', 'single_knockout')
  fd.set('sport_type', 'table_tennis')
  for (const [k, v] of Object.entries(overrides)) fd.set(k, v)
  return fd
}

describe('createEvent — championship ownership check', () => {
  afterEach(() => jest.clearAllMocks())

  it('throws and never inserts a tournament row when the caller does not own the championship', async () => {
    const insertSpy = jest.fn(() => buildChain({ data: { id: 'ev-1' }, error: null }))
    const fromSpy = jest.fn((table: string) => {
      if (table === 'championships') {
        // Ownership-filtered lookup (.eq('created_by', user.id)) finds no
        // row — simulates a championship id that belongs to someone else.
        return buildChain({ data: null, error: null })
      }
      if (table === 'tournaments') {
        return { insert: insertSpy }
      }
      throw new Error(`Unexpected table: ${table}`)
    })

    mockedCreateClient.mockReturnValue({
      auth: { getUser: jest.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
      from: fromSpy,
    })

    await expect(createEvent('someone-elses-championship', makeFormData()))
      .rejects.toThrow(/not authorized/i)

    expect(insertSpy).not.toHaveBeenCalled()
  })

  it('inserts the event once ownership is confirmed', async () => {
    const insertSpy = jest.fn((_row: Record<string, unknown>) => buildChain({ data: { id: 'ev-1' }, error: null }))
    const fromSpy = jest.fn((table: string) => {
      if (table === 'championships') {
        return buildChain({ data: { location: 'Chennai' }, error: null })
      }
      if (table === 'tournaments') {
        return { insert: insertSpy }
      }
      throw new Error(`Unexpected table: ${table}`)
    })

    mockedCreateClient.mockReturnValue({
      auth: { getUser: jest.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
      from: fromSpy,
    })

    await createEvent('my-own-championship', makeFormData())

    expect(insertSpy).toHaveBeenCalledTimes(1)
    const insertedRow = insertSpy.mock.calls[0][0] as Record<string, unknown>
    expect(insertedRow).toMatchObject({
      championship_id: 'my-own-championship',
      created_by:      'user-1',
      location:        'Chennai',
    })
  })

  it('throws when the user is not authenticated, before any DB lookup', async () => {
    const fromSpy = jest.fn()
    mockedCreateClient.mockReturnValue({
      auth: { getUser: jest.fn(async () => ({ data: { user: null } })) },
      from: fromSpy,
    })

    await expect(createEvent('any-championship', makeFormData())).rejects.toThrow('Not authenticated')
    expect(fromSpy).not.toHaveBeenCalled()
  })
})
