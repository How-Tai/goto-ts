// Synthetic session database for legacy offline tests; real PostgreSQL
// lock and transaction behavior is covered in tools/test-known-issues.cjs.
function installSessionFixture(prisma, sessions, users) {
  const existingQuery = prisma.$queryRaw
  const match = (row, where) => Object.entries(where).every(([key, value]) => {
    if (key === 'OR') return value.some(branch => match(row, branch))
    if (value && typeof value === 'object') {
      if ('gt' in value) return row[key] > value.gt
      if ('not' in value) return row[key] != null && row[key] !== value.not
    }
    return row[key] === value
  })
  Object.assign(prisma.refreshToken ??= {}, {
    findUnique: async ({ where }) => sessions.find(row => match(row, where)) ?? null,
    findFirst: async ({ where }) => sessions.find(row => match(row, where)) ?? null,
    updateMany: async ({ where, data }) => {
      let count = 0
      for (const row of sessions) if (match(row, where)) { Object.assign(row, data); count++ }
      return { count }
    },
    create: async ({ data }) => {
      const row = { used: false, creationDate: new Date(), ...data }
      sessions.push(row)
      return row
    },
  })
  prisma.$queryRaw = async (strings, ...values) => {
    if (strings.join('').includes('FOR UPDATE')) return users.has(values[0]) ? [{ id: values[0] }] : []
    return existingQuery(strings, ...values)
  }
  let tail = Promise.resolve()
  prisma.$transaction = operation => {
    const result = tail.then(async () => {
      const before = sessions.map(row => ({ ...row }))
      try { return await operation(prisma) }
      catch (error) { sessions.splice(0, sessions.length, ...before); throw error }
    })
    tail = result.catch(() => {})
    return result
  }
}
module.exports = { installSessionFixture }
