export type LeaderboardRow = {
  id: number; username: string; showName: string; role: 'user' | 'admin'
  rating: number | null; showInLeaderboard: boolean
  passedCount: number; passedCountAll: number
}

// Rows arrive in database order. Apply privacy before numbering ranks, and
// search/pagination afterwards, retaining each user's rank in their view.
export function leaderboardPage(
  rows: LeaderboardRow[],
  args: { skip: number; limit: number; search?: string; showAll?: boolean },
  viewerId: number | undefined,
  isAdmin: boolean
) {
  const search = (args.search ?? '').trim().toLowerCase()
  const data: Array<Omit<LeaderboardRow, 'passedCountAll'> & { rank: number; passedCountAll?: number }> = []
  let rank = 0, total = 0
  for (const row of rows) {
    if (!row.showInLeaderboard && row.id !== viewerId && !(isAdmin && args.showAll)) continue
    rank++
    if (search && !row.showName.toLowerCase().includes(search) && !row.username.toLowerCase().includes(search)) continue
    const index = total++
    if (index < args.skip || data.length >= args.limit) continue
    const { passedCountAll, ...publicRow } = row
    data.push({ ...publicRow, rank, ...(isAdmin ? { passedCountAll } : {}) })
  }
  return { data, total }
}
