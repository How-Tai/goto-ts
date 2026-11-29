// Exercise actual TypeScript services/handlers with synthetic state only.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { createHash } = require('node:crypto')
const root = path.resolve(__dirname, '..')
const apiRequire = createRequire(path.join(root, 'apps/api/package.json'))
const ts = apiRequire('typescript')
const cache = new Map()
const secret = 'synthetic-nextauth-test-secret-32-characters'
const environment = { NEXTAUTH_SECRET: secret, NEXTAUTH_URL: 'http://localhost:3000', S3_BUCKET: 'synthetic', S3_REGION: 'test', S3_ENDPOINT: 'http://127.0.0.1:9', USE_S3: false, OTOG_TESTCASE_EXCHANGE_HELPER: process.env.OTOG_TESTCASE_EXCHANGE_HELPER }
let rotations = 0, revocations = 0, rejectRefresh = false
const refreshed = { accessToken: jwt(Date.now() / 1000 + 3600), user: { id: 1, role: 'user' } }
function jwt(exp) {
  return 'e30.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.test'
}
const backend = {
  options() { return this }, auth() { return this }, headers() { return this },
  get() { return { res: async callback => {
    rotations++
    await new Promise(resolve => setTimeout(resolve, 20))
    if (rejectRefresh) throw Object.assign(new Error('Unavailable'), { status: 503 })
    return callback(new Response(JSON.stringify(refreshed), { headers: { 'set-cookie': 'RID=rotated; Path=/; HttpOnly' } }))
  } } },
  post() { return { res: async () => { revocations++; return new Response('{}', { headers: { 'set-cookie': 'RID=; Domain=example.test; Max-Age=0; Path=/' } }) } } },
}
function load(file) {
  file = path.resolve(root, file)
  if (cache.has(file)) return cache.get(file).exports
  const mod = { exports: {} }
  cache.set(file, mod)
  const local = createRequire(file)
  function sourceRequire(name) {
    if (name === 'src/env' || /(?:^|\/)env$/.test(name)) return { environment }
    if (name === 'src/core/database/prisma.service') return { PrismaService: class {} }
    if (name === '@otog/contract') return load('packages/contract/src/index.ts')
    const base = name.startsWith('src/') ? path.join(root, 'apps/api', name)
      : name.startsWith('.') ? path.resolve(path.dirname(file), name) : null
    if (base === path.join(root, 'apps/web/src/api')) return { api: backend, secure: false }
    if (base) {
      const source = [base + '.ts', base + '.tsx', path.join(base, 'index.ts')].find(fs.existsSync)
      if (source) return load(source)
    }
    return local(name)
  }
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021,
    experimentalDecorators: true, esModuleInterop: true,
  } }).outputText
  new Function('require', 'module', 'exports', compiled)(sourceRequire, mod, mod.exports)
  return mod.exports
}
const status = code => error => error.getStatus?.() === code
async function main() {
  const { UserService } = load('apps/api/src/modules/user/user.service.ts')
  const { verifyPassword } = load('apps/api/src/utils/password.ts')
  let user = { id: 1, username: 'admin', showName: 'Admin', role: 'admin', password: 'previous', showInLeaderboard: true }
  let used = false, failRevocation = false, failUpdate
  const db = {
    user: {
      findUnique: async () => null,
      create: async () => { if (failUpdate) throw { code: failUpdate } },
      update: async ({ data, select }) => {
        if (failUpdate) throw { code: failUpdate }
        Object.assign(user, data)
        return Object.fromEntries(Object.keys(select).map(key => [key, user[key]]))
      },
    },
    refreshToken: { updateMany: async () => { if (failRevocation) throw new Error('Synthetic DB failure'); used = true } },
    $transaction: async operation => {
      const before = { ...user }, previousUsed = used
      try { return await operation(db) } catch (error) { user = before; used = previousUsed; throw error }
    },
  }
  const service = new UserService(db)
  const result = await service.updateUser(1, { username: 'demoted', showName: 'Renamed', role: 'user', password: 'x' })
  assert.equal(result.role, 'user'); assert.equal(result.username, 'demoted'); assert.equal(result.showName, 'Renamed')
  assert.equal(result.password, undefined); assert(used); assert(await verifyPassword('x', user.password))
  const hash = user.password
  await service.updateUser(1, { password: '', showName: 'Kept password' })
  assert.equal(user.password, hash)
  used = false; failRevocation = true
  await assert.rejects(() => service.updateUser(1, { role: 'admin', password: 'y' }))
  assert.equal(user.role, 'user'); assert.equal(user.password, hash); assert.equal(used, false)
  failRevocation = false
  for (const [code, expected] of [['P2002', 409], ['P2025', 404]]) {
    failUpdate = code
    await assert.rejects(() => service.updateUser(1, { showName: 'Other' }), status(expected))
  }
  failUpdate = 'P2002'
  await assert.rejects(() => service.create({ username: 'a', showName: 'b', password: 'x' }), status(409))
  failUpdate = undefined
  for (const name of ['', 'a'.repeat(51), 'a\0']) {
    await assert.rejects(() => service.create({ username: name, showName: 'a', password: 'x' }), status(400))
  }
  const { RegisterBody } = load('packages/contract/src/index.ts')
  assert(RegisterBody.safeParse({ username: 'a', showName: '😀'.repeat(50), password: 'x' }).success)
  assert(!RegisterBody.safeParse({ username: 'a', showName: 'b', password: '' }).success)
  assert(!RegisterBody.safeParse({ username: 'a', showName: '😀'.repeat(51), password: 'x' }).success)
  const { ProblemFormSchema } = load('packages/contract/src/index.ts')
  const form = { name: 'Test', sname: 'test', score: '100', timeLimit: '600', memoryLimit: '1024', case: '1' }
  assert(ProblemFormSchema.safeParse(form).success)
  for (const [field, value] of [['timeLimit', '601'], ['timeLimit', '0'], ['timeLimit', 'Infinity'], ['memoryLimit', '1025'], ['memoryLimit', '-1'], ['memoryLimit', '1.5']]) {
    assert(!ProblemFormSchema.safeParse({ ...form, [field]: value }).success)
  }
  const { SubmissionService } = load('apps/api/src/modules/submission/submission.service.ts')
  assert.throws(() => new SubmissionService({}).fileCheck({ buffer: Buffer.from('a\0b') }), status(400))
  const unsupported = new SubmissionService({ problem: { findFirst: async () => ({ id: 1, timeLimit: 600001, memoryLimit: 1024 }) }, $transaction: () => { throw new Error('Must not enqueue') } })
  unsupported.fileCheck = () => {}
  await assert.rejects(() => unsupported.create({ problemId: 1 }), status(400))
  console.log('PASS: atomic demotion/password/name edits, rollback, sessions, 4xx errors and registration policy')

  const rankingRows = [
    { id: 2, username: 'hidden', showName: 'Hidden', role: 'user', rating: 0, showInLeaderboard: false, passedCount: 20, passedCountAll: 25 },
    { id: 1, username: 'public', showName: 'Public', role: 'user', rating: 0, showInLeaderboard: true, passedCount: 10, passedCountAll: 15 },
    { id: 3, username: 'third', showName: 'Third', role: 'user', rating: 0, showInLeaderboard: true, passedCount: 5, passedCountAll: 10 },
  ]
  let aggregations = 0, timeoutSet = false
  const rankingDb = { $transaction: async operation => operation({
    $executeRaw: async strings => { assert(strings.join('').includes("statement_timeout = '3s'")); timeoutSet = true },
    $queryRaw: async () => { aggregations++; await new Promise(resolve => setTimeout(resolve, 10)); return rankingRows },
  }) }
  const rankingService = new UserService(rankingDb)
  const pages = await Promise.all(Array.from({ length: 100 }, (_, i) => rankingService.getLeaderboard({ skip: i % 2, limit: 1, search: '' }, undefined, false)))
  assert.equal(aggregations, 1); assert(timeoutSet)
  assert(pages.every((page, i) => page.total === 2 && page.data[0].id === (i % 2 ? 3 : 1) && page.data[0].rank === (i % 2 ? 2 : 1) && !('passedCountAll' in page.data[0])))
  const own = await rankingService.getLeaderboard({ skip: 0, limit: 10 }, 2, false)
  assert.equal(own.total, 3); assert.equal(own.data[0].id, 2)
  const admin = await rankingService.getLeaderboard({ skip: 0, limit: 10, showAll: true, search: 'third' }, 1, true)
  assert.equal(admin.data[0].rank, 3); assert.equal(admin.data[0].passedCountAll, 10)
  assert.equal(aggregations, 1)
  console.log('PASS: 100 leaderboard requests share one aggregation; privacy, ranking, search, pagination and query timeout remain correct')

  const { ProblemController } = load('apps/api/src/modules/problem/problem.controller.ts')
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'goto-ts-uploads-'))
  try {
    const controller = new ProblemController({ create: async () => { throw new Error('Synthetic storage error') } }, {}, {}, {})
    for (const action of ['createProblem', 'updateProblem']) {
      const file = path.join(temporary, action)
      fs.writeFileSync(file, 'test')
      const response = await controller[action]({ zip: [{ path: file }] })({ body: {}, params: { problemId: '1' } })
      assert.equal(response.status, 400); assert.equal(fs.existsSync(file), false)
    }
    const { withUploadCleanup } = load('apps/api/src/utils/upload-cleanup.ts')
    const file = path.join(temporary, 'failure')
    fs.writeFileSync(file, 'test')
    await assert.rejects(() => withUploadCleanup({ pdf: [{ path: file }] }, async () => { throw new Error('Synthetic failure') }))
    assert.equal(fs.existsSync(file), false)
  } finally { fs.rmSync(temporary, { recursive: true, force: true }) }
  console.log('PASS: invalid uploads and operation failures remove temporary files')

  const { RefreshSessions } = load('apps/web/src/api/refresh-session.ts')
  let now = 0, calls = 0
  const pool = new RefreshSessions(1, 10, () => now)
  const refresh = async () => { calls++; return 'same rotation' }
  assert.deepEqual(await Promise.all(Array.from({ length: 100 }, () => pool.run('rid', 'token', refresh))), Array(100).fill('same rotation'))
  assert.equal(calls, 1)
  await assert.rejects(() => pool.run('another', 'token', refresh), /busy/)
  assert.equal(await pool.run('rid', 'token', refresh), 'same rotation')
  now = 11; await pool.run('rid', 'token', refresh); assert.equal(calls, 2)
  const failedPool = new RefreshSessions()
  await assert.rejects(() => failedPool.run('rid', 'token', async () => { throw new Error('Temporary') }))
  assert.equal(await failedPool.run('rid', 'token', refresh), 'same rotation')
  const auth = load('apps/web/src/pages/api/auth/[...nextauth].ts')
  const contexts = Array.from({ length: 30 }, () => ({
    req: { cookies: { RID: 'synthetic-rid' } },
    res: { headers: {}, setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this } },
  }))
  const oldToken = { accessToken: jwt(1) }
  const sessions = await Promise.all(contexts.map(context => auth.getAuthOptions(context).callbacks.jwt({ token: oldToken })))
  assert.equal(rotations, 1); assert(sessions.every(session => !session.error && session.accessToken === refreshed.accessToken))
  assert(contexts.every(context => context.res.headers['set-cookie'].some(value => value.startsWith('RID=rotated;'))))
  const mixed = { req: { cookies: { RID: 'rotated' } }, res: contexts[0].res }
  const healed = await auth.getAuthOptions(mixed).callbacks.jwt({ token: oldToken })
  assert.equal(healed.error, undefined); assert.equal(healed.accessToken, refreshed.accessToken); assert.equal(rotations, 1)
  const transient = { req: { cookies: { RID: 'other-rid' } }, res: contexts[0].res }
  rejectRefresh = true
  const unavailable = await auth.getAuthOptions(transient).callbacks.jwt({ token: oldToken })
  assert.equal(unavailable.error, 'RefreshAccessTokenUnavailable')
  rejectRefresh = false
  const retried = await auth.getAuthOptions(transient).callbacks.jwt({ token: unavailable })
  assert.equal(retried.error, undefined)
  const supplied = await auth.getAuthOptions(transient).callbacks.jwt({ token: { accessToken: jwt(Date.now() / 1000 + 1000) }, trigger: 'update', session: { accessToken: 'untrusted' } })
  assert.notEqual(supplied.accessToken, 'untrusted')
  console.log('PASS: 100-way refresh deduplication, bounded cache, SSR concurrency, transient retries and untrusted update rejection')

  const { loadBrowserSession } = load('apps/web/src/api/browser-session.ts')
  const originalFetch = global.fetch
  try {
    global.fetch = async url => { assert.equal(url, '/api/auth/session'); return new Response(JSON.stringify(refreshed)) }
    assert.equal((await loadBrowserSession()).accessToken, refreshed.accessToken)
    for (const body of [{}, { error: 'RefreshAccessTokenError' }]) {
      global.fetch = async () => new Response(JSON.stringify(body))
      assert.equal(await loadBrowserSession(), null)
    }
    global.fetch = async () => new Response('{}', { status: 503 })
    await assert.rejects(loadBrowserSession, error => error.status === 503)
    global.fetch = async () => { throw new Error('Network offline') }
    await assert.rejects(loadBrowserSession, /Network offline/)
    global.fetch = async () => new Response(JSON.stringify({ error: 'RefreshAccessTokenUnavailable' }))
    await assert.rejects(loadBrowserSession, /unavailable/)
  } finally { global.fetch = originalFetch }
  console.log('PASS: browser refresh uses the web session path and distinguishes expired sessions from outages')

  // Real NextAuth handler: CSRF-valid logout must revoke even without its cookie.
  process.env.NEXTAUTH_URL = environment.NEXTAUTH_URL
  const csrf = 'synthetic-csrf'
  const signed = csrf + '|' + createHash('sha256').update(csrf + secret).digest('hex')
  async function signout(bodyToken) {
    const res = { headers: {}, setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this }, getHeader(name) { return this.headers[name.toLowerCase()] }, status() { return this }, json() {}, send() {}, end() {} }
    await auth.default({ method: 'POST', query: { nextauth: ['signout'] }, headers: {}, body: { csrfToken: bodyToken, callbackUrl: 'http://localhost:3000/login', json: 'true' }, cookies: { RID: 'logout-rid', 'next-auth.csrf-token': signed } }, res)
    return res.headers['set-cookie'] ?? []
  }
  const before = revocations
  await signout('invalid'); assert.equal(revocations, before)
  const cookies = await signout(csrf)
  assert.equal(revocations, before + 1)
  assert(cookies.some(value => value.startsWith('RID=;') && value.includes('Max-Age=0')))
  assert(cookies.some(value => value.includes('Domain=example.test')))
  assert(cookies.some(value => value.startsWith('accessToken=;') && value.includes('Max-Age=0')))
  console.log('PASS: real NextAuth CSRF rejection, server revocation and cookie clearing without a NextAuth session')
  await databaseIntegration()
}

async function databaseIntegration() {
  const connection = process.env.OTOG_TEST_DATABASE_URL
  if (!connection) { console.log('SKIP: PostgreSQL/filesystem integration (set OTOG_TEST_DATABASE_URL to a disposable otog_test_* database)'); return }
  const url = new URL(connection)
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && /^\/otog_test_[a-z0-9_]+$/.test(url.pathname), 'Integration tests require a local disposable otog_test_* database')
  environment.DATABASE_URL = connection
  const { NotificationClient, PrismaClient } = apiRequire('@otog/database')
  const pg = new NotificationClient({ connectionString: connection })
  const schema = 'fixture_' + require('node:crypto').randomBytes(8).toString('hex')
  url.searchParams.set('schema', schema)
  const prisma = new PrismaClient({ datasourceUrl: url.toString() })
  await pg.connect()
  try {
    await pg.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`)
    await pg.query(`CREATE TABLE "user" (id int PRIMARY KEY, username text, "showName" text, role text, rating int, "showInLeaderboard" boolean);
      CREATE TABLE problem (id int PRIMARY KEY, area text, show boolean);
      CREATE TABLE contest (id int PRIMARY KEY, "scoreboardPolicy" text, "timeStart" timestamp, "timeEnd" timestamp);
      CREATE TABLE submission (id int, "userId" int, "problemId" int, "contestId" int, status text);
      INSERT INTO "user" VALUES (1,'public','Public','user',0,true),(2,'private','Private','user',0,false);
      INSERT INTO problem VALUES (1,'otog',true),(2,'otog',false);
      INSERT INTO submission VALUES (1,1,1,NULL,'accept'),(2,1,1,NULL,'accept'),(3,1,2,NULL,'accept'),(4,2,1,NULL,'accept')`)
    const { UserService } = load('apps/api/src/modules/user/user.service.ts')
    const service = new UserService(prisma)
    const visible = await service.getLeaderboard({ skip: 0, limit: 10 }, undefined, false)
    assert.equal(visible.total, 1); assert.equal(visible.data[0].passedCount, 1); assert.equal(visible.data[0].rank, 1)
    assert(!('passedCountAll' in visible.data[0]))
    const admin = await service.getLeaderboard({ skip: 0, limit: 10, showAll: true }, 1, true)
    assert.equal(admin.total, 2); assert.equal(admin.data.find(row => row.id === 1).passedCountAll, 2)
    const { withProblemFilesLock } = load('apps/api/src/utils/problem-files-lock.ts')
    let entered, release
    const started = new Promise(resolve => { entered = resolve })
    const barrier = new Promise(resolve => { release = resolve })
    const first = withProblemFilesLock(123, async () => { entered(); await barrier })
    await started
    let secondEntered = false
    const second = withProblemFilesLock(123, async () => { secondEntered = true })
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(secondEntered, false)
    release(); await Promise.all([first, second]); assert(secondEntered)
    await assert.rejects(() => withProblemFilesLock(123, async () => { throw new Error('Synthetic storage error') }))
    await withProblemFilesLock(123, async () => {})
    console.log('PASS: real PostgreSQL leaderboard SQL and cross-connection storage locks, including failure cleanup')
    if (process.platform === 'linux') await filesystemIntegration(withProblemFilesLock)
  } finally {
    await prisma.$disconnect()
    await pg.query(`DROP SCHEMA ${schema} CASCADE`)
    await pg.end()
  }
}

async function filesystemIntegration(withProblemFilesLock) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'goto-ts-generations-'))
  const previous = process.cwd()
  try {
    process.chdir(temporary)
    fs.mkdirSync('source/123', { recursive: true })
    fs.mkdirSync('source/stage')
    for (const [directory, version] of [['source/123', 'old'], ['source/stage', 'new']]) {
      fs.writeFileSync(path.join(directory, '1.in'), version + ' input')
      fs.writeFileSync(path.join(directory, '1.sol'), version + ' answer')
    }
    const { publishTestcases } = load('apps/api/src/utils/publish-testcases.ts')
    const { withPinnedProblemDirectory } = load('apps/api/src/utils/problem-files-lock.ts')
    await withPinnedProblemDirectory(123, async base => {
      assert.equal(fs.readFileSync(path.join(base, '1.in'), 'utf8'), 'old input')
      assert.equal(await withProblemFilesLock(123, () => publishTestcases(path.resolve('source/stage'), path.resolve('source/123'))), true)
      assert.equal(fs.readFileSync(path.join(base, '1.sol'), 'utf8'), 'old answer')
      assert.equal(fs.readFileSync('source/123/1.in', 'utf8'), 'new input')
    })
    const { CodeforcesService } = load('apps/api/src/modules/codeforces/codeforces.service.ts')
    const service = new CodeforcesService({})
    const bundle = await service.snapshot(123, { fullTests: [1], graderFiles: [] })
    const base = path.join('source/.codeforces', bundle)
    assert.equal(fs.readFileSync(path.join(base, '1.in'), 'utf8'), 'new input')
    assert.equal(fs.readFileSync(path.join(base, '1.sol'), 'utf8'), 'new answer')
    const manifest = JSON.parse(fs.readFileSync(path.join(base, 'manifest.json'), 'utf8'))
    assert.equal(manifest['1.in'], createHash('sha256').update('new input').digest('hex'))
    const helper = environment.OTOG_TESTCASE_EXCHANGE_HELPER
    environment.OTOG_TESTCASE_EXCHANGE_HELPER = '/nonexistent-exchange-helper'
    await assert.rejects(() => publishTestcases(path.resolve('source/stage'), path.resolve('source/123')), status(503))
    environment.OTOG_TESTCASE_EXCHANGE_HELPER = helper
    assert.equal(fs.readFileSync('source/123/1.in', 'utf8'), 'new input')
    console.log('PASS: Linux atomic testcase exchange, pinned old generation, actual CF snapshot manifest, and fail-closed replacement')
  } finally {
    process.chdir(previous)
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
