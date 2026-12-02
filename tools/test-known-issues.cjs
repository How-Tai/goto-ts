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
let revokedBindings = []
let rotations = 0, revocations = 0, rejectRefresh = false, rejectLogout = false
let refreshReply, lastRefreshCookie, clearedAccess = 0, cfAccessToken, loginReply, lastBearer, refreshErrorStatus = 503
const probeFailures = new Map(), probeTokens = []
let ssrReply, mutateCookieOnSet
const refreshed = { accessToken: jwt(Date.now() / 1000 + 3600), user: { id: 1, role: 'user' } }
function jwt(exp, claims = {}) {
  return 'e30.' + Buffer.from(JSON.stringify({ exp, ...claims })).toString('base64url') + '.test'
}
const backend = {
  options() { return this }, auth(value) { lastBearer = value; return this }, headers(headers) { if (headers.cookie) lastRefreshCookie = headers.cookie; return this },
  middlewares() { return this }, addon() { return this }, body() { return this },
  url() { return this },
  fetch() { return { res: async () => {
    if (!ssrReply) throw Error('Unexpected SSR fixture request')
    return ssrReply()
  } } },
  get(route) {
    const bearer = lastBearer
    if (route === '/auth/session') return { res: async () => {
      probeTokens.push(bearer)
      const status = probeFailures.get(bearer)
      if (status) throw Object.assign(new Error('Session check failed'), { status })
      return new Response(null, { status: 204 })
    } }
    assert.equal(route, '/auth/refresh/token')
    return { res: async callback => {
    rotations++
    await new Promise(resolve => setTimeout(resolve, 20))
    if (rejectRefresh) throw Object.assign(new Error('Unavailable'), { status: refreshErrorStatus })
    const reply = refreshReply ?? { body: refreshed, rid: 'rotated' }
    return callback(new Response(JSON.stringify(reply.body), { headers: { 'set-cookie': 'RID=' + reply.rid + '; Path=/; HttpOnly' } }))
  } } },
  post(_body, route) { return { res: async callback => {
    if (route === '/auth/logout') {
      revocations++
      revokedBindings.push({ body: _body, cookie: lastRefreshCookie })
      if (rejectLogout) throw new Error('Synthetic revocation failure')
      return new Response('{}', { headers: { 'set-cookie': 'RID=; Domain=example.test; Max-Age=0; Path=/' } })
    }
    assert(loginReply, 'Unexpected login fixture request')
    return callback(new Response(JSON.stringify(loginReply.body), { headers: { 'set-cookie': 'RID=' + loginReply.rid + '; Path=/; HttpOnly' } }))
  } } },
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
    if (file.endsWith('session-expiry.ts') && name === './auth') throw Error('Logout must not clear a shared token')
    if ((file.endsWith('/codeforces/client.ts') && name === '../../api/auth') ||
        (file.endsWith('/api/browser.ts') && name === './auth'))
      return { getAccessToken: () => cfAccessToken, setAccessToken: token => { cfAccessToken = mutateCookieOnSet ?? token } }
    if (file.endsWith('/api/server.ts') && name === './lazy-server-query')
      return { lazyServerQuery: (_routes, args) => ({ fixture: args.api }) }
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
  new Function('require', 'module', 'exports', '__dirname', compiled)(sourceRequire, mod, mod.exports, path.dirname(file))
  return mod.exports
}
const status = code => error => error.getStatus?.() === code
async function main() {
  // Actual scoreboard service with a controllable storage snapshot. Membership
  // and visibility change while its raw score cache remains warm.
  const { ContestService } = load('apps/api/src/modules/contest/contest.service.ts')
  const membership = new Set([1,2])
  let hidden = false, builds = 0
  const problemRows = [1,2].map(id=>({contestId:1,problemId:id,problem:{id,name:'P'+id,score:100}}))
  const participants = [1,2,3].map(userId=>({userId,contestId:1,rank:null,ratingAfterUpdate:null,user:{id:userId,showName:'U'+userId,rating:0,role:'user'}}))
  const visibleProblems = query=>problemRows.filter(p=>membership.has(p.problemId)&&(!hidden||p.problemId!==2||!query.where.problem.OR))
  const start=new Date('2026-01-01T00:00:00Z')
  const scoreRow=(userId,problemId,score,penalty)=>({userId,problemId,score,latestSubmission:new Date(+start+1000*penalty)})
  const scores=[scoreRow(1,1,100,20),scoreRow(1,2,100,50),scoreRow(2,1,100,10),scoreRow(3,1,100,10)]
  const contestDB={
    contestProblem:{findMany:async query=>visibleProblems(query)},
    contest:{findUnique:async()=>{builds++;return {id:1,timeStart:start,contestProblem:problemRows.filter(p=>membership.has(p.problemId)),userContest:participants}}},
    contestScore:{findMany:async()=>scores},
    $queryRaw:async(strings,...args)=>{assert(strings.join('?').includes('ANY('));const ids=args.find(Array.isArray);return ids.map(id=>({id}))},
    submission:{findMany:async({where})=>where.id.in.map(id=>({id,problem:{id},user:{id:1,showName:'U1'}}))},
  }
  const contests=new ContestService(contestDB)
  const adminViewer={id:9,role:'admin'}, ordinaryViewer={id:1,role:'user'}
  const board=async viewer=>contests.scoreboardByContestId(1,viewer)
  const ranks=b=>b.userContest.map(u=>[u.userId,u.totalScore,u.maxPenalty,u.rank])
  assert.deepEqual(ranks(await board(adminViewer)),[[1,200,50,1],[2,100,10,2],[3,100,10,2]])
  membership.delete(2)
  let removed=await board(adminViewer)
  assert.deepEqual(removed.contest.contestProblem.map(p=>p.problemId),[1])
  assert.deepEqual(ranks(removed),[[2,100,10,1],[3,100,10,1],[1,100,20,3]])
  assert.equal(builds,1)
  assert.deepEqual((await contests.scoreboardPrizeByContestId(1,adminViewer)).firstBlood.map(p=>p.problem.id),[1])
  membership.add(2); hidden=true
  assert.deepEqual(ranks(await board(ordinaryViewer)),[[2,100,10,1],[3,100,10,1],[1,100,20,3]])
  assert.deepEqual(ranks(await board(adminViewer)),[[1,200,50,1],[2,100,10,2],[3,100,10,2]])
  assert.deepEqual((await contests.scoreboardPrizeByContestId(1,ordinaryViewer)).oneManSolve.map(p=>p.problem.id),[1])
  console.log('PASS: classic scoreboard removal, re-addition, hidden columns, ties, penalty, cache and prize filtering')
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
  const unsupported = new SubmissionService({ $transaction: cb => cb({
    $executeRaw:async()=>{}, $queryRaw:async()=>[{timeLimit:600001,memoryLimit:1024}]
  }) })
  unsupported.fileCheck = () => {}
  await assert.rejects(() => unsupported.create({ problemId: 1, contestId:null, file:{buffer:Buffer.from('x')}, language:'cpp' }), status(400))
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
  let calls = 0, releaseRefresh
  const pool = new RefreshSessions(1)
  const gate = new Promise(resolve => { releaseRefresh = resolve })
  const refresh = async () => { calls++; await gate; return 'same rotation' }
  const concurrent = Array.from({ length: 100 }, () => pool.run('rid', 'token', refresh))
  await assert.rejects(() => pool.run('another', 'token', refresh), /busy/)
  releaseRefresh()
  assert.deepEqual(await Promise.all(concurrent), Array(100).fill('same rotation'))
  assert.equal(calls, 1)
  assert.equal(await pool.run('rid', 'token', refresh), 'same rotation')
  assert.equal(calls, 2) // no success cache bypasses revocation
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
  assert.equal(healed.error, undefined); assert.equal(healed.accessToken, refreshed.accessToken); assert.equal(rotations, 2)
  const transient = { req: { cookies: { RID: 'other-rid' } }, res: contexts[0].res }
  rejectRefresh = true
  const unavailable = await auth.getAuthOptions(transient).callbacks.jwt({ token: oldToken })
  assert.equal(unavailable.error, 'RefreshAccessTokenUnavailable')
  rejectRefresh = false
  const retried = await auth.getAuthOptions(transient).callbacks.jwt({ token: unavailable })
  assert.equal(retried.error, undefined)
  const supplied = await auth.getAuthOptions(transient).callbacks.jwt({ token: { accessToken: jwt(Date.now() / 1000 + 1000) }, trigger: 'update', session: { accessToken: 'untrusted' } })
  assert.notEqual(supplied.accessToken, 'untrusted')
  const signedOut = { req: { cookies: { RID: 'rotated', 'otog-signed-out': '1' } }, res: contexts[0].res }
  const deniedLate = await auth.getAuthOptions(signedOut).callbacks.jwt({ token: { ...oldToken, accessToken: refreshed.accessToken, user: refreshed.user } })
  assert.equal(deniedLate.error, 'RefreshAccessTokenError')
  assert.equal(deniedLate.accessToken, undefined)
  assert.equal(deniedLate.user, undefined)
  console.log('PASS: in-flight refresh deduplication, API-backed mixed-pair recovery, transient retries, sign-out marker and untrusted update rejection')

  // Actual JWT callback + cookie-writing code. Apply HTTP responses in
  // deliberately reversed order, then restart the web module and recover.
  const { refreshCookieName, selectRefreshCookie } = load('packages/contract/src/index.ts')
  const sid = 'a'.repeat(64), otherSid = 'b'.repeat(64)
  const r0 = jwt(1, { sid, rg: 100 })
  const r1 = jwt(Date.now() / 1000 + 3600, { sid, rg: 101 })
  const r2 = jwt(Date.now() / 1000 + 3600, { sid, rg: 102 })
  const contextFor = cookies => ({ req: { cookies: { ...cookies } }, res: {
    headers: {}, setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this },
  } })
  const jar = { RID: 'r0', RIDFamily: sid, [refreshCookieName(sid, 100)]: 'r0' }
  const applyCookies = ctx => {
    for (const header of ctx.res.headers['set-cookie'] ?? []) {
      const [pair] = header.split(';'), i = pair.indexOf('='), name = pair.slice(0, i)
      if (/;\s*Max-Age=0(?:;|$)/i.test(header)) delete jar[name]
      else jar[name] = pair.slice(i + 1)
    }
  }
  // Two responses from R0 have the same R1 result; hold the second in transit.
  refreshReply = { body: { ...refreshed, accessToken: r1 }, rid: 'r1' }
  const a = contextFor(jar), delayed = contextFor(jar)
  const [firstResponse, delayedResponse] = await Promise.all([a, delayed].map(ctx => auth.getAuthOptions(ctx).callbacks.jwt({ token: { accessToken: r0 } })))
  assert.equal(firstResponse.accessToken, r1)
  applyCookies(a)
  // Simulate a subsequent rotation (forced expiry in the callback fixture).
  refreshReply = { body: { ...refreshed, accessToken: r2 }, rid: 'r2' }
  const later = contextFor(jar)
  const laterResponse = await auth.getAuthOptions(later).callbacks.jwt({ token: { accessToken: jwt(1, { sid, rg: 101 }) } })
  assert.equal(laterResponse.accessToken, r2)
  applyCookies(later)
  // The older HTTP response replaces ordinary cookies but must leave R2 intact.
  applyCookies(delayed)
  assert.equal(jar.RID, 'r1')
  assert.equal(selectRefreshCookie(jar).rid, 'r2')
  assert.equal(selectRefreshCookie({ ...jar, [refreshCookieName(otherSid, 999)]: 'foreign' }).rid, 'r2')
  const legacyJar = { [refreshCookieName(sid, 102)]: 'r2' }
  assert.equal(selectRefreshCookie(legacyJar).rid, 'r2') // primary expired
  const ambiguous = selectRefreshCookie({ ...legacyJar, [refreshCookieName(otherSid, 999)]: 'foreign' })
  assert.equal(ambiguous.rid, undefined)
  assert.equal(ambiguous.ambiguous, true)
  const webModule = path.join(root, 'apps/web/src/pages/api/auth/[...nextauth].ts')
  cache.delete(webModule)
  const restarted = load(webModule)
  const recoveredContext = contextFor(jar)
  const recoveredSession = await restarted.getAuthOptions(recoveredContext).callbacks.jwt({ token: delayedResponse })
  assert.equal(lastRefreshCookie, 'RID=r2')
  assert.equal(recoveredSession.accessToken, r2) // R1's JWT was still unexpired.
  applyCookies(recoveredContext)
  assert.equal(jar[refreshCookieName(sid, 101)], undefined)
  assert.equal(jar[refreshCookieName(sid, 102)], 'r2')
  refreshReply = undefined
  console.log('PASS: reversed refresh HTTP responses retain the newer RID and heal an unexpired stale JWT after web module restart')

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
    // Simulate a delayed authenticated response arriving after the browser
    // has received the independent sign-out cookie.
    global.document = { cookie: '' }
    global.fetch = async () => {
      global.document.cookie = 'otog-signed-out=1'
      return new Response(JSON.stringify(refreshed))
    }
    assert.equal(await loadBrowserSession(), null)
    global.document.cookie = 'otog-family=' + sid
    global.fetch = async () => {
      global.document.cookie = 'otog-family=' + otherSid
      return new Response(JSON.stringify({ error: 'RefreshAccessTokenError' }))
    }
    await assert.rejects(loadBrowserSession, /Session changed during refresh/)
  } finally { global.fetch = originalFetch; delete global.document }
  console.log('PASS: browser refresh uses the web session path and distinguishes expired sessions from outages')

  // Real NextAuth handler: CSRF-valid logout must revoke even without its cookie.
  process.env.NEXTAUTH_URL = environment.NEXTAUTH_URL
  const csrf = 'synthetic-csrf'
  const signed = csrf + '|' + createHash('sha256').update(csrf + secret).digest('hex')
  async function signout(bodyToken) {
    const res = { headers: {}, setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this }, getHeader(name) { return this.headers[name.toLowerCase()] }, status() { return this }, json() {}, send() {}, end() {} }
    await auth.default({ method: 'POST', query: { nextauth: ['signout'] }, headers: {}, body: { csrfToken: bodyToken, legacyJti: 'legacy-logout-jti', callbackUrl: 'http://localhost:3000/login', json: 'true' }, cookies: { RID: 'logout-rid', accessToken: jwt(1, { jti: 'legacy-logout-jti' }), 'next-auth.csrf-token': signed } }, res)
    return res.headers['set-cookie'] ?? []
  }
  const before = revocations
  await signout('invalid'); assert.equal(revocations, before)
  rejectLogout = true
  assert.deepEqual(await signout(csrf), [])
  assert.equal(revocations, before + 1)
  rejectLogout = false
  const cookies = await signout(csrf)
  assert.equal(revocations, before + 2)
  assert(!cookies.some(value => /^(RID|RIDFamily|accessToken|next-auth\.session-token)=/.test(value)))
  assert(cookies.some(value => value.startsWith('otog-signed-out=1;')))
  console.log('PASS: real NextAuth CSRF rejection, server revocation and cookie clearing without a NextAuth session')

  // Browser client must not clear local auth state or navigate on failed logout.
  const { redirectToLogin, recoverOrLogin } = load('apps/web/src/api/session-expiry.ts')
  const savedFetch = global.fetch
  let navigations = 0, reloads = 0, alerts = 0, posts = 0, logoutStatus = 503, logoutBody = { error: 'unavailable' }
  global.document = { cookie: 'otog-family=' + sid }
  global.window = { location: { origin: 'http://localhost:3000', pathname: '/contest', replace(url) { assert.equal(url, '/login'); navigations++ }, reload() { reloads++ } }, alert() { alerts++ } }
  try {
    global.fetch = async (url, options) => {
      if (url === '/api/auth/csrf') return new Response(JSON.stringify({ csrfToken: 'fixture-csrf' }))
      assert.equal(url, '/api/auth/signout')
      assert.equal(options.body.get('csrfToken'), 'fixture-csrf')
      assert.equal(options.body.get('family'), sid)
      posts++
      return new Response(JSON.stringify(logoutBody), { status: logoutStatus })
    }
    assert.equal(await redirectToLogin(), false)
    assert.equal(navigations, 0); assert.equal(clearedAccess, 0); assert.equal(alerts, 1)
    logoutStatus = 200
    assert.equal(await redirectToLogin(), false) // HTTP 200 with error body is not success.
    assert.equal(navigations, 0); assert.equal(clearedAccess, 0); assert.equal(alerts, 2)
    logoutBody = { url: 'http://localhost:3000/login' }
    assert.deepEqual(await Promise.all([redirectToLogin(), redirectToLogin()]), [true, true])
    assert.equal(navigations, 1); assert.equal(clearedAccess, 0); assert.equal(posts, 3)
    // Switch during CSRF retrieval: old operation must never POST.
    global.fetch = async url => {
      assert.equal(url, '/api/auth/csrf')
      global.document.cookie = 'otog-family=' + otherSid
      return new Response(JSON.stringify({ csrfToken: 'fixture-csrf' }))
    }
    assert.equal(await redirectToLogin(), false)
    assert.equal(navigations, 1); assert.equal(posts, 3)
    // A logout POST already sent with A's binding returns after B logs in.
    global.document.cookie = 'otog-family=' + sid
    global.fetch = async (url, options) => {
      if (url === '/api/auth/csrf') return new Response(JSON.stringify({ csrfToken: 'fixture-csrf' }))
      assert.equal(options.body.get('family'), sid)
      global.document.cookie = 'otog-family=' + otherSid + '; otog-signed-out-' + sid + '=1'
      return new Response(JSON.stringify({ url: 'http://localhost:3000/login' }))
    }
    assert.equal(await redirectToLogin(), false)
    assert.equal(navigations, 1); assert.equal(clearedAccess, 0)
    const { isBrowserSignedOut } = load('apps/web/src/api/session-marker.ts')
    assert.equal(isBrowserSignedOut(), false)
    global.document.cookie = 'otog-family=' + sid + '; otog-signed-out-' + sid + '=1'
    assert.equal(isBrowserSignedOut(), true)
    global.document.cookie = 'otog-family=' + otherSid + '; otog-signed-out=1'
    assert.equal(isBrowserSignedOut(), false)
    delete global.document
    // The actual JWT callback must reject a revoked but unexpired bearer.
    const revoked = jwt(Date.now() / 1000 + 3600, { id: 1, sid, rg: 999 })
    const revokedCtx = contextFor({ RID: 'revoked', RIDFamily: sid, [refreshCookieName(sid, 999)]: 'revoked' })
    probeFailures.set('Bearer ' + revoked, 401)
    const denied = await auth.getAuthOptions(revokedCtx).callbacks.jwt({ token: { accessToken: revoked, user: refreshed.user } })
    assert.equal(denied.error, 'RefreshAccessTokenError')
    global.fetch = async () => new Response(JSON.stringify(denied))
    assert.equal(await recoverOrLogin(revoked), false)
    assert.equal(reloads, 0); assert.equal(navigations, 2)
    probeFailures.set('Bearer ' + revoked, 503)
    const uncertain = await auth.getAuthOptions(revokedCtx).callbacks.jwt({ token: { accessToken: revoked } })
    assert.equal(uncertain.error, 'RefreshAccessTokenUnavailable')
    global.fetch = async () => new Response(JSON.stringify(uncertain))
    assert.equal(await recoverOrLogin(revoked), false)
    assert.equal(reloads, 0); assert.equal(navigations, 2)
    probeFailures.delete('Bearer ' + revoked)
    global.fetch = async () => new Response(JSON.stringify({ ...refreshed, accessToken: revoked }))
    assert.equal(await recoverOrLogin(revoked), true)
    assert.equal(reloads, 0) // resource-specific 401: same valid token, no reload loop
    assert.equal(posts, 3); assert.equal(clearedAccess, 0)
  } finally { global.fetch = savedFetch; delete global.window; delete global.document }
  console.log('PASS: failed browser logout preserves credentials, reports failure and allows one coalesced retry')

  // Verify BOTH actual client retry paths. The second credential is pinned
  // to the request; even changing the mutable cookie during recovery cannot
  // cause a mutation to be sent as another account.
  environment.API_HOST = 'http://localhost:18000'
  const { cfApi } = load('apps/web/src/modules/codeforces/client.ts')
  const { sessionAuthMiddleware } = load('apps/web/src/api/browser.ts')
  const exp = Math.floor(Date.now() / 1000) + 3600
  const original = jwt(exp, { id: 1, sid, rg: 1 })
  const successor = jwt(exp, { id: 1, sid, rg: 2 })
  const switchedAccount = jwt(exp, { id: 2, sid: otherSid, rg: 3 })
  const switchedFamily = jwt(exp, { id: 1, sid: otherSid, rg: 3 })
  for (const kind of ['codeforces', 'wretch']) {
    for (const replacement of [successor, switchedAccount, switchedFamily]) {
      cfAccessToken = original
      mutateCookieOnSet = switchedAccount
      const sent = []
      const transport = async (_url, options) => {
        const credential = new Headers(options.headers).get('Authorization')
        sent.push({ credential, body: options.body })
        return sent.length === 1 ? new Response('{}', { status: 401 }) : new Response(JSON.stringify({ ok: true }))
      }
      global.fetch = async (url, options) => {
        if (url === '/api/auth/session') return new Response(JSON.stringify({ ...refreshed, accessToken: replacement }))
        return transport(url, options)
      }
      try {
        if (kind === 'codeforces') {
          if (replacement === successor) assert.deepEqual(await cfApi('/fixture', { answer: 'original' }), { ok: true })
          else await assert.rejects(() => cfApi('/fixture', { answer: 'original' }), /authentication changed/)
        } else {
          const response = await sessionAuthMiddleware(transport)('http://localhost:18000/fixture', {
            method: 'POST', body: JSON.stringify({ answer: 'original' }),
          })
          assert.equal(response.status, replacement === successor ? 200 : 401)
        }
        assert.equal(sent.length, replacement === successor ? 2 : 1)
        assert.equal(sent[0].credential, 'Bearer ' + original)
        if (sent.length === 2) {
          assert.equal(sent[1].credential, 'Bearer ' + successor)
          assert.equal(sent[1].body, sent[0].body)
        }
      } finally { global.fetch = savedFetch; mutateCookieOnSet = undefined }
    }
  }
  console.log('PASS: both HTTP clients pin same-family retries and never replay account-switch mutations')
  await nextAuthOrderingIntegration(auth, sid, otherSid)
  await databaseIntegration()
}

// Exercise the installed NextAuth handler (not just a hand-written JWT
// callback) using real encrypted session cookies and a deterministic HTTP jar.
async function nextAuthOrderingIntegration(auth, sid, otherSid) {
  const { refreshCookieName } = load('packages/contract/src/index.ts')
  const { encode } = createRequire(path.join(root, 'apps/web/package.json'))('next-auth/jwt')
  const cookieJar = {}
  const csrf = 'ordering-fixture-csrf'
  const csrfCookie = csrf + '|' + createHash('sha256').update(csrf + secret).digest('hex')
  const response = () => ({
    headers: {}, statusCode: 200, body: undefined,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this },
    getHeader(name) { return this.headers[name.toLowerCase()] },
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
    send(body) { this.body = body; return this },
    end(body) { if (body !== undefined) this.body = body; return this },
  })
  const apply = res => {
    for (const value of res.headers['set-cookie'] ?? []) {
      const [pair] = value.split(';'), i = pair.indexOf('='), name = pair.slice(0, i)
      if (/;\s*Max-Age=0(?:;|$)/i.test(value) || !pair.slice(i + 1)) delete cookieJar[name]
      else cookieJar[name] = decodeURIComponent(pair.slice(i + 1))
    }
  }
  async function call(action, method = 'GET', body = {}, snapshot = cookieJar, expectedStatus = 200) {
    const res = response()
    await auth.default({
      method, query: { nextauth: action.split('/') }, headers: {},
      cookies: { ...snapshot, 'next-auth.csrf-token': csrfCookie },
      body,
    }, res)
    assert.equal(res.statusCode, expectedStatus)
    return res
  }
  const exp = Math.floor(Date.now() / 1000) + 3600
  const make = (id, family, generation, expires = exp) => ({
    user: { id, role: 'user', username: 'fixture-' + id },
    accessToken: jwt(expires, { id, sid: family, rg: generation }),
  })
  async function login(value, rid) {
    loginReply = { body: value, rid }
    const res = await call('callback/otog', 'POST', {
      csrfToken: csrf, username: 'fixture', password: 'fixture', callbackUrl: environment.NEXTAUTH_URL + '/login', json: 'true',
    })
    apply(res)
    assert(cookieJar['otog-login-' + JSON.parse(Buffer.from(value.accessToken.split('.')[1], 'base64url')).sid])
    assert(cookieJar['next-auth.session-token'])
  }
  async function logout() {
    apply(await call('signout', 'POST', { family: cookieJar.RIDFamily, csrfToken: csrf, callbackUrl: environment.NEXTAUTH_URL + '/login', json: 'true' }))
  }
  for (const newId of [1, 2]) {
    for (const staleFailure of [false, true]) {
      Object.keys(cookieJar).forEach(key => delete cookieJar[key])
      const old = make(1, sid, 100, 1), oldNext = make(1, sid, 101)
      await login(old, 'old-login')
      refreshReply = { body: oldNext, rid: 'old-successor' }
      rejectRefresh = staleFailure
      refreshErrorStatus = 403
      const delayed = await call('session')
      rejectRefresh = false; refreshReply = undefined; refreshErrorStatus = 503
      await logout()
      const current = make(newId, otherSid, 200)
      await login(current, 'new-login')
      const before = revocations
      apply(delayed) // old response arrives AFTER a complete logout and new login
      assert.equal(cookieJar.RIDFamily, otherSid)
      const healed = await call('session')
      assert.equal(healed.body.user.id, newId)
      assert.equal(healed.body.accessToken, current.accessToken)
      assert.equal(healed.body.error, undefined)
      assert.equal(probeTokens.at(-1), 'Bearer ' + current.accessToken)
      assert.equal(revocations, before)
      apply(healed)
      // NextAuth can also receive a stale cookie-clearing response.
      delete cookieJar['next-auth.session-token']
      const restored = await call('session')
      assert.equal(restored.body.accessToken, current.accessToken)
      apply(restored)
      assert(cookieJar['next-auth.session-token'])
    }
  }

  // Explicit logout races, in both orders and for same/different accounts.
  for (const newId of [1, 2]) {
    Object.keys(cookieJar).forEach(key => delete cookieJar[key])
    const old = make(1, sid, 400), current = make(newId, otherSid, 500)
    await login(old, 'old-explicit')
    const oldJar = { ...cookieJar }
    const logoutBody = { family: sid, csrfToken: csrf, callbackUrl: environment.NEXTAUTH_URL + '/login', json: 'true' }
    const delayedLogout = await call('signout', 'POST', logoutBody, oldJar)
    assert.deepEqual(revokedBindings.at(-1), { body: { family: sid }, cookie: 'RID=old-explicit' })
    const before = revocations
    await login(current, 'new-explicit')
    const rejected = await call('signout', 'POST', logoutBody, cookieJar, 409)
    assert.equal(revocations, before)
    assert.equal(rejected.headers['set-cookie'], undefined)
    apply(delayedLogout)
    assert.equal(cookieJar.RIDFamily, otherSid)
    assert.equal(cookieJar['otog-family'], otherSid)
    assert.equal(cookieJar['otog-signed-out-' + sid], '1')
    assert.equal(cookieJar.RID, 'new-explicit')
    assert(cookieJar['otog-login-' + otherSid])
    const healed = await call('session')
    assert.equal(healed.body.accessToken, current.accessToken)
    assert.equal(healed.body.error, undefined)
    assert.equal(revocations, before)
    // The same family is still revocable, and its own tombstone blocks reads.
    await logout()
    const denied = await call('session')
    assert.equal(denied.body.error, 'RefreshAccessTokenError')
    assert.equal(denied.body.accessToken, undefined)
  }
  // An older legacy sign-out can only set the legacy tombstone, which
  // must not hide a later versioned login.
  Object.keys(cookieJar).forEach(key => delete cookieJar[key])
  const legacyToken = jwt(exp, { id: 1, jti: 'legacy-jti' })
  const legacyLogout = await call('signout', 'POST', { legacyJti: 'legacy-jti', csrfToken: csrf },
    { RID: 'legacy-rid', accessToken: legacyToken })
  await login(make(2, otherSid, 600), 'new-after-legacy')
  apply(legacyLogout)
  const afterLegacy = await call('session')
  assert.equal(afterLegacy.body.user.id, 2)
  assert.equal(afterLegacy.body.error, undefined)
  console.log('PASS: bound explicit logout rejects a switched login and late logout responses cannot erase another family')

  // Same-family failure arrives after a successful newer rotation. Its
  // terminal error cookie may replace NextAuth state, but not the live RID.
  Object.keys(cookieJar).forEach(key => delete cookieJar[key])
  const original = make(1, sid, 300, 1), rotated = make(1, sid, 301)
  await login(original, 'original')
  rejectRefresh = true; refreshErrorStatus = 403
  const failure = await call('session')
  rejectRefresh = false; refreshErrorStatus = 503
  assert.equal(failure.body.error, 'RefreshAccessTokenError')
  refreshReply = { body: rotated, rid: 'successor' }
  apply(await call('session'))
  apply(failure)
  const before = revocations
  const recovered = await call('session')
  assert.equal(recovered.body.accessToken, rotated.accessToken)
  assert.equal(recovered.body.error, undefined)
  assert.equal(revocations, before)
  apply(recovered)
  refreshReply = undefined

  // Real getServerSession + withQuery. An SSR request captures an older
  // unexpired JWT, then a newer session response reaches the browser first.
  const ssrContext = {
    req: { cookies: { ...cookieJar }, headers: {} },
    res: response(), resolvedUrl: '/contest',
  }
  let entered, release
  const started = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  ssrReply = async () => { entered(); await gate; throw Object.assign(Error('stale bearer'), { status: 401 }) }
  const { withQuery } = load('apps/web/src/api/server.ts')
  const pending = withQuery(async ({ query }) => {
    await query.fixture({ path: '/fixture', method: 'GET', headers: {} })
    return { props: {} }
  })(ssrContext)
  // Fail rather than hang if the fixture never reaches the captured API call.
  let timer
  try {
    await Promise.race([started, pending.then(() => { throw Error('SSR did not reach API fixture') }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('SSR fixture timeout')), 5000) })])
    clearTimeout(timer)
    const current = make(1, sid, 302)
    const jwtCookie = await encode({ token: current, secret })
    // Simulate the browser receiving the new rotation while SSR waits.
    delete cookieJar[refreshCookieName(sid, 301)]
    cookieJar[refreshCookieName(sid, 302)] = 'newer'
    cookieJar.RID = 'newer'
    cookieJar['next-auth.session-token'] = jwtCookie
    refreshReply = { body: current, rid: 'newer' }
    release()
    const result = await pending
    assert.equal(result.redirect.destination, '/login')
    const emitted = ssrContext.res.headers['set-cookie'] ?? []
    assert(!emitted.some(value => /^(?:RIDFamily|RID|otog-login-|RIDv_)/.test(value) && /Max-Age=0/i.test(value)))
    apply(ssrContext.res)
    const final = await call('session')
    assert.equal(final.body.accessToken, current.accessToken)
    assert.equal(final.body.error, undefined)
    assert.equal(revocations, before)
  } finally { clearTimeout(timer); release(); ssrReply = undefined; refreshReply = undefined }
  console.log('PASS: real NextAuth login/logout, reversed success and failure across same/different accounts, missing session cookie recovery, and stale SSR 401')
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
    await problemVisibilityIntegration(prisma,pg)
    await authSessionIntegration(prisma, pg)
    await cfReplayIntegration(prisma, pg)
    await cfLifecycleIntegration(prisma, pg)
    await displayNameAndPaginationIntegration(prisma,pg)
    await capacityIntegration(prisma,pg)
    await cfExportIntegration()
    await classicAdmissionIntegration(prisma,pg)
    await classicCfReadIntegration(prisma,pg)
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
    await avatarRetirementIntegration(prisma, pg)
    if (process.platform === 'linux') {
      await filesystemIntegration(withProblemFilesLock)
      await classicRevisionIntegration(prisma, pg)
    }
  } finally {
    await prisma.$disconnect()
    await pg.query(`DROP SCHEMA ${schema} CASCADE`)
    await pg.end()
  }
}

async function problemVisibilityIntegration(prisma,pg) {
  const {ProblemService}=load('apps/api/src/modules/problem/problem.service.ts')
  await pg.query(`ALTER TABLE submission ADD COLUMN public boolean DEFAULT false, ADD COLUMN "creationDate" timestamptz DEFAULT now();
    INSERT INTO contest VALUES(80,'AFTER_CONTEST',now()-interval '1 hour',now()+interval '1 hour'),
      (81,'DURING_CONTEST',now()-interval '1 hour',now()+interval '1 hour'),
      (82,'AFTER_CONTEST',now()-interval '2 hours',now()-interval '1 hour'),
      (83,'NEVER',now()-interval '2 hours',now()-interval '1 hour'),
      (84,'DURING_CONTEST',now()+interval '1 hour',now()+interval '2 hours');
    INSERT INTO problem VALUES(80,'otog',true),(81,'otog',false);
    INSERT INTO submission(id,"userId","problemId","contestId",status) VALUES
      (80,1,80,80,'accept'),(81,1,80,80,'accept'),(82,2,80,81,'accept'),(83,1,81,82,'accept'),(84,2,81,83,'accept')`)
  const service=new ProblemService({problem:{findMany:async()=>[{id:80,submission:[]}]},$queryRaw:prisma.$queryRaw.bind(prisma)})
  const count=async(admin=false)=>(await service.findMany({show:true,isAdmin:admin}))[0].passedCount
  const passed=async(id=80,admin=false)=>(await service.findPassedUser({problemId:id,isAdmin:admin})).map(u=>u.id)
  assert.equal(await count(),1);assert.deepEqual(await passed(),[2])
  assert.equal(await count(true),2);assert.deepEqual(await passed(80,true),[2,1])
  assert.deepEqual(await passed(81),[1])
  await pg.query("UPDATE contest SET \"scoreboardPolicy\"='NEVER' WHERE id=81")
  assert.equal(await count(),0);assert.deepEqual(await passed(),[])
  await pg.query("UPDATE contest SET \"timeEnd\"=now()-interval '1 second' WHERE id=80")
  assert.equal(await count(),1);assert.deepEqual(await passed(),[1])
  await pg.query("INSERT INTO submission(id,\"userId\",\"problemId\",\"contestId\",status) VALUES(85,2,80,NULL,'accept')")
  assert.equal(await count(),2);assert.deepEqual(await passed(),[2,1])
  // A newer embargoed AC cannot become the public passedSubmission even
  // when an earlier practice AC qualifies the same user for the aggregate.
  await pg.query(`INSERT INTO submission(id,"userId","problemId","contestId",status,"creationDate") VALUES
    (86,2,80,84,'accept',now()+interval '1 second')`)
  let rows=await service.findPassedUser({problemId:80})
  assert.equal(rows.find(u=>u.id===2).passedSubmission.id,85)
  assert.equal((await service.findPassedUser({problemId:80,isAdmin:true})).find(u=>u.id===2).passedSubmission.id,86)
  assert.equal(await count(),2)
  await pg.query(`UPDATE contest SET "timeStart"=now()-interval '1 second' WHERE id=84`)
  rows=await service.findPassedUser({problemId:80})
  assert.equal(rows.find(u=>u.id===2).passedSubmission.id,86)
  assert.equal(await count(),2)
  // Exercise actual Prisma projections and canRead through HTTP, with
  // owner-only latest submission and a hidden contest problem.
  await pg.query(`ALTER TABLE problem ADD COLUMN name text DEFAULT 'Fixture',
    ADD COLUMN sname text, ADD COLUMN score int DEFAULT 100,
    ADD COLUMN "timeLimit" int DEFAULT 1000, ADD COLUMN "memoryLimit" int DEFAULT 64,
    ADD COLUMN "recentShowTime" timestamptz, ADD COLUMN "case" text, ADD COLUMN rating int;
    CREATE TABLE "contestProblem"("contestId" int,"problemId" int);
    INSERT INTO "contestProblem" VALUES(84,81);
    UPDATE contest SET "timeStart"=now()+interval '1 hour' WHERE id=84;
    UPDATE problem SET name='Hidden fixture' WHERE id=81`)
  const {NestFactory,Reflector}=apiRequire('@nestjs/core'),{Module}=apiRequire('@nestjs/common')
  const {RolesGuard}=load('apps/api/src/core/guards/roles.guard.ts')
  const {ProblemController}=load('apps/api/src/modules/problem/problem.controller.ts')
  const {ContestService}=load('apps/api/src/modules/contest/contest.service.ts')
  const {AuthService}=load('apps/api/src/modules/auth/auth.service.ts')
  const {UserService}=load('apps/api/src/modules/user/user.service.ts')
  Reflect.defineMetadata('design:paramtypes',[Reflector],RolesGuard)
  Reflect.defineMetadata('design:paramtypes',[ProblemService,ContestService,AuthService,UserService],ProblemController)
  class ProblemFixture {}
  Module({controllers:[ProblemController],providers:[
    {provide:ProblemService,useValue:new ProblemService(prisma)},
    {provide:ContestService,useValue:{}},{provide:AuthService,useValue:{}},{provide:UserService,useValue:{}},RolesGuard
  ]})(ProblemFixture)
  const app=await NestFactory.create(ProblemFixture,{logger:false,abortOnError:false})
  app.use((req,res,next)=>{
    const role=req.headers['x-fixture-role']
    if(role==='admin')req.user={id:3,role:'admin'}
    if(role==='owner')req.user={id:2,role:'user'}
    if(role==='user')req.user={id:1,role:'user'}
    next()
  })
  try{
    await app.listen(0,'127.0.0.1')
    const base='http://127.0.0.1:'+app.getHttpServer().address().port
    const get=async(route,role)=>{
      const response=await fetch(base+route,{headers:role?{'x-fixture-role':role}:{}})
      return {status:response.status,body:await response.json(),cache:response.headers.get('cache-control')}
    }
    for(const phase of ['before','during','after']){
      if(phase==='during')await pg.query(`UPDATE contest SET "timeStart"=now()-interval '1 hour' WHERE id=84`)
      if(phase==='after')await pg.query(`UPDATE contest SET "timeEnd"=now()-interval '1 second' WHERE id=84`)
      for(const role of [undefined,'user','owner','admin']){
        const table=await get('/problem',role), users=await get('/problem/80/user',role)
        assert.equal(table.status,200);assert.equal(users.status,200)
        assert.equal(table.cache,'private, no-store');assert.equal(users.cache,'private, no-store')
        const row=table.body.find(p=>p.id===80)
        assert.equal(row.passedCount,users.body.length)
        assert.equal(row.latestSubmission?.userId??null,role==='owner'?2:role==='user'?1:null)
        const hidden=await get('/problem/81/user',role)
        assert.equal(hidden.status,role==='admin'||(role&&phase==='during')?200:403)
        if(hidden.status===200)assert.equal(hidden.cache,'private, no-store')
        assert.equal(table.body.some(p=>p.id===81),role==='admin')
        assert.equal(users.body.find(u=>u.id===2).passedSubmission.id,role==='admin'||phase!=='before'?86:85)
      }
    }
  }finally{await app.close()}
  await pg.query('DROP TABLE "contestProblem";DELETE FROM submission WHERE id BETWEEN 80 AND 86;DELETE FROM contest WHERE id BETWEEN 80 AND 84;DELETE FROM problem WHERE id BETWEEN 80 AND 81;ALTER TABLE submission DROP COLUMN public,DROP COLUMN "creationDate";ALTER TABLE problem DROP COLUMN name,DROP COLUMN sname,DROP COLUMN score,DROP COLUMN "timeLimit",DROP COLUMN "memoryLimit",DROP COLUMN "recentShowTime",DROP COLUMN "case",DROP COLUMN rating')
  console.log('PASS: actual PostgreSQL problem counts and passed lists respect policy changes, deadlines, duplicate solves and practice')
}

async function classicAdmissionIntegration(prisma,pg) {
  const {SubmissionService}=load('apps/api/src/modules/submission/submission.service.ts')
  const {ContestService}=load('apps/api/src/modules/contest/contest.service.ts')
  await pg.query(`ALTER TABLE contest ADD COLUMN "gradingMode" text DEFAULT 'BEST_SUBMISSION';
    ALTER TABLE problem ADD COLUMN "timeLimit" int DEFAULT 1000, ADD COLUMN "memoryLimit" int DEFAULT 64;
    ALTER TABLE submission ADD COLUMN "creationDate" timestamptz DEFAULT now(), ADD COLUMN "queuedAt" timestamptz DEFAULT now(), ADD COLUMN "updateDate" timestamptz DEFAULT now();
    CREATE TABLE "contestProblem"("contestId" int REFERENCES contest(id),"problemId" int REFERENCES problem(id),PRIMARY KEY("contestId","problemId"));
    CREATE TABLE "contestScore"("contestId" int REFERENCES contest(id),"userId" int REFERENCES "user"(id),"problemId" int REFERENCES problem(id),score double precision,PRIMARY KEY("contestId","userId","problemId"));
    CREATE TABLE "userContest"("contestId" int REFERENCES contest(id),"userId" int REFERENCES "user"(id),PRIMARY KEY("contestId","userId"));
    ALTER TABLE submission ADD CONSTRAINT fixture_admission_contest_fk FOREIGN KEY("contestId") REFERENCES contest(id) NOT VALID;
    ALTER TABLE submission ADD CONSTRAINT fixture_admission_problem_fk FOREIGN KEY("problemId") REFERENCES problem(id) NOT VALID;
    CREATE TABLE "cfContest"("contestId" int);
    CREATE TABLE "otogProblemKeywordRules"("problemId" int,"requiredKeywords" text[],"bannedKeywords" text[]);
    CREATE TABLE "otogSubmissionRequest"("userId" int,"requestId" text,fingerprint text,"submissionId" int,PRIMARY KEY("userId","requestId"));
    INSERT INTO contest(id,"scoreboardPolicy","timeStart","timeEnd") VALUES
      (90,'DURING_CONTEST',now()-interval '1 hour',now()+interval '1 hour');
    INSERT INTO problem(id,area,show) VALUES(90,'otog',true);
    INSERT INTO "contestProblem" VALUES(90,90)`)
  let seq=9000
  const adapter=tx=>({
    $executeRaw:tx.$executeRaw.bind(tx),$queryRaw:tx.$queryRaw.bind(tx),
    problem:{
      findFirst:async({where:w})=>{
        if(w.contestProblem){
          const c=w.contestProblem.some
          const [row]=await tx.$queryRaw`SELECT P.id FROM problem P JOIN "contestProblem" CP ON CP."problemId"=P.id
             JOIN contest C ON C.id=CP."contestId" WHERE P.id=${w.id} AND P.area='otog' AND C.id=${c.contestId}
             AND C."timeStart"<=${c.contest.timeStart.lte} AND C."timeEnd">=${c.contest.timeEnd.gte}`
          return row??null
        }
        const [row]=await tx.$queryRaw`SELECT id FROM problem WHERE id=${w.id} AND area='otog' AND show`
        return row??null
      }
    },
    contest:{update:async({where,data})=>{
      const mode=typeof data.gradingMode==='object'?data.gradingMode.set:data.gradingMode
      if(mode!==undefined)await tx.$executeRaw`UPDATE contest SET "gradingMode"=${mode} WHERE id=${where.id}`
      return {id:where.id,gradingMode:mode}
    }},
    contestProblem:{delete:async({where})=>{const x=where.contestId_problemId;await tx.$executeRaw`DELETE FROM "contestProblem" WHERE "contestId"=${x.contestId} AND "problemId"=${x.problemId}`}},
    userContest:{upsert:async({create})=>tx.$executeRaw`INSERT INTO "userContest"("contestId","userId") VALUES(${create.contestId},${create.userId}) ON CONFLICT DO NOTHING`},
    submission:{
      create:async({data:d})=>{const id=++seq;const [row]=await tx.$queryRaw`INSERT INTO submission(id,"userId","problemId","contestId",status,"creationDate","queuedAt","updateDate") VALUES(${id},${d.userId},${d.problemId},${d.contestId},'waiting',${d.creationDate},${d.queuedAt},${d.updateDate}) RETURNING id,"creationDate","queuedAt","updateDate"`;return row},
      findUnique:async({where})=>{const [row]=await tx.$queryRaw`SELECT id,"creationDate","queuedAt","updateDate" FROM submission WHERE id=${where.id}`;return row}
    }
  })
  const db={$transaction:(cb,opts)=>prisma.$transaction(tx=>cb(adapter(tx)),opts)}
  const contest=new ContestService(db), service=new SubmissionService(db)
  service.fileCheck=()=>{}
  const request=(id,contestId=90)=>({userId:1,problemId:90,contestId,requestId:id,language:'cpp',file:{buffer:Buffer.from('test')},requireEligibility:true})
  await contest.updateContest(90,{gradingMode:'LATEST_SUBMISSION'})
  await contest.patchContest(90,{gradingMode:'BEST_SUBTASK'})
  // Hold the queue lock while the contest deadline changes. The request must
  // check the database clock after it can actually enter admission.
  let entered,release
  const started=new Promise(r=>entered=r),gate=new Promise(r=>release=r)
  const holder=prisma.$transaction(async tx=>{
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(140014,1)`
    entered();await gate
  })
  await started
  const waitForQueueBlock=async()=>{
    const deadline=Date.now()+3000
    while(Date.now()<deadline){
      const result=await pg.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=140014 AND objid=1 AND NOT granted")
      if(result.rowCount)return
      await new Promise(resolve=>setImmediate(resolve))
    }
    throw Error('Admission did not block on queue lock')
  }
  const expired=assert.rejects(()=>service.create(request('expired')),status(400))
  await waitForQueueBlock()
  await pg.query("UPDATE contest SET \"timeEnd\"=now()-interval '1 second' WHERE id=90")
  release();await holder;await expired
  await pg.query("UPDATE contest SET \"timeEnd\"=now()+interval '1 hour' WHERE id=90")
  await contest.toggleProblemToContest(90,90,false)
  await assert.rejects(()=>service.create(request('removed')),status(400))
  await pg.query('INSERT INTO "contestProblem" VALUES(90,90)')
  // A transaction that starts before the contest must record the time at
  // which it actually obtains admission, not its original transaction time.
  let entered2,release2
  const started2=new Promise(r=>entered2=r),gate2=new Promise(r=>release2=r)
  await pg.query(`UPDATE contest SET "timeStart"=now()+interval '1 hour' WHERE id=90`)
  const holder2=prisma.$transaction(async tx=>{
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(140014,1)`
    entered2();await gate2
  })
  await started2
  const pending=service.create(request('accepted'))
  await waitForQueueBlock()
  const start=(await pg.query('UPDATE contest SET "timeStart"=date_trunc(\'milliseconds\',clock_timestamp()) WHERE id=90 RETURNING "timeStart"')).rows[0].timeStart
  release2();await holder2
  const accepted=await pending
  assert(accepted.creationDate>=start)
  assert.deepEqual(accepted.creationDate,accepted.queuedAt)
  assert.deepEqual(accepted.creationDate,accepted.updateDate)
  await assert.rejects(()=>contest.updateContest(90,{gradingMode:'BEST_SUBMISSION'}),status(409))
  await assert.rejects(()=>contest.patchContest(90,{gradingMode:'LATEST_SUBMISSION'}),status(409))
  await contest.patchContest(90,{gradingMode:'BEST_SUBTASK'})
  await pg.query("UPDATE contest SET \"timeEnd\"=now()-interval '1 second' WHERE id=90")
  assert.deepEqual(await service.create(request('accepted')),accepted)
  await pg.query('UPDATE problem SET show=false WHERE id=90')
  await assert.rejects(()=>service.create(request('hidden',null)),status(400))
  await pg.query('UPDATE problem SET show=true WHERE id=90')
  assert((await service.create(request('practice',null))).id)
  // Deterministic two-order tests: hold the first operation at its actual
  // row-lock acquisition and observe the competing backend blocked on it.
  const overlap=async({first,second,lock,verify})=>{
    let pid,entered,release
    const started=new Promise(r=>entered=r),gate=new Promise(r=>release=r)
    const heldDb={$transaction:(cb,opts)=>prisma.$transaction(async tx=>{
      const a=adapter(tx),q=a.$queryRaw
      let held=false
      a.$queryRaw=async(strings,...args)=>{
        const result=await q(strings,...args)
        if(!held&&lock(strings.join('?'))){
          held=true;pid=(await q`SELECT pg_backend_pid() AS pid`)[0].pid
          entered();await gate
        }
        return result
      }
      return cb(a)
    },{...opts,timeout:10000})}
    const left=first(heldDb)
    // Attach a rejection observer before waiting for the gate. A failed
    // transaction must fail the test, not terminate Node unhandled.
    const firstSettled=Promise.allSettled([left])
    await Promise.race([started,firstSettled.then(([result])=>{throw result.reason??Error('First operation completed before the gate')})])
    const right=second()
    const results=Promise.allSettled([left,right])
    try{
      const deadline=Date.now()+3000
      let blocked=false
      while(Date.now()<deadline){
        const result=await pg.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])
        if(result.rowCount){blocked=true;break}
        await new Promise(r=>setImmediate(r))
      }
      assert(blocked,'second transaction did not wait on the authoritative row lock')
    }finally{release()}
    await verify(await results)
  }
  const makeService=db=>{const svc=new SubmissionService(db);svc.fileCheck=()=>{};return svc}
  const fulfilled=x=>assert.equal(x.status,'fulfilled',String(x.reason))
  const rejected=(x,code)=>{assert.equal(x.status,'rejected');assert.equal(x.reason.getStatus(),code)}
  const activeContest=()=>pg.query(`UPDATE contest SET "timeStart"=now()-interval '1 hour',"timeEnd"=now()+interval '1 hour' WHERE id=90`)
  await activeContest()
  await overlap({
    first:d=>new ContestService(d).toggleProblemToContest(90,90,false),
    second:()=>service.create(request('removal-first')),
    lock:q=>q.includes('FROM contest')&&q.includes('FOR UPDATE'),
    verify:([a,b])=>{fulfilled(a);rejected(b,400)}
  })
  await pg.query('INSERT INTO "contestProblem" VALUES(90,90)')
  await overlap({
    first:d=>makeService(d).create({...request('admission-first'),userId:2}),
    second:()=>contest.toggleProblemToContest(90,90,false),
    lock:q=>q.includes('FROM contest')&&q.includes('FOR SHARE'),
    verify:([a,b])=>{fulfilled(a);fulfilled(b)}
  })
  assert.equal((await pg.query('SELECT count(*)::int n FROM "userContest"')).rows[0].n,2)
  await pg.query('INSERT INTO "contestProblem" VALUES(90,90)')
  const hide=()=>prisma.$executeRawUnsafe('UPDATE problem SET show=false WHERE id=90')
  await overlap({
    first:d=>d.$transaction(async tx=>{await tx.$queryRaw`SELECT id FROM problem WHERE id=90 FOR UPDATE`;await tx.$executeRaw`UPDATE problem SET show=false WHERE id=90`}),
    second:()=>service.create(request('hide-first',null)),
    lock:q=>q.includes('FROM problem')&&q.includes('FOR UPDATE'),
    verify:([a,b])=>{fulfilled(a);rejected(b,400)}
  })
  await pg.query('UPDATE problem SET show=true WHERE id=90')
  await overlap({
    first:d=>makeService(d).create(request('practice-first',null)),
    second:hide,
    lock:q=>q.includes('FROM problem')&&q.includes('FOR SHARE'),
    verify:([a,b])=>{fulfilled(a);fulfilled(b)}
  })
  // A fresh contest may change modes before first admission, never after.
  await pg.query(`DELETE FROM "otogSubmissionRequest";DELETE FROM submission WHERE id>=9000;
    UPDATE problem SET show=true WHERE id=90`)
  await overlap({
    first:d=>new ContestService(d).patchContest(90,{gradingMode:'LATEST_SUBMISSION'}),
    second:()=>service.create(request('mode-first')),
    lock:q=>q.includes('FROM contest')&&q.includes('FOR UPDATE'),
    verify:([a,b])=>{fulfilled(a);fulfilled(b)}
  })
  assert.equal((await pg.query('SELECT "gradingMode" FROM contest WHERE id=90')).rows[0].gradingMode,'LATEST_SUBMISSION')
  await pg.query('DELETE FROM "otogSubmissionRequest";DELETE FROM submission WHERE id>=9000')
  await overlap({
    first:d=>makeService(d).create(request('mode-admission-first')),
    second:()=>contest.updateContest(90,{gradingMode:'BEST_SUBMISSION'}),
    lock:q=>q.includes('FROM contest')&&q.includes('FOR SHARE'),
    verify:([a,b])=>{fulfilled(a);rejected(b,409)}
  })
  assert.equal((await pg.query('SELECT "gradingMode" FROM contest WHERE id=90')).rows[0].gradingMode,'LATEST_SUBMISSION')
  // Existing aggregates of multiple users and pending/rejudged submissions
  // must survive a rejected mode update byte-for-byte. Worker persist's
  // scoring behavior is covered by the separate Python database suite.
  await pg.query(`INSERT INTO "contestScore" VALUES(90,1,90,50.5),(90,2,90,75.25)`)
  const scores=async()=>(await pg.query('SELECT * FROM "contestScore" ORDER BY "userId"')).rows
  const before=await scores()
  await assert.rejects(()=>contest.patchContest(90,{gradingMode:'BEST_SUBTASK'}),status(409))
  assert.deepEqual(await scores(),before)
  await pg.query(`ALTER TABLE submission DROP CONSTRAINT fixture_admission_contest_fk,DROP CONSTRAINT fixture_admission_problem_fk;
    DROP TABLE "userContest","contestProblem","contestScore","cfContest","otogProblemKeywordRules","otogSubmissionRequest";
    DELETE FROM submission WHERE id>=9000;DELETE FROM contest WHERE id=90;DELETE FROM problem WHERE id=90;
    ALTER TABLE submission DROP COLUMN "creationDate",DROP COLUMN "queuedAt",DROP COLUMN "updateDate";
    ALTER TABLE contest DROP COLUMN "gradingMode";ALTER TABLE problem DROP COLUMN "timeLimit",DROP COLUMN "memoryLimit"`)
  console.log('PASS: classic synchronized admission deadline, membership, visibility, replay and frozen grading-mode policy')
}

async function classicCfReadIntegration(prisma,pg) {
  const {ContestService}=load('apps/api/src/modules/contest/contest.service.ts')
  const {ContestPageService}=load('apps/api/src/modules/submission/contest-page.service.ts')
  const {AnnouncementService}=load('apps/api/src/modules/announcement/announcement.service.ts')
  const {SubmissionService}=load('apps/api/src/modules/submission/submission.service.ts')
  const {CodeforcesService}=load('apps/api/src/modules/codeforces/codeforces.service.ts')
  await pg.query(`ALTER TABLE contest ADD COLUMN name text DEFAULT 'classic';
    ALTER TABLE problem ADD COLUMN name text DEFAULT 'fixture problem', ADD COLUMN "timeLimit" int DEFAULT 1000, ADD COLUMN "memoryLimit" int DEFAULT 64, ADD COLUMN "attachmentMetadata" jsonb;
    CREATE TABLE "cfProblem"(id int PRIMARY KEY,"contestId" int,"problemId" int,letter text,points int,bundle text,config jsonb,validation text);
    CREATE TABLE "cfLock"("cfProblemId" int,"userId" int);
    CREATE TABLE "userContest"("userId" int,"contestId" int,PRIMARY KEY("userId","contestId"));
    CREATE TABLE "cfContest"("contestId" int PRIMARY KEY,phase text,settings jsonb DEFAULT '{}');
    CREATE TABLE "contestProblem"("contestId" int,"problemId" int,PRIMARY KEY("contestId","problemId"));
    CREATE TABLE announcement(id int PRIMARY KEY,"contestId" int,show boolean,value jsonb);
    INSERT INTO contest(id,"scoreboardPolicy","timeStart","timeEnd",name) VALUES
    (61,'DURING_CONTEST',now()+interval '1 hour',now()+interval '2 hours','Classic upcoming'),
    (62,'DURING_CONTEST',now()+interval '1 hour',now()+interval '2 hours','Draft secret'),
    (63,'DURING_CONTEST',now()-interval '1 hour',now()+interval '2 hours','Scheduled CF'),
    (64,'DURING_CONTEST',now()-interval '2 hours',now()-interval '1 hour','Cancelled CF'),
    (65,'DURING_CONTEST',now()-interval '2 hours',now()-interval '1 hour','Final CF');
    INSERT INTO "cfContest"("contestId",phase) VALUES(62,'draft'),(63,'scheduled'),(64,'cancelled'),(65,'final');
    INSERT INTO "cfProblem" VALUES(620,62,2,'A',100,'private-bundle-marker','{"taskType":"batch","timeLimit":1000,"memoryLimit":64,"referenceSource":"private-reference-marker"}','valid');
    INSERT INTO submission(id,"userId","problemId","contestId",status) VALUES(620,2,1,62,'accept'),(630,2,1,63,'accept'),(640,2,1,64,'accept'),(650,2,1,65,'accept');
    INSERT INTO "userContest" VALUES(2,62);
    INSERT INTO announcement SELECT id,id,true,jsonb_build_object('title',name) FROM contest WHERE id BETWEEN 61 AND 65;
    INSERT INTO announcement VALUES(66,62,false,'{"title":"hidden draft"}'),(67,NULL,true,'{"title":"general public"}'),(68,NULL,false,'{"title":"general hidden"}');
    INSERT INTO "contestProblem" VALUES(62,1),(63,1),(64,1),(65,1)`)
  // The fixture's contest metadata is a narrow projection. Adapter passes
  // the service's actual relation filter to Prisma and adds required display
  // fields only for the returned classic row.
  const db={$queryRaw:prisma.$queryRaw.bind(prisma),contest:{
    findUnique:async args=>{
      const row=await prisma.contest.findUnique({where:args.where,select:{id:true,name:true,timeStart:true,timeEnd:true,scoreboardPolicy:true}})
      return row?{...row,mode:'unrated',gradingMode:'classic',announce:null,contestProblem:[],_count:{announcements:1}}:null
    },
    findMany:async args=>(await prisma.contest.findMany({...args,select:{id:true,name:true,timeStart:true,timeEnd:true,scoreboardPolicy:true}}))
      .map(row=>({...row,mode:'unrated',gradingMode:'classic',announce:null}))
  },announcement:prisma.announcement,userContest:{findUnique:async({where})=>{
    const w=where.userId_contestId
    return (await prisma.$queryRaw`SELECT "userId","contestId" FROM "userContest" WHERE "userId"=${w.userId} AND "contestId"=${w.contestId}`)[0]??null
  }},submission:{
    findMany:args=>prisma.submission.findMany({...args,select:{id:true}})
  }}
  // The minimal fixture uses text rather than an enum for scoreboardPolicy,
  // but Prisma's scalar read maps the valid values in this test.
  const contests=new ContestService(db),startup=new ContestPageService(db,contests,{})
  const announcements=new AnnouncementService(db), submissions=new SubmissionService(db), cf=new CodeforcesService(db)
  cf.onModuleInit=()=>{}
  assert.equal((await startup.contestPage(61)).contest.name,'Classic upcoming')
  for(const id of [62,63,64,65]){
    assert.equal(await contests.findOneById(id),null)
    assert.equal(await contests.getContestDetail(id),null)
    assert.equal(await startup.contestPage(id),null)
  }
  assert.deepEqual(await announcements.findShownWithContestId(62),[])
  assert.equal((await announcements.findShownWithContestId(62,true))[0].value.title,'Draft secret')
  assert.equal((await announcements.findAllWithContestId(62)).length,2)
  for(const id of [61,63,64,65])assert.equal((await announcements.findShownWithContestId(id)).length,1)
  // Real HTTP dispatch with the actual controllers, decorators and RolesGuard.
  // Loopback-only test middleware supplies synthetic authenticated identities;
  // this is not a test of JWT issuance (covered separately).
  const {NestFactory,Reflector}=apiRequire('@nestjs/core')
  const {Module}=apiRequire('@nestjs/common')
  const {RolesGuard}=load('apps/api/src/core/guards/roles.guard.ts')
  const {ContestController}=load('apps/api/src/modules/contest/contest.controller.ts')
  const {ContestPageController}=load('apps/api/src/modules/submission/contest-page.controller.ts')
  const {AnnouncementController}=load('apps/api/src/modules/announcement/announcement.controller.ts')
  const {SubmissionController}=load('apps/api/src/modules/submission/submission.controller.ts')
  const {CodeforcesController}=load('apps/api/src/modules/codeforces/codeforces.controller.ts')
  Reflect.defineMetadata('design:paramtypes',[Reflector],RolesGuard)
  Reflect.defineMetadata('design:paramtypes',[ContestService],ContestController)
  Reflect.defineMetadata('design:paramtypes',[ContestPageService],ContestPageController)
  Reflect.defineMetadata('design:paramtypes',[AnnouncementService],AnnouncementController)
  Reflect.defineMetadata('design:paramtypes',[SubmissionService,ContestService],SubmissionController)
  Reflect.defineMetadata('design:paramtypes',[CodeforcesService],CodeforcesController)
  class VisibilityHttpFixture {}
  Module({controllers:[ContestController,ContestPageController,AnnouncementController,SubmissionController,CodeforcesController],providers:[
    {provide:ContestService,useValue:contests},{provide:ContestPageService,useValue:startup},
    {provide:AnnouncementService,useValue:announcements},{provide:SubmissionService,useValue:submissions},{provide:CodeforcesService,useValue:cf},RolesGuard
  ]})(VisibilityHttpFixture)
  const app=await NestFactory.create(VisibilityHttpFixture,{logger:false,abortOnError:false})
  app.use((req,res,next)=>{
    if(req.headers['x-fixture-role']==='admin')req.user={id:1,role:'admin'}
    if(req.headers['x-fixture-role']==='user')req.user={id:2,role:'user'}
    next()
  })
  try{
    await app.listen(0,'127.0.0.1')
    const port=app.getHttpServer().address().port
    const get=async(route,role)=>{
      const response=await fetch('http://127.0.0.1:'+port+route,{headers:role?{'x-fixture-role':role}:{}})
      return {status:response.status,body:await response.json(),cache:response.headers.get('cache-control')}
    }
    for(const role of [undefined,'user','admin']){
      for(const id of [62,63,64,65]){
        for(const suffix of ['', '/detail','/page','/problem/1','/scoreboard','/prize','/scoreHistory/2/']){
          const result=await get('/contest/'+id+suffix,role)
          assert.equal(result.status,404,JSON.stringify({id,role,suffix,result}))
          assert.equal(result.body.message,'Not Found')
        }
        const score=await get('/contest/'+id+'/score',role)
        assert.deepEqual(score.body,[])
        const problem=await get('/contest/'+id+'/problem/1/page',role)
        assert.equal(problem.status,role?404:401)
        const history=await get('/submission/contest/'+id+'?userId=2&problemId=1',role)
        assert.equal(history.status,role?200:401)
        if(role)assert.deepEqual(history.body,[])
        if(id!==62){
          const shown=await get('/announcement?show=true&contestId='+encodeURIComponent(JSON.stringify(String(id))),role)
          assert.equal(shown.status,200)
          assert.equal(shown.body.length,1)
          assert.equal(shown.body[0].id,id)
          const all=await get('/announcement?show=false&contestId='+encodeURIComponent(JSON.stringify(String(id))),role)
          assert.equal(all.status,role==='admin'?200:403)
          if(role==='admin')assert.equal(all.body[0].id,id)
        }
      }
      const detail=await get('/codeforces/62',role)
      assert.equal(detail.status,role==='admin'?200:404)
      if(role==='admin'){
        assert.equal(detail.cache,'private, no-store')
        assert.equal(detail.body.problems[0].bundle,'private-bundle-marker')
        assert.equal(detail.body.problems[0].config.referenceSource,'private-reference-marker')
      }else assert(!JSON.stringify(detail.body).includes('private-'))
      const adminDetail=await get('/codeforces/admin/62',role)
      assert.equal(adminDetail.status,role==='admin'?200:role?403:401)
      if(role==='admin')assert.equal(adminDetail.body.problems[0].bundle,'private-bundle-marker')
      const visible=await get('/announcement?show=true&contestId='+encodeURIComponent(JSON.stringify('62')),role)
      assert.equal(visible.status,200)
      assert.equal(visible.cache,'private, no-store')
      if(role==='admin')assert.equal(JSON.parse(visible.body[0].value).title,'Draft secret')
      else assert.deepEqual(visible.body,[])
      const hidden=await get('/announcement?show=false&contestId='+encodeURIComponent(JSON.stringify('62')),role)
      assert.equal(hidden.status,role==='admin'?200:403)
      if(role==='admin')assert.equal(hidden.body.length,2)
      const general=await get('/announcement?show=true',role)
      assert.equal(JSON.parse(general.body[0].value).title,'general public')
      assert.equal((await get('/contest/61',role)).body.name,'Classic upcoming')
      assert.equal((await get('/contest/61/page',role)).body.contest.name,'Classic upcoming')
      assert((await get('/contest/now',role)).body.every(row=>![62,63,64,65].includes(row.id)))
    }
  }finally{await app.close()}
  // Same contest row/xmin and cached metadata, but newly associated as CF:
  // the raw startup gate must reject before consulting the warm cache.
  await pg.query('INSERT INTO "cfContest"("contestId",phase) VALUES(61,\'draft\')')
  assert.equal(await startup.contestPage(61),null)
  await pg.query('DROP TABLE announcement,"cfContest","contestProblem","cfProblem","cfLock","userContest";DELETE FROM submission WHERE id IN (620,630,640,650);DELETE FROM contest WHERE id BETWEEN 61 AND 65;ALTER TABLE contest DROP COLUMN name;ALTER TABLE problem DROP COLUMN name,DROP COLUMN "timeLimit",DROP COLUMN "memoryLimit",DROP COLUMN "attachmentMetadata"')
  console.log('PASS: legacy CF metadata exclusion, current startup cache gate, draft announcement confidentiality and admin visibility')
}

async function cfExportIntegration() {
  const {CfCatalogService}=load('apps/api/src/modules/codeforces/catalog.service.ts')
  const {randomBytes}=require('node:crypto')
  const cwd=process.cwd(), temp=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'otog-cf-export-'))
  const bundle=randomBytes(16).toString('hex')
  try {
    process.chdir(temp)
    const dir=path.join('source','.codeforces',bundle),dest=path.join('source','900')
    fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(dest,{recursive:true})
    for(const n of [2,7]){
      fs.writeFileSync(path.join(dir,n+'.in'),String(n));fs.writeFileSync(path.join(dir,n+'.sol'),String(n*2))
    }
    fs.writeFileSync(path.join(dir,'task.h'),'#define MULTIPLIER 2')
    fs.writeFileSync(path.join(dir,'unsupported.hpp'),'// CF-only header')
    const manifest=()=>fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(Object.fromEntries(fs.readdirSync(dir).filter(n=>n!=='manifest.json').map(n=>[n,require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(dir,n))).digest('hex')]))))
    manifest()
    for(const name of ['subtask.json','command.yaml','check.cpp','interactive_script.py','9.in','9.sol'])
      fs.writeFileSync(path.join(dest,name),'stale')
    const service=new CfCatalogService({})
    let updated
    const tx={$queryRaw:async()=>[{input:'8',answer:'16'}],problem:{update:async args=>{updated=args.data}}}
    const cf={id:1,bundle,phase:'final',config:{taskType:'batch',fullTests:[2,7],timeLimit:1000,memoryLimit:64}}
    await assert.rejects(()=>service.exportTests(900,{...cf,config:{...cf.config,checkerSource:'int main(){return 1;}'}},tx),status(400))
    await assert.rejects(()=>service.exportTests(900,{...cf,config:{...cf.config,taskType:'library'}},tx),status(400))
    await assert.rejects(()=>service.exportTests(900,{...cf,phase:'draft'},tx),status(400))
    await assert.rejects(()=>service.exportTests(900,cf,tx),status(400))
    fs.unlinkSync(path.join(dir,'unsupported.hpp'))
    manifest()
    assert.equal(fs.readFileSync(path.join(dest,'check.cpp'),'utf8'),'stale')
    await service.exportTests(900,cf,tx)
    assert.equal(fs.readFileSync(path.join(dest,'task.h'),'utf8'),'#define MULTIPLIER 2')
    assert.deepEqual(fs.readdirSync(dest).sort(),['1.in','1.sol','2.in','2.sol','3.in','3.sol','subtask.json','task.h'])
    assert.equal(fs.readFileSync(path.join(dest,'1.in'),'utf8'),'2')
    assert.equal(fs.readFileSync(path.join(dest,'2.in'),'utf8'),'7')
    assert.equal(fs.readFileSync(path.join(dest,'3.sol'),'utf8'),'16')
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dest,'subtask.json'),'utf8')).data['subtask 1'],{case:'1-3',group:true,score:100})
    assert.deepEqual(updated,{case:'3',timeLimit:1000,memoryLimit:64})
    await assert.rejects(()=>service.exportTests(900,{...cf,config:{...cf.config,fullTests:[9]}},tx))
    console.log('PASS: CF standard batch export renumbers complete tests/hacks, removes stale layout, validates grouped scoring and rejects incompatible protocols')
  } finally {process.chdir(cwd);fs.rmSync(temp,{recursive:true,force:true})}
}

async function capacityIntegration(prisma,pg) {
  const {GradingService}=load('apps/api/src/modules/grading/grading.service.ts')
  const {prepareCapacity,commitCapacity,plan,parseOnlineCpus}=require('./grader-allocation/allocator.cjs')
  await pg.query(`CREATE TABLE "otogWorkerState"("workerId" int PRIMARY KEY,enabled boolean,"updatedAt" timestamptz DEFAULT now());
    CREATE TABLE "otogGraderAllocation"(id int PRIMARY KEY,count int,revision int,"appliedRevision" int,"updatedAt" timestamptz DEFAULT now());
    INSERT INTO "otogWorkerState" SELECT i,true,now() FROM generate_series(1,7)i;
    INSERT INTO "otogGraderAllocation" VALUES(1,7,1,1,now())`)
  await pg.query(fs.readFileSync(path.join(root,'packages/database/prisma/migrations/20261130160000_effective_grader_capacity/migration.sql'),'utf8'))
  const service=new GradingService(prisma)
  const state=async()=> (await pg.query('SELECT "workerId",enabled,"topologyPaused" FROM "otogWorkerState" ORDER BY "workerId"')).rows
  const enabled=async()=> (await state()).filter(w=>w.enabled).map(w=>w.workerId)
  await assert.rejects(()=>service.setEnabled(1,true),status(409))
  assert(await commitCapacity(prisma,1,7))
  await service.setEnabled(2,false)
  const small=plan({allocation:{count:7},workers:await state(),busy:[7]},parseOnlineCpus('0,2,4,6'))
  assert.equal(small.count,3);assert.deepEqual(small.drainingWorkers,[7])
  assert(await prepareCapacity(prisma,1,small.count))
  assert.deepEqual(await enabled(),[1,3])
  await assert.rejects(()=>service.setEnabled(4,true),status(409))
  await service.setEnabled(5,false) // cancel automatic resume while offline
  assert(await commitCapacity(prisma,1,3))
  // A fresh allocator instance reads only durable DB state; there is no
  // lastMaxGraders variable to survive a restart.
  delete require.cache[require.resolve('./grader-allocation/allocator.cjs')]
  const restarted=require('./grader-allocation/allocator.cjs')
  assert(await restarted.commitCapacity(prisma,1,3))
  assert.deepEqual(await enabled(),[1,3])
  // Simulate verified affinity on expansion, followed by hotplug while the
  // allocator waits for a competing transaction holding its allocation row.
  let online=parseOnlineCpus('0-7'),entered,release,holderPid
  const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r)
  const holder=prisma.$transaction(async tx=>{
    await tx.$queryRaw`SELECT id FROM "otogGraderAllocation" WHERE id=1 FOR UPDATE`
    holderPid=(await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid
    entered();await gate
  })
  await started
  const expansion=restarted.commitCapacity(prisma,1,7,()=>online.length===8)
  try {
    const deadline=Date.now()+3000
    let blocked=false
    while(Date.now()<deadline){
      const result=await pg.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[holderPid])
      if(result.rowCount){blocked=true;break}
      await new Promise(r=>setImmediate(r))
    }
    assert(blocked,'expansion must be blocked by allocation row lock')
    online=parseOnlineCpus('0,2,4,6')
  }finally{release();await holder}
  assert.equal(await expansion,false)
  assert.deepEqual(await enabled(),[1,3])
  online=parseOnlineCpus('0-7')
  assert(await restarted.commitCapacity(prisma,1,7,()=>online.length===8))
  assert.deepEqual(await enabled(),[1,3,4,6,7])
  await service.setEnabled(2,true)
  assert.deepEqual(await enabled(),[1,2,3,4,6,7])
  // A newer count revision wins over an old affinity plan.
  await pg.query('UPDATE "otogGraderAllocation" SET count=4,revision=2')
  assert.equal(await restarted.commitCapacity(prisma,1,7),false)
  assert(await restarted.prepareCapacity(prisma,2,2))
  assert(await restarted.commitCapacity(prisma,2,2))
  assert.deepEqual(await enabled(),[1,2])
  assert(await restarted.commitCapacity(prisma,2,4))
  assert.deepEqual(await enabled(),[1,2,3,4])
  await pg.query(`CREATE TABLE "otogWorkerJob"("workerId" int PRIMARY KEY,"submissionId" int UNIQUE);
    CREATE TABLE "otogWorkerMemoryReservation"("workerId" int PRIMARY KEY,"submissionId" int UNIQUE);
    INSERT INTO "otogWorkerMemoryReservation" VALUES(4,9004)`)
  // A topology reduction must preserve the reservation-only draining worker
  // even if applying host CPU masks fails part-way through.
  let host=parseOnlineCpus('0-7'), attempts=0
  const failing=restarted.createReconciler(prisma,{readOnline:()=>host,apply:async p=>{
    attempts++;assert.deepEqual(p.drainingWorkers,[4])
    throw Error('synthetic partial affinity failure')
  }})
  await service.setEnabled(2,false)
  host=parseOnlineCpus('0,2,4,6')
  await assert.rejects(()=>failing(),/synthetic partial affinity failure/)
  assert.equal(attempts,1)
  assert.deepEqual(await enabled(),[1,3])
  assert.equal((await pg.query('SELECT "effectiveCount" FROM "otogGraderAllocation"')).rows[0].effectiveCount,3)
  assert.deepEqual((await pg.query('SELECT "workerId" FROM "otogWorkerMemoryReservation"')).rows,[{workerId:4}])
  // Recreate the reconciler with no cached host state. Its first iteration
  // must apply again, preserve the manual pause and report the actual drain.
  let applied=[]
  const fresh=restarted.createReconciler(prisma,{readOnline:()=>host,apply:async p=>{applied.push(p)}})
  const smallStatus=await fresh()
  assert.equal(smallStatus.count,3);assert.deepEqual(smallStatus.drainingWorkers,[4])
  assert.deepEqual(await enabled(),[1,3]);assert.equal(applied.length,1)
  // An unchanged-revision apply can race a real count request. Block at the
  // host apply boundary; do not publish the obsolete plan after the revision.
  let enteredApply,resumeApply
  const atApply=new Promise(r=>enteredApply=r),applyGate=new Promise(r=>resumeApply=r)
  const racing=restarted.createReconciler(prisma,{readOnline:()=>host,apply:async()=>{enteredApply();await applyGate}})
  const inFlight=racing()
  await atApply
  await pg.query('UPDATE "otogGraderAllocation" SET count=2,revision=revision+1')
  resumeApply()
  assert.equal(await inFlight,null)
  assert.deepEqual(await enabled(),[1,3])
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM "otogWorkerMemoryReservation"')).rows[0].n,1)
  await pg.query('DELETE FROM "otogWorkerMemoryReservation" WHERE "workerId"=4')
  const latest=await fresh()
  assert.equal(latest.count,2);assert.deepEqual(latest.drainingWorkers,[])
  assert.deepEqual(await enabled(),[1,2])
  await pg.query('DROP TABLE "otogWorkerJob","otogWorkerMemoryReservation","otogWorkerState","otogGraderAllocation"')
  console.log('PASS: durable effective grader capacity, sparse CPU topology, manual pauses, restart recovery and revision barriers; real reconciliation failure/restart and reservation-only drain')
}

async function displayNameAndPaginationIntegration(prisma,pg) {
  const {UserService}=load('apps/api/src/modules/user/user.service.ts')
  const {SubmissionService}=load('apps/api/src/modules/submission/submission.service.ts')
  await pg.query('CREATE UNIQUE INDEX fixture_show_name ON "user"("showName")')
  const original=await pg.query('SELECT id,"showName" FROM "user" ORDER BY id')
  const one=new UserService(prisma),two=new UserService(prisma)
  // Both requests pass the real database precheck before either may write.
  let arrived=0,release
  const gate=new Promise(r=>release=r)
  for(const service of [one,two]){
    const read=service.findOneByShowName.bind(service)
    service.findOneByShowName=async name=>{
      const result=await read(name)
      if(++arrived===2)release()
      await gate
      return result
    }
  }
  const race=await Promise.allSettled([one.updateShowNameById('Fixture unique',1),two.updateShowNameById('Fixture unique',2)])
  assert.equal(race.filter(x=>x.status==='fulfilled').length,1)
  assert.equal(race.find(x=>x.status==='rejected').reason.getStatus(),409)
  assert.equal(Number((await pg.query('SELECT count(*) FROM "user" WHERE "showName"=$1',['Fixture unique'])).rows[0].count),1)
  const winner=(await pg.query('SELECT id FROM "user" WHERE "showName"=$1',['Fixture unique'])).rows[0].id
  assert.deepEqual(await new UserService(prisma).updateShowNameById('Fixture unique',winner),{showName:'Fixture unique'})
  await assert.rejects(()=>new UserService(prisma).updateShowNameById('Nobody',99999),status(404))
  for(const row of original.rows)await pg.query('UPDATE "user" SET "showName"=$1 WHERE id=$2',[row.showName,row.id])
  await pg.query('DROP INDEX fixture_show_name')
  // The minimal fixture omits the full returned relation payload, so adapt
  // only the select projection; execute the service's actual Prisma filters,
  // ordering, page limits and cursor on PostgreSQL.
  await pg.query(`CREATE TABLE "cfContest"("contestId" int PRIMARY KEY,phase text);
    INSERT INTO contest(id,"scoreboardPolicy","timeStart","timeEnd") VALUES(91,'DURING_CONTEST',now()-interval '1 hour',now()+interval '1 hour');
    ALTER TABLE submission ADD COLUMN "creationDate" timestamptz DEFAULT now();
    INSERT INTO submission(id,"userId","problemId","contestId",status,"creationDate") VALUES
      (101,1,1,91,'accept',now()),(102,1,1,91,'accept',now()-interval '1 hour'),
      (103,1,1,91,'accept',now()-interval '1 hour'),(104,1,1,91,'accept',now()-interval '2 hours'),
      (105,2,1,91,'accept',now())`)
  const service=new SubmissionService({submission:{findMany:args=>prisma.submission.findMany({...args,select:{id:true}})}})
  const page=offset=>service.getContestSubmissions({contestId:91,problemId:1,userId:1,offset,limit:2})
  const first=await page(1e9);assert.deepEqual(first.map(x=>x.id),[104,103])
  await pg.query(`INSERT INTO submission(id,"userId","problemId","contestId",status) VALUES(106,1,1,91,'accept')`)
  const second=await page(first.at(-1).id);assert.deepEqual(second.map(x=>x.id),[102,101])
  assert.deepEqual(await page(second.at(-1).id),[])
  assert.deepEqual((await page(1e9)).map(x=>x.id),[106,104])
  await pg.query('DELETE FROM submission WHERE id BETWEEN 101 AND 106;DELETE FROM contest WHERE id=91;DROP TABLE "cfContest";ALTER TABLE submission DROP COLUMN "creationDate"')
  console.log('PASS: concurrent display-name collision maps to 409 and ID-keyset contest history handles inversions, ties and new inserts')
}

// Use real PostgreSQL advisory locks and unique keys. Only contest admission
// and the unrelated queue payload are synthetic; the actual route/replay
// implementation and concurrent database transactions are exercised.
async function cfReplayIntegration(prisma, pg) {
  await pg.query(`CREATE TABLE "cfRun"("submissionId" int PRIMARY KEY,"requestId" text UNIQUE,kind text,plan jsonb);
    CREATE TABLE "cfLock"("cfProblemId" int,"userId" int)`)
  const { CodeforcesService }=load('apps/api/src/modules/codeforces/codeforces.service.ts')
  const service=new CodeforcesService(prisma)
  let open=true, sequence=5000
  service.lock=async(_tx,id)=>({id,phase:open?'scheduled':'final',now:new Date(),timeStart:new Date(Date.now()-10000),timeEnd:new Date(Date.now()+10000)})
  service.member=async()=>{}
  service.problem=async(_tx,id,problemId)=>({id:id*100+problemId,contestId:id,problemId,config:{taskType:'batch'}})
  service.queue=async(tx,userId,p,kind,phase,source,language,requestId,plan)=>{
    const id=++sequence
    await tx.$executeRaw`INSERT INTO submission(id,"userId","problemId","contestId",status) VALUES(${id},${userId},${p.problemId},${p.contestId},'waiting')`
    await tx.$executeRaw`INSERT INTO "cfRun"("submissionId","requestId",kind,plan) VALUES(${id},${requestId},${kind},${JSON.stringify(plan)}::jsonb)`
    return {id}
  }
  const viewer={id:1,role:'user'}, data={requestId:'shared',problemId:1,language:'cpp',sourceCode:'int main(){}'}
  const simultaneous=await Promise.all([service.submit(1,data,viewer),service.submit(1,data,viewer)])
  assert.deepEqual(simultaneous[0],simultaneous[1])
  await assert.rejects(()=>service.submit(2,data,viewer),status(409))
  await assert.rejects(()=>service.submit(1,{...data,sourceCode:'changed'},viewer),status(409))
  await assert.rejects(()=>service.practice(1,data,viewer),status(409))
  await assert.rejects(()=>service.hack(1,{requestId:data.requestId,targetId:2,input:'input'},viewer),status(409))
  const race={...data,requestId:'cross-contest-race'}
  const outcomes=await Promise.allSettled([service.submit(1,race,viewer),service.submit(2,race,viewer)])
  assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,1)
  assert.equal(outcomes.find(o=>o.status==='rejected').reason.getStatus(),409)
  open=false
  assert.deepEqual(await service.submit(1,data,viewer),simultaneous[0])
  const legacy={...data,requestId:'legacy'}
  const oldHash=createHash('sha256').update(JSON.stringify(legacy)).digest('hex')
  await pg.query(`INSERT INTO submission(id,"userId","problemId","contestId",status) VALUES(6000,1,1,1,'accept');
    INSERT INTO "cfRun" VALUES(6000,'1:legacy','contest','{"fingerprint":"${oldHash}"}')`)
  assert.deepEqual(await service.submit(1,legacy,viewer),{id:6000})
  await assert.rejects(()=>service.submit(2,legacy,viewer),status(409))
  const practice={...data,requestId:'old-practice'}
  const practiceHash=createHash('sha256').update(JSON.stringify(practice)).digest('hex')
  const hack={requestId:'old-hack',targetId:6000,input:'1'}
  const hackHash=createHash('sha256').update(JSON.stringify(hack)).digest('hex')
  await pg.query(`INSERT INTO submission(id,"userId","problemId","contestId",status) VALUES(6001,1,1,NULL,'accept'),(6002,1,1,1,'accept');
    INSERT INTO "cfRun" VALUES(6001,'1:old-practice','practice','{"fingerprint":"${practiceHash}"}'),(6002,'1:old-hack','hack','{"fingerprint":"${hackHash}"}')`)
  assert.deepEqual(await service.practice(1,practice,viewer),{id:6001})
  assert.deepEqual(await service.hack(1,hack,viewer),{id:6002})
  await assert.rejects(()=>service.practice(2,practice,viewer),status(409))
  await assert.rejects(()=>service.hack(2,hack,viewer),status(409))
  assert.equal(Number((await pg.query('SELECT count(*) FROM "cfRun"')).rows[0].count),5)
  await pg.query('DROP TABLE "cfRun","cfLock"; DELETE FROM submission WHERE id>=5000')
  console.log('PASS: real CF request-key replay locks, cross-contest races, legacy retries, and practice/hack separation')
}

// Actual coordinator, practice, publication and retry code with independent
// transactions on a disposable PostgreSQL schema. No grader programs run.
async function cfLifecycleIntegration(prisma,pg) {
  const {CodeforcesService}=load('apps/api/src/modules/codeforces/codeforces.service.ts')
  await pg.query(`ALTER TABLE problem ADD COLUMN "timeLimit" int, ADD COLUMN "memoryLimit" int;
    ALTER TABLE submission ADD COLUMN "updateDate" timestamptz;
    CREATE TABLE "cfContest"("contestId" int PRIMARY KEY,phase text,settings jsonb DEFAULT '{}',"updatedAt" timestamptz);
    CREATE TABLE "cfProblem"(id int PRIMARY KEY,"contestId" int,"problemId" int,bundle text,validation text,config jsonb,letter text,points int,UNIQUE("contestId","problemId"));
    CREATE SEQUENCE cf_fixture_problem_seq START 8000;
    ALTER TABLE "cfProblem" ALTER COLUMN id SET DEFAULT nextval('cf_fixture_problem_seq');
    ALTER TABLE "cfProblem" ALTER COLUMN validation SET DEFAULT 'pending';
    CREATE TABLE "cfRun"("submissionId" int PRIMARY KEY,"cfProblemId" int,kind text,phase text,plan jsonb,outcome jsonb,"preOutcome" jsonb,verified boolean DEFAULT false,"requestId" text UNIQUE);
    CREATE TABLE "cfHack"("targetId" int,state text);
    CREATE TABLE "submissionResult"("submissionId" int);
    CREATE TABLE "otogWorkerAttempt"("submissionId" int);
    INSERT INTO contest SELECT i,'DURING_CONTEST',now()-interval '2 hours',now()-interval '1 hour' FROM generate_series(101,125) i;
    INSERT INTO "cfContest"("contestId",phase) SELECT id,'scheduled' FROM contest WHERE id BETWEEN 101 AND 125;
    INSERT INTO problem VALUES(900,'codeforces',true,1000,64);
    INSERT INTO "cfProblem" VALUES(1001,101,900,'a','valid','{}'),(1002,125,900,'b','valid','{"taskType":"batch"}');
    INSERT INTO submission(id,"userId","problemId","contestId",status) VALUES(7001,1,900,101,'waiting'),(7002,1,900,NULL,'waiting');
    INSERT INTO "cfRun"("submissionId","cfProblemId",kind,phase,plan,"requestId") VALUES(7001,1001,'contest','pretest','{}','pending-contest'),(7002,1002,'practice','system','{}','pending-practice')`)
  const phases=async()=>Object.fromEntries((await pg.query('SELECT "contestId",phase FROM "cfContest"')).rows.map(r=>[r.contestId,r.phase]))
  const service=new CodeforcesService(prisma), other=new CodeforcesService(prisma)
  const originalLock=service.lock.bind(service)
  let cancelled=false,failed=false
  service.lock=async(tx,id)=>{
    if(id===102&&!cancelled){cancelled=true;await other.cancel(id)}
    if(id===103&&!failed){failed=true;throw Error('synthetic per-contest failure')}
    return originalLock(tx,id)
  }
  await service.coordinate()
  let state=await phases()
  assert.equal(state[101],'system_pending');assert.equal(state[102],'cancelled');assert.equal(state[103],'scheduled');assert.equal(state[104],'system_testing')
  await service.coordinate()
  state=await phases();assert.equal(state[125],'system_testing')
  await Promise.all([service.coordinate(),other.coordinate()])
  await service.coordinate();await service.coordinate()
  state=await phases()
  assert.equal(state[102],'cancelled');assert.equal(state[101],'system_pending');assert.equal(state[125],'final')
  assert.equal(state[103],'final')
  // Reopen during the gap between candidate read and acquisition of its lock.
  let reopened=false
  const admission=new CodeforcesService(prisma), lock=admission.lock.bind(admission)
  admission.lock=async(tx,id)=>{
    if(!reopened){reopened=true;await prisma.$transaction(async t=>{await other.lock(t,id);await t.$executeRaw`UPDATE "cfContest" SET phase='system_pending' WHERE "contestId"=${id}`})}
    return lock(tx,id)
  }
  const user={id:1,role:'user'}, data={problemId:900,requestId:'practice-race',sourceCode:'int main(){}',language:'cpp'}
  await assert.rejects(()=>admission.practice(900,data,user),status(404))
  await pg.query(`UPDATE "cfContest" SET phase='final' WHERE "contestId"=125; UPDATE problem SET show=false WHERE id=900`)
  await assert.rejects(()=>other.practice(900,data,user),status(404))
  await pg.query('UPDATE problem SET show=true WHERE id=900')
  // Hide the catalog problem after candidate selection, before the lock.
  const hiding=new CodeforcesService(prisma), hideLock=hiding.lock.bind(hiding)
  hiding.lock=async(tx,id)=>{
    await pg.query('UPDATE problem SET show=false WHERE id=900')
    return hideLock(tx,id)
  }
  await assert.rejects(()=>hiding.practice(900,data,user),status(404))
  await pg.query('UPDATE problem SET show=true WHERE id=900')
  other.queue=async(_tx,_user,p,kind)=>{assert.equal(p.id,1002);assert.equal(p.contestId,null);assert.equal(kind,'practice');return {id:9000}}
  assert.deepEqual(await other.practice(900,data,user),{id:9000})
  // A stale valid flag cannot publish while an author job is incomplete.
  // Use an independent private problem, not the already released practice problem.
  await pg.query("INSERT INTO problem VALUES(904,'codeforces',false,1000,64)")
  await pg.query(`INSERT INTO contest VALUES(130,'DURING_CONTEST',now()+interval '1 hour',now()+interval '2 hours');
    INSERT INTO "cfContest"("contestId",phase) VALUES(130,'draft');
    INSERT INTO "cfProblem" VALUES(1300,130,904,'current','valid','{}');
    INSERT INTO submission(id,"userId","problemId","contestId",status) VALUES(7301,1,904,130,'judgeError'),(7302,1,904,130,'accept');
    INSERT INTO "cfRun"("submissionId","cfProblemId",kind,phase,plan,outcome,"requestId") VALUES
    (7301,1300,'validator','validation','{"bundle":"current"}','{"verdict":"accepted"}','author1'),
    (7302,1300,'reference','validation','{"bundle":"current"}','{"verdict":"accepted"}','author2')`)
  await assert.rejects(()=>other.publish(130),status(409))
  await other.retry(130,7301)
  assert.equal((await pg.query('SELECT validation FROM "cfProblem" WHERE id=1300')).rows[0].validation,'pending')
  assert.equal((await pg.query('SELECT outcome FROM "cfRun" WHERE "submissionId"=7301')).rows[0].outcome,null)
  await assert.rejects(()=>other.publish(130),status(409))
  await pg.query(`UPDATE submission SET status='accept' WHERE id=7301;
    UPDATE "cfRun" SET outcome='{"verdict":"accepted"}' WHERE "submissionId"=7301;
    UPDATE "cfProblem" SET validation='valid' WHERE id=1300`)
  // Hold the actual retry transaction at its author-state update while
  // publication is concurrently waiting on the same contest advisory lock.
  await pg.query("UPDATE submission SET status='judgeError' WHERE id=7301")
  let entered,release
  const started=new Promise(r=>entered=r), gate=new Promise(r=>release=r)
  const retrying=new CodeforcesService({
    $transaction:(cb,options)=>prisma.$transaction(tx=>cb({
      $queryRaw:tx.$queryRaw.bind(tx),
      $executeRaw:async(strings,...values)=>{
        const result=await tx.$executeRaw(strings,...values)
        if(strings.join('?').includes('SET validation=\'pending\'')){entered();await gate}
        return result
      }
    }),options)
  })
  const retry=retrying.retry(130,7301)
  await started
  const publication=other.publish(130)
  const rejected=assert.rejects(()=>publication,status(409))
  release();await retry;await rejected
  assert.equal((await phases())[130],'draft')
  await pg.query(`UPDATE submission SET status='accept' WHERE id=7301;
    UPDATE "cfRun" SET outcome='{"verdict":"accepted"}' WHERE "submissionId"=7301;
    UPDATE "cfProblem" SET validation='valid' WHERE id=1300`)
  assert.deepEqual(await other.publish(130),{published:true})
  await pg.query("UPDATE submission SET status='judgeError' WHERE id=7301")
  await assert.rejects(()=>other.retry(130,7301),status(409))
  // Exercise both sides of the same catalog row lock with the actual
  // service methods. Only file snapshot and queue payloads are synthetic.
  const {CfCatalogService}=load('apps/api/src/modules/codeforces/catalog.service.ts')
  await pg.query(`CREATE TABLE "contestProblem"("contestId" int,"problemId" int,PRIMARY KEY("contestId","problemId"));
    INSERT INTO contest VALUES(131,'DURING_CONTEST',now()+interval '1 hour',now()+interval '2 hours'),(132,'DURING_CONTEST',now()+interval '1 hour',now()+interval '2 hours');
    INSERT INTO "cfContest"("contestId",phase) VALUES(131,'draft'),(132,'draft');
    INSERT INTO problem VALUES(901,'codeforces',true,1000,64),(902,'codeforces',false,1000,64)`)
  const db={
    problem:{findUnique:async({where})=>({id:where.id,timeLimit:1000,memoryLimit:64})},
    $transaction:(cb,opts)=>prisma.$transaction(tx=>cb({
      $queryRaw:tx.$queryRaw.bind(tx),$executeRaw:tx.$executeRaw.bind(tx),
      problem:{update:async({where,data})=>{
        await tx.$executeRaw`UPDATE problem SET show=${data.show} WHERE id=${where.id}`
        return {id:where.id,show:data.show}
      }},
      cfProblem:tx.cfProblem,
      contestProblem:{upsert:async({create})=>tx.$executeRaw`INSERT INTO "contestProblem" VALUES(${create.contestId},${create.problemId}) ON CONFLICT DO NOTHING`,
        create:tx.contestProblem.create.bind(tx.contestProblem),deleteMany:tx.contestProblem.deleteMany.bind(tx.contestProblem)}
    }),opts)
  }
  const author=new CodeforcesService(db),catalog=new CfCatalogService(db)
  author.detail=async()=>({phase:'draft'})
  author.snapshot=async()=>require('node:crypto').randomBytes(16).toString('hex')
  author.problem=async()=>({})
  author.queue=async()=>({id:1})
  const cfg=id=>({problemId:id,letter:'A',points:100,taskType:'batch',validatorSource:'',referenceSource:''})
  // Release wins: a public problem cannot be associated, and is not hidden.
  await assert.rejects(()=>author.saveProblem(131,cfg(901),user),status(409))
  assert.equal((await pg.query('SELECT show FROM problem WHERE id=901')).rows[0].show,true)
  // Association wins: a later release fails until cancellation/finalization.
  await author.saveProblem(132,cfg(902),user)
  await assert.rejects(()=>catalog.visibility(902,true),status(409))
  // A hidden problem associated with any other contest is not a new private
  // problem. This includes prior releases via contest-specific URLs.
  await assert.rejects(()=>author.saveProblem(131,cfg(902),user),status(409))
  await pg.query("UPDATE \"cfContest\" SET phase='final' WHERE \"contestId\"=132")
  await assert.rejects(()=>author.saveProblem(131,cfg(902),user),status(409))
  await pg.query("UPDATE \"cfContest\" SET phase='cancelled' WHERE \"contestId\"=132")
  assert.deepEqual(await catalog.visibility(902,true),{id:902,show:true})
  // Deterministically overlap actual catalog release and association.
  await pg.query("INSERT INTO problem VALUES(903,'codeforces',false,1000,64)")
  let releaseEntered,finishRelease,releasePid
  const releaseStarted=new Promise(r=>releaseEntered=r),releaseGate=new Promise(r=>finishRelease=r)
  const delayedDb={...db,$transaction:(cb,opts)=>db.$transaction(async tx=>{
    const update=tx.problem.update
    tx.problem.update=async args=>{
      const result=await update(args)
      releasePid=(await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid
      releaseEntered();await releaseGate
      return result
    }
    return cb(tx)
  },opts)}
  const releasing=new CfCatalogService(delayedDb).visibility(903,true)
  await releaseStarted
  const associating=assert.rejects(()=>author.saveProblem(131,cfg(903),user),status(409))
  try {
    const deadline=Date.now()+3000
    let blocked=false
    while(Date.now()<deadline){
      const result=await pg.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[releasePid])
      if(result.rowCount){blocked=true;break}
      await new Promise(r=>setImmediate(r))
    }
    assert(blocked,'association must wait for catalog release row lock')
  }finally{finishRelease();await releasing}
  await associating
  assert.equal((await pg.query('SELECT show FROM problem WHERE id=903')).rows[0].show,true)
  // Actual practice admission versus a draft save of the same released
  // problem. The service uses its real capacity/queue methods; only the
  // minimal fixture's Prisma insert projection and file snapshot are adapted.
  await pg.query(`ALTER TABLE submission ADD CONSTRAINT fixture_problem_fk FOREIGN KEY ("problemId") REFERENCES problem(id) NOT VALID`)
  let practicePid, practiceEntered, finishPractice
  const practiceStarted=new Promise(r=>practiceEntered=r),practiceGate=new Promise(r=>finishPractice=r)
  const practiceDb={$transaction:(cb,opts)=>prisma.$transaction(async tx=>{
    const adapter={
      $executeRaw:tx.$executeRaw.bind(tx),
      $queryRaw:async(strings,...values)=>{
        const result=await tx.$queryRaw(strings,...values)
        if(strings.join('?').includes('FOR SHARE OF P')){
          practicePid=(await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid
          practiceEntered();await practiceGate
        }
        return result
      },
      submission:{create:async({data:d})=>{
        const [row]=await tx.$queryRaw`INSERT INTO submission(id,"userId","problemId","contestId",status)
          VALUES(7990,${d.userId},${d.problemId},${d.contestId},${d.status}) RETURNING id`
        return row
      }}
    }
    return cb(adapter)
  },opts)}
  const realPractice=new CodeforcesService(practiceDb)
  const practicing=realPractice.practice(900,{...data,requestId:'save-practice-order'},user)
  await practiceStarted
  const saving=assert.rejects(()=>author.saveProblem(131,cfg(900),user),status(409))
  try{
    const deadline=Date.now()+3000
    let blocked=false
    while(Date.now()<deadline){
      const result=await pg.query(`SELECT 1 FROM pg_locks l
        WHERE l.locktype='advisory' AND l.classid=140014 AND l.objid=1
          AND NOT l.granted AND $1=ANY(pg_blocking_pids(l.pid))`,[practicePid])
      if(result.rowCount){blocked=true;break}
      await new Promise(r=>setImmediate(r))
    }
    assert(blocked,'draft save must wait on practice admission, not hold it while waiting on catalog')
  }finally{finishPractice()}
  assert.deepEqual(await practicing,{id:7990})
  await saving
  assert.equal((await pg.query('SELECT kind FROM "cfRun" WHERE "submissionId"=7990')).rows[0].kind,'practice')
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM "cfProblem" WHERE "contestId"=131 AND "problemId"=900')).rows[0].n,0)
  await pg.query('ALTER TABLE submission DROP CONSTRAINT fixture_problem_fk')
  // Opposite association-first order: hold the actual save transaction
  // after its INSERT and observe release blocked by the same problem lock.
  await pg.query("INSERT INTO problem VALUES(905,'codeforces',false,1000,64)")
  await pg.query("INSERT INTO contest VALUES(133,'DURING_CONTEST',now()+interval '1 hour',now()+interval '2 hours'); INSERT INTO \"cfContest\"(\"contestId\",phase) VALUES(133,'draft')")
  const overlap=async(makeFirst,makeSecond,pattern)=>{
    let entered,release,pid
    const started=new Promise(r=>entered=r),gate=new Promise(r=>release=r)
    const holdDb={...db,$transaction:(cb,opts)=>db.$transaction(async tx=>{
      let hit=false
      for(const method of ['$queryRaw','$executeRaw']){
        const original=tx[method]
        tx[method]=async(strings,...values)=>{
          const result=await original(strings,...values)
          if(!hit&&pattern(strings.join('?'))){
            hit=true;pid=(await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid
            entered();await gate
          }
          return result
        }
      }
      return cb(tx)
    },opts)}
    const first=makeFirst(holdDb), observed=Promise.allSettled([first])
    await Promise.race([started,observed.then(([x])=>{throw x.reason??Error('Missing lock barrier')})])
    const second=makeSecond(), results=Promise.allSettled([first,second])
    try{
      const deadline=Date.now()+3000
      let blocked=false
      while(Date.now()<deadline){
        if((await pg.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).rowCount){blocked=true;break}
        await new Promise(r=>setImmediate(r))
      }
      assert(blocked,'competing release must wait for the catalog lock')
    }finally{release()}
    const [a,b]=await results
    assert.equal(a.status,'fulfilled',String(a.reason))
    assert.equal(b.status,'rejected');assert.equal(b.reason.getStatus(),409)
  }
  await overlap(d=>{
    const svc=new CodeforcesService(d)
    svc.detail=author.detail;svc.snapshot=author.snapshot;svc.problem=author.problem;svc.queue=author.queue
    return svc.saveProblem(133,cfg(905),user)
  },()=>catalog.visibility(905,true),q=>q.includes('INSERT INTO "cfProblem"'))
  assert.equal((await pg.query('SELECT show FROM problem WHERE id=905')).rows[0].show,false)
  assert.equal((await pg.query('SELECT count(*)::int n FROM "cfProblem" WHERE "contestId"=133 AND "problemId"=905')).rows[0].n,1)
  const bound=(await pg.query('SELECT id,bundle FROM "cfProblem" WHERE "contestId"=133')).rows[0]
  await pg.query('UPDATE "cfProblem" SET validation=$1 WHERE id=$2',['valid',bound.id])
  await pg.query('INSERT INTO submission(id,"userId","problemId","contestId",status) VALUES(7351,1,905,133,\'accept\'),(7352,1,905,133,\'accept\')')
  for(const [sid,kind] of [[7351,'validator'],[7352,'reference']])
    await pg.query('INSERT INTO "cfRun"("submissionId","cfProblemId",kind,phase,plan,outcome,"requestId") VALUES($1,$2,$3,\'validation\',$4,$5,$6)',[sid,bound.id,kind,JSON.stringify({bundle:bound.bundle}),JSON.stringify({verdict:'accepted'}),'publication-'+sid])
  await overlap(d=>new CodeforcesService(d).publish(133),()=>catalog.visibility(905,true),q=>q.includes('FOR SHARE OF P'))
  assert.equal((await phases())[133],'scheduled')
  assert.equal((await pg.query('SELECT show FROM problem WHERE id=905')).rows[0].show,false)
  await other.cancel(133)
  assert.equal((await catalog.visibility(905,true)).show,true)

  // Actual migration service preflight: legacy draft and history share an
  // OTOG problem. Reject with guidance before copy, preserving both links.
  await pg.query("INSERT INTO problem VALUES(906,'otog',true,1000,64); INSERT INTO contest VALUES(134,'DURING_CONTEST',now()+interval '1 hour',now()+interval '2 hours'),(135,'DURING_CONTEST',now()-interval '2 hours',now()-interval '1 hour'); INSERT INTO \"cfContest\"(\"contestId\",phase) VALUES(134,'draft'),(135,'final'); INSERT INTO \"cfProblem\"(\"contestId\",\"problemId\",bundle,validation,config,letter,points) VALUES(134,906,'draft','valid','{}','A',100),(135,906,'history','valid','{}','A',100)")
  const legacyDb={...db,$queryRaw:prisma.$queryRaw.bind(prisma),problem:{
    ...db.problem,findMany:()=>prisma.$queryRaw`SELECT DISTINCT P.id FROM problem P JOIN "cfProblem" C ON C."problemId"=P.id WHERE P.area='otog'`
  }}
  const legacy=new CfCatalogService(legacyDb)
  legacy.copy=async()=>{throw Error('Incompatible legacy inventory must not allocate a copy')}
  const legacyLinks=async()=>(await pg.query('SELECT id,"contestId","problemId",bundle,config FROM "cfProblem" WHERE "problemId"=906 ORDER BY id')).rows
  const beforeLegacy=await legacyLinks()
  await assert.rejects(()=>legacy.migrateLegacy(),e=>e.getStatus()===409&&e.message.includes('independent private problem copy'))
  assert.deepEqual(await legacyLinks(),beforeLegacy)
  // Exercise the actual migration transaction after the copy boundary.
  // The earlier copy operation is modeled by a committed destination row;
  // the catalog's actual copy/storage implementation has its own fixtures.
  await pg.query("INSERT INTO problem VALUES(907,'otog',true,1000,64),(908,'codeforces',false,1000,64),(909,'codeforces',false,1000,64),(910,'otog',true,1000,64),(911,'codeforces',false,1000,64),(912,'otog',true,1000,64),(913,'codeforces',false,1000,64); INSERT INTO contest VALUES(136,'DURING_CONTEST',now()+interval '1 hour',now()+interval '2 hours'),(137,'DURING_CONTEST',now()+interval '1 hour',now()+interval '2 hours'),(138,'DURING_CONTEST',now()-interval '2 hours',now()-interval '1 hour'); INSERT INTO \"cfContest\"(\"contestId\",phase) VALUES(136,'draft'),(137,'draft'),(138,'final'); INSERT INTO \"cfProblem\"(\"contestId\",\"problemId\",bundle,validation,config,letter,points) VALUES(136,907,'move','valid','{\"problemId\":907}','A',100),(137,910,'move2','valid','{\"problemId\":910}','A',100),(138,912,'move3','valid','{\"problemId\":912}','A',100); INSERT INTO \"contestProblem\" VALUES(136,907),(137,910),(138,912)")
  const migration=(d,source,destination)=>{
    const instance=new CfCatalogService({...d,$queryRaw:prisma.$queryRaw.bind(prisma),problem:{
      ...d.problem,findMany:()=>prisma.$queryRaw`SELECT P.id FROM problem P WHERE P.id=${source} AND P.area='otog' AND EXISTS (SELECT 1 FROM "cfProblem" C WHERE C."problemId"=P.id)`
    }})
    instance.copy=async(id,area)=>{assert.equal(id,source);assert.equal(area,'codeforces');return {id:destination}}
    return instance
  }
  // Release wins and is committed; migration must retain the existing link.
  await overlap(d=>new CfCatalogService(d).visibility(908,true),()=>migration(db,907,908).migrateLegacy(),q=>q.includes('FOR NO KEY UPDATE'))
  assert.equal((await pg.query('SELECT "problemId" FROM "cfProblem" WHERE "contestId"=136')).rows[0].problemId,907)
  assert.equal((await pg.query('SELECT show FROM problem WHERE id=908')).rows[0].show,true)
  // Migration wins; the destination is now associated with a draft, and
  // a waiting visibility request cannot publish it.
  await overlap(d=>migration(d,907,909).migrateLegacy(),()=>catalog.visibility(909,true),q=>q.includes('UPDATE "cfProblem" SET "problemId"'))
  assert.equal((await pg.query('SELECT "problemId" FROM "cfProblem" WHERE "contestId"=136')).rows[0].problemId,909)
  assert.equal((await pg.query('SELECT show FROM problem WHERE id=909')).rows[0].show,false)
  assert.deepEqual((await pg.query('SELECT "problemId" FROM "contestProblem" WHERE "contestId"=136')).rows,[{problemId:909}])
  // Destination already reused by another contest: do not move or delete it.
  await pg.query("INSERT INTO \"cfProblem\"(\"contestId\",\"problemId\",bundle,validation,config,letter,points) VALUES(132,911,'reused','valid','{}','B',100)")
  await assert.rejects(()=>migration(db,910,911).migrateLegacy(),status(409))
  assert.equal((await pg.query('SELECT "problemId" FROM "cfProblem" WHERE "contestId"=137')).rows[0].problemId,910)
  assert.equal((await pg.query('SELECT "problemId" FROM "cfProblem" WHERE "contestId"=132 AND letter=\'B\'')).rows[0].problemId,911)
  // Emulate a lost response after a *real* migration COMMIT. Both the
  // destination row and a synthetic retained storage marker must survive.
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cf-migration-'))
  const marker=path.join(tmp,'destination.zip')
  fs.writeFileSync(marker,'synthetic retained destination')
  const uncertain={...db,$transaction:async(cb,opts)=>{
    await db.$transaction(cb,opts)
    throw Error('synthetic lost migration COMMIT response')
  }}
  try{
    await assert.rejects(()=>migration(uncertain,912,913).migrateLegacy(),/lost migration COMMIT/)
    assert.equal((await pg.query('SELECT "problemId" FROM "cfProblem" WHERE "contestId"=138')).rows[0].problemId,913)
    assert.equal((await pg.query('SELECT show FROM problem WHERE id=913')).rows[0].show,false)
    assert.equal(fs.readFileSync(marker,'utf8'),'synthetic retained destination')
  }finally{fs.rmSync(tmp,{recursive:true,force:true})}
  assert.deepEqual(await legacyLinks(),beforeLegacy)
  // Actual catalog/file/detail HTTP routes, real database visibility
  // predicates, and synthetic statement/attachment bytes. Use a private
  // temp directory and loopback object store; no production files or keys.
  await pg.query("ALTER TABLE problem ADD COLUMN name text DEFAULT 'Private fixture',ADD COLUMN sname text,ADD COLUMN score int DEFAULT 100,ADD COLUMN \"case\" text,ADD COLUMN examples jsonb,ADD COLUMN \"attachmentMetadata\" jsonb,ADD COLUMN \"recentShowTime\" timestamptz,ADD COLUMN rating int,ADD COLUMN \"classicRevision\" varchar(32),ADD COLUMN \"testcaseGeneration\" varchar(32),ADD COLUMN \"statementGeneration\" varchar(32); ALTER TABLE contest ADD COLUMN name text DEFAULT 'Contest fixture',ADD COLUMN mode text DEFAULT 'unrated',ADD COLUMN \"gradingMode\" text DEFAULT 'classic',ADD COLUMN announce text; CREATE TABLE \"cfLock\"(\"cfProblemId\" int,\"userId\" int,\"createdAt\" timestamptz DEFAULT now(),PRIMARY KEY(\"cfProblemId\",\"userId\")); CREATE TABLE \"userContest\"(\"userId\" int,\"contestId\" int,rank int,\"ratingAfterUpdate\" int,PRIMARY KEY(\"userId\",\"contestId\")); INSERT INTO \"userContest\" VALUES(1,133,NULL,NULL); UPDATE problem SET show=false,\"attachmentMetadata\"='{\"name\":\"starter.zip\",\"size\":15}' WHERE id=905; UPDATE \"cfContest\" SET phase='draft' WHERE \"contestId\"=133")
  // The disposable fixture changes SELECT * row types; discard cached plans.
  await prisma.$disconnect()
  const {NestFactory,Reflector}=apiRequire('@nestjs/core'),{Module}=apiRequire('@nestjs/common')
  const {RolesGuard}=load('apps/api/src/core/guards/roles.guard.ts')
  const {CfCatalogController}=load('apps/api/src/modules/codeforces/catalog.controller.ts')
  const {CodeforcesController}=load('apps/api/src/modules/codeforces/codeforces.controller.ts')
  const liveCatalog=new CfCatalogService(prisma), liveCf=new CodeforcesService(prisma)
  liveCf.onModuleInit=()=>{}
  class FixtureDatabase {}
  Reflect.defineMetadata('design:paramtypes',[Reflector],RolesGuard)
  Reflect.defineMetadata('design:paramtypes',[CfCatalogService,CodeforcesService,FixtureDatabase],CfCatalogController)
  Reflect.defineMetadata('design:paramtypes',[CodeforcesService],CodeforcesController)
  class ReleaseHttpFixture {}
  Module({controllers:[CfCatalogController,CodeforcesController],providers:[
    {provide:CfCatalogService,useValue:liveCatalog},{provide:CodeforcesService,useValue:liveCf},
    {provide:FixtureDatabase,useValue:prisma},RolesGuard
  ]})(ReleaseHttpFixture)
  const httpRoot=fs.mkdtempSync(path.join(os.tmpdir(),'cf-release-http-')),oldCwd=process.cwd()
  const previousEnvironment={...environment}
  const bytes=Buffer.from('fixture-starter'),pdf=Buffer.from('%PDF-private-fixture')
  fs.mkdirSync(path.join(httpRoot,'docs'))
  fs.writeFileSync(path.join(httpRoot,'docs','905.pdf'),pdf)
  let hits=0
  const objectStore=require('node:http').createServer((req,res)=>{
    if(req.method==='GET'&&req.url.split('?')[0]==='/synthetic/attachment/905.zip'){
      hits++;res.setHeader('content-length',bytes.length);res.end(bytes)
    }else{res.writeHead(404);res.end()}
  })
  let httpApp
  try{
    await new Promise((resolve,reject)=>{objectStore.once('error',reject);objectStore.listen(0,'127.0.0.1',resolve)})
    Object.assign(environment,{S3_ENDPOINT:'http://127.0.0.1:'+objectStore.address().port,S3_REGION:'us-east-1',S3_ACCESS_KEY_ID:'fixture',S3_SECRET_ACCESS_KEY:'fixture'})
    process.chdir(httpRoot)
    httpApp=await NestFactory.create(ReleaseHttpFixture,{logger:['error','warn'],abortOnError:false})
    httpApp.use((req,res,next)=>{
      const role=req.headers['x-fixture-role']
      if(role==='participant')req.user={id:1,role:'user'}
      if(role==='admin')req.user={id:3,role:'admin'}
      next()
    })
    await httpApp.listen(0,'127.0.0.1')
    const base='http://127.0.0.1:'+httpApp.getHttpServer().address().port+'/codeforces'
    const get=async(route,role)=>fetch(base+route,{headers:role?{'x-fixture-role':role}:{}})
    for(const phase of ['draft','scheduled-future','running','cancelled','final','released']){
      if(phase==='scheduled-future')await liveCf.publish(133)
      if(phase==='running')await pg.query("UPDATE contest SET \"timeStart\"=now()-interval '1 hour' WHERE id=133")
      if(phase==='cancelled')await liveCf.cancel(133)
      if(phase==='final')await pg.query("UPDATE \"cfContest\" SET phase='final' WHERE \"contestId\"=133")
      if(phase==='released')await liveCatalog.visibility(905,true)
      for(const role of [undefined,'participant','admin']){
        const admin=role==='admin',publicCatalog=admin||phase==='released'
        const catalogDetail=await get('/problemset/905',role)
        assert.equal(catalogDetail.status,publicCatalog?200:404)
        if(publicCatalog){
          const p=await catalogDetail.json()
          assert.equal(p.id,905);assert.equal(p.show,phase==='released')
          assert.equal(p.canPractice,phase==='released')
        }
        const detail=await get('/133',role)
        assert.equal(detail.status,phase==='draft'&&!admin?404:200)
        if(detail.status===200){
          const result=await detail.json()
          assert.equal(result.problems.length,admin||!['draft','scheduled-future'].includes(phase)?1:0)
          if(!admin)assert(!JSON.stringify(result).includes('validatorSource'))
        }
        for(const [route,expected] of [['statement',pdf],['attachment',bytes]]){
          for(const query of ['', '?contestId=133','?contestId=132']){
            const permitted=publicCatalog||(query==='?contestId=133'&&['running','final'].includes(phase))
            const oldHits=hits
            const response=await get('/'+route+'/905'+query,role)
            assert.equal(response.status,permitted?200:404,JSON.stringify({phase,role,route,query}))
            if(permitted){
              assert.deepEqual(Buffer.from(await response.arrayBuffer()),expected)
              assert.match(response.headers.get('cache-control'),/private/)
            }else{
              await response.text()
              assert.equal(hits,oldHits,'Denied file request reached object storage')
            }
          }
        }
      }
    }
  }finally{
    if(httpApp)await httpApp.close()
    objectStore.closeAllConnections();await new Promise(resolve=>objectStore.close(resolve))
    process.chdir(oldCwd);fs.rmSync(httpRoot,{recursive:true,force:true})
    for(const key of Object.keys(environment))if(!(key in previousEnvironment))delete environment[key]
    Object.assign(environment,previousEnvironment)
  }
  await pg.query('DROP TABLE "cfLock","userContest";ALTER TABLE problem DROP COLUMN name,DROP COLUMN sname,DROP COLUMN score,DROP COLUMN "case",DROP COLUMN examples,DROP COLUMN "attachmentMetadata",DROP COLUMN "recentShowTime",DROP COLUMN rating,DROP COLUMN "classicRevision",DROP COLUMN "testcaseGeneration",DROP COLUMN "statementGeneration";ALTER TABLE contest DROP COLUMN name,DROP COLUMN mode,DROP COLUMN "gradingMode",DROP COLUMN announce')
  await prisma.$disconnect()
  console.log('PASS actual CF catalog detail, statement and attachment HTTP release matrix for guest, participant and admin')
  // Legacy accidental public draft cannot be published even with valid checks.
  await pg.query(`INSERT INTO "cfProblem"("contestId","problemId",bundle,validation,config,letter,points) VALUES(131,901,'c','valid','{}','A',100)`)
  await assert.rejects(()=>other.publish(131),status(409))
  await pg.query('DROP TABLE "contestProblem";DELETE FROM problem WHERE id BETWEEN 901 AND 913')
  await pg.query(`DROP TABLE "cfRun","cfContest","cfProblem","cfHack","submissionResult","otogWorkerAttempt";
    DELETE FROM submission WHERE id>=7000;DELETE FROM contest WHERE id>=101;DELETE FROM problem WHERE id=900;DROP SEQUENCE cf_fixture_problem_seq;
    ALTER TABLE problem DROP COLUMN "timeLimit", DROP COLUMN "memoryLimit";
    ALTER TABLE submission DROP COLUMN "updateDate"`)
  console.log('PASS: CF cancelled candidate, fair coordinator batches and failure isolation, practice revalidation, and author retry/publication barriers')
}

// Use the actual migration and Prisma transactions in the disposable schema.
async function authSessionIntegration(prisma, pg) {
  await pg.query(`CREATE TABLE "refreshToken" (
    id VARCHAR(255) PRIMARY KEY, "userId" INTEGER, "jwtId" VARCHAR(255),
    used BOOLEAN DEFAULT false, "expiryDate" TIMESTAMPTZ(6),
    "creationDate" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "updateDate" TIMESTAMPTZ(6) NOT NULL DEFAULT now()
  )`)
  await pg.query(fs.readFileSync(path.join(root, 'packages/database/prisma/migrations/20261129010000_refresh_session_lineage/migration.sql'), 'utf8'))
  const { AuthService, ACCESS_TOKEN_TTL_SECONDS } = load('apps/api/src/modules/auth/auth.service.ts')
  const { JwtService } = apiRequire('@nestjs/jwt')
  const signer = new JwtService({ secret: 'local-auth-fixture-only', signOptions: { expiresIn: ACCESS_TOKEN_TTL_SECONDS } })
  const { hashPassword } = load('apps/api/src/utils/password.ts')
  const { UserService } = load('apps/api/src/modules/user/user.service.ts')
  const accountPassword = 'fixture-account-password'
  await pg.query(`CREATE TYPE enum_user_role AS ENUM ('user','admin');
    ALTER TABLE "user" ALTER COLUMN role TYPE enum_user_role USING role::enum_user_role;
    ALTER TABLE "user" ADD COLUMN password text NOT NULL DEFAULT '',
      ADD COLUMN "updateDate" timestamptz NOT NULL DEFAULT now()`)
  await pg.query(fs.readFileSync(path.join(root, 'packages/database/prisma/migrations/20261130010000_login_auth_revision/migration.sql'), 'utf8'))
  await pg.query('UPDATE "user" SET password=$1 WHERE id=1', [await hashPassword(accountPassword)])
  const newService = db => new AuthService({}, signer, db ?? prisma)
  const service = newService()
  const issue = async (auth = service, password = accountPassword) =>
    (await auth.login(await auth.validateUser('public', password))).token
  const claims = token => signer.verify(token.accessToken, { algorithms: ['HS256'], ignoreExpiration: true })
  const rotate = (auth, token, rid = token.refreshToken.id) => auth.refreshSession(rid, claims(token).jti, claims(token).id)
  const active = token => service.resolveAccessIdentity(claims(token))
  const forbidden = error => error.getStatus?.() === 403
  const unauthorized = error => error.getStatus?.() === 401

  // Override only the create operation in a REAL transaction to control the
  // exact point between consumption and successor creation.
  const intercepted = (beforeCreate, afterCommit) => ({
    user: prisma.user,
    $transaction: async (operation, options) => {
      const result = await prisma.$transaction(tx => operation({
        $queryRaw: tx.$queryRaw.bind(tx),
        user: tx.user,
        refreshToken: {
          findUnique: tx.refreshToken.findUnique.bind(tx.refreshToken),
          findFirst: tx.refreshToken.findFirst.bind(tx.refreshToken),
          updateMany: tx.refreshToken.updateMany.bind(tx.refreshToken),
          create: async args => { await beforeCreate?.(); return tx.refreshToken.create(args) },
        },
      }), options)
      await afterCommit?.()
      return result
    },
  })

  const unrelated = await issue()
  const first = await issue()
  // A failure after UPDATE but before INSERT must roll back consumption.
  await assert.rejects(() => rotate(newService(intercepted(() => { throw Error('synthetic create failure') })), first), /synthetic create failure/)
  await active(first)
  // Commit succeeds but its HTTP result is lost. Recovery must survive a new
  // service instance and return the same RID/JTI, not create another session.
  await assert.rejects(() => rotate(newService(intercepted(undefined, () => { throw Error('synthetic lost response') })), first), /synthetic lost response/)
  const recovered = (await rotate(newService(), first)).token
  const retries = await Promise.all(Array.from({ length: 6 }, () => rotate(newService(), first)))
  assert(retries.every(x => x.token.refreshToken.id === recovered.refreshToken.id && claims(x.token).jti === claims(recovered).jti))
  assert.equal(await prisma.refreshToken.count({ where: { sessionId: first.refreshToken.id, used: false } }), 1)
  await assert.rejects(() => active(first), unauthorized)
  await active(recovered)

  // A consumed predecessor may expire just after rotation, but the bounded
  // exact-pair recovery must still return its immediate active successor.
  const nearExpiry = await issue()
  const afterExpiry = (await rotate(service, nearExpiry)).token
  await prisma.refreshToken.update({ where: { id: nearExpiry.refreshToken.id }, data: { expiryDate: new Date(Date.now() - 1000) } })
  assert.equal((await rotate(newService(), nearExpiry)).token.refreshToken.id, afterExpiry.refreshToken.id)
  const expiredUnused = await issue()
  await prisma.refreshToken.update({ where: { id: expiredUnused.refreshToken.id }, data: { expiryDate: new Date(Date.now() - 1000) } })
  await assert.rejects(() => rotate(service, expiredUnused), forbidden)

  // Simulate R0 -> R1 -> R2, then a very late R1 response. R1's exact pair
  // is no longer replayable; the browser instead retains R2's actual RID.
  const v0 = await issue()
  const v1 = (await rotate(service, v0)).token
  const v2 = (await rotate(service, v1)).token
  const c1 = claims(v1), c2 = claims(v2)
  assert.equal(c1.sid, c2.sid)
  assert(c2.rg > c1.rg)
  assert.notEqual(c1.sid, v0.refreshToken.id)
  await prisma.refreshToken.update({ where: { id: v1.refreshToken.id }, data: { rotatedAt: new Date(Date.now() - 120000) } })
  await assert.rejects(() => rotate(newService(), v1), forbidden)
  const { refreshCookieName, selectRefreshCookie } = load('packages/contract/src/index.ts')
  const delayedJar = { RID: v1.refreshToken.id, RIDFamily: c1.sid,
    [refreshCookieName(c1.sid, c1.rg)]: v1.refreshToken.id,
    [refreshCookieName(c2.sid, c2.rg)]: v2.refreshToken.id }
  const picked = selectRefreshCookie(delayedJar).rid
  assert.equal(picked, v2.refreshToken.id)
  const restored = (await rotate(newService(), v1, picked)).token
  assert.equal(restored.refreshToken.id, v2.refreshToken.id)
  assert.equal(claims(restored).exp, claims(v2).exp)
  await service.revokeSession(picked)
  await assert.rejects(() => rotate(newService(), v1, picked), forbidden)

  // Advance the persisted rotation timestamp beyond the recovery window.
  await prisma.refreshToken.update({ where: { id: first.refreshToken.id }, data: { rotatedAt: new Date(Date.now() - 120000) } })
  await assert.rejects(() => rotate(newService(), first), forbidden)
  const mixed = (await rotate(newService(), first, recovered.refreshToken.id)).token
  assert.equal(mixed.refreshToken.id, recovered.refreshToken.id)
  assert.equal(claims(mixed).jti, claims(recovered).jti)
  assert.equal(claims(mixed).exp, claims(recovered).exp)
  await assert.rejects(() => rotate(service, unrelated, recovered.refreshToken.id), forbidden)
  await assert.rejects(() => service.refreshSession(recovered.refreshToken.id, claims(recovered).jti, 2), forbidden)
  for (const invalid of ['', -1, 1.5, null]) await assert.rejects(() => service.refreshSession(recovered.refreshToken.id, claims(recovered).jti, invalid), forbidden)

  // A cookie name or stale browser binding must not cause revocation of
  // another actual database family, including a different login of one user.
  const boundA = await issue()
  const boundB = await issue()
  await assert.rejects(() => service.revokeSession(boundB.refreshToken.id, { family: claims(boundA).sid }), forbidden)
  await assert.rejects(() => service.revokeSession(boundB.refreshToken.id, { legacyJti: claims(boundA).jti }), forbidden)
  await active(boundA); await active(boundB)
  const boundNext = (await rotate(service, boundA)).token
  await service.revokeSession(boundA.refreshToken.id, { family: claims(boundA).sid })
  await assert.rejects(() => active(boundNext), unauthorized)
  await active(boundB)
  await prisma.refreshToken.create({ data: { id: 'legacy-bound-rid', userId: 1, jwtId: 'legacy-bound-jti', expiryDate: new Date(Date.now() + 60000) } })
  await assert.rejects(() => service.revokeSession('legacy-bound-rid', { legacyJti: 'wrong-jti' }), forbidden)
  assert.equal((await prisma.refreshToken.findUnique({ where: { id: 'legacy-bound-rid' } })).used, false)
  await service.revokeSession('legacy-bound-rid', { legacyJti: 'legacy-bound-jti' })
  assert.equal((await prisma.refreshToken.findUnique({ where: { id: 'legacy-bound-rid' } })).used, true)

  // Logout first: a subsequent refresh cannot recreate an active token.
  const logoutFirst = await issue()
  await service.revokeSession(logoutFirst.refreshToken.id)
  await assert.rejects(() => rotate(service, logoutFirst), forbidden)

  // Refresh holds the user row lock while the successor is not yet written.
  // Concurrent logout must wait and then revoke that successor too.
  const racing = await issue()
  let entered, release
  const started = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const pending = rotate(newService(intercepted(async () => { entered(); await gate })), racing)
  await started
  let logoutFinished = false
  const logout = service.revokeSession(racing.refreshToken.id).then(() => { logoutFinished = true })
  try {
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(logoutFinished, false)
  } finally { release() }
  const late = (await pending).token
  await logout
  await assert.rejects(() => active(late), unauthorized)
  await assert.rejects(() => rotate(service, racing), forbidden)
  await assert.rejects(() => rotate(service, late), forbidden)
  await active(unrelated)
  // A late response after a committed rotation cannot restore a revoked family.
  await service.revokeSession(first.refreshToken.id)
  await assert.rejects(() => active(recovered), unauthorized)
  await assert.rejects(() => rotate(service, first, recovered.refreshToken.id), forbidden)
  await active(unrelated)

  // An existing pre-migration token can rotate without a forced login.
  await prisma.refreshToken.create({ data: { id: 'legacy-rid', userId: 1, jwtId: 'legacy-jti', expiryDate: new Date(Date.now() + 60000) } })
  const legacy = await service.refreshSession('legacy-rid', 'legacy-jti', 1)
  await active(legacy.token)
  await service.revokeSession('legacy-rid')
  await assert.rejects(() => active(legacy.token), unauthorized)

  // Authentication proof predates an account edit: no initial session may
  // be issued, even if an administrator changes the role away and back.
  const users = new UserService(prisma)
  const oldProof = await service.validateUser('public', accountPassword)
  await users.updateUser(1, { role: 'admin' })
  await users.updateUser(1, { role: 'user' })
  await assert.rejects(() => service.login(oldProof), unauthorized)
  const passwordProof = await service.validateUser('public', accountPassword)
  const changedPassword = 'fixture-new-account-password'
  await users.updateUser(1, { password: changedPassword })
  await assert.rejects(() => service.login(passwordProof), unauthorized)
  assert.equal(await service.validateUser('public', accountPassword), null)

  // The opposite ordering: initial issuance holds the row lock, and the
  // concurrent account change must revoke the session that just committed.
  let loginEntered, releaseLogin
  const loginStarted = new Promise(resolve => { loginEntered = resolve })
  const loginGate = new Promise(resolve => { releaseLogin = resolve })
  const pendingLogin = issue(newService(intercepted(async () => {
    loginEntered(); await loginGate
  })), changedPassword)
  await loginStarted
  const accountChange = users.updateUser(1, { role: 'admin' })
  releaseLogin()
  const initial = await pendingLogin
  await accountChange
  await assert.rejects(() => active(initial), unauthorized)
  await assert.rejects(() => rotate(service, initial), forbidden)

  // Legacy password hashing must also be conditional on the proof revision.
  // Simulate a pre-migration SHA256 hash with the repository's actual format.
  const legacyPassword = 'fixture-legacy-password'
  await pg.query('UPDATE "user" SET password=$1 WHERE id=1',
    [createHash('sha256').update(legacyPassword).digest('hex')])
  const staleLegacy = await service.validateUser('public', legacyPassword)
  assert(staleLegacy)
  await users.updateUser(1, { password: changedPassword })
  await assert.rejects(() => service.login(staleLegacy), unauthorized)
  assert(await service.validateUser('public', changedPassword))
  console.log('PASS: real PostgreSQL atomic refresh, lost response recovery, restart, replay window, session binding, both logout orderings and legacy compatibility')
}

// Real migrations/transactions and multiple service instances; all remote
// Cloudinary calls are synthetic and cannot reach the network.
async function avatarRetirementIntegration(owner,pg) {
  // This fixture is confined to the disposable test DB. Provision the same
  // restricted role name as production BEFORE applying the migration.
  await pg.query("DO $role$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='otog_api_runtime') THEN CREATE ROLE otog_api_runtime NOLOGIN; END IF; END $role$")
  await pg.query("DO $grant$ BEGIN EXECUTE format('GRANT USAGE ON SCHEMA %I TO otog_api_runtime',current_schema()); END $grant$")
  await pg.query('GRANT SELECT (id), UPDATE (id) ON "user" TO otog_api_runtime')
  for (const name of ['20261013050000_cloudinary_avatars','20261130142000_avatar_retirement'])
    await pg.query(fs.readFileSync(path.join(root,'packages/database/prisma/migrations',name,'migration.sql'),'utf8'))
  // SET LOCAL applies only inside each transaction. Execute the actual
  // service and trigger with API-role privileges, not the fixture owner.
  const run=(cb,options)=>owner.$transaction(async tx=>{
    await tx.$executeRaw`SET LOCAL ROLE otog_api_runtime`
    return cb(tx)
  },options)
  const prisma={
    $transaction:run,
    $queryRaw:(...a)=>run(tx=>tx.$queryRaw(...a)),
    $executeRaw:(...a)=>run(tx=>tx.$executeRaw(...a))
  }
  const { AvatarService }=load('apps/api/src/modules/user/avatar.service.ts')
  const keys=['CLOUDINARY_CLOUD_NAME','CLOUDINARY_API_KEY','CLOUDINARY_API_SECRET']
  const previous=keys.map(k=>process.env[k])
  const assets=new Set(), destroyed=[]
  let failDestroy=false, failUpload=false
  const mock=async(action,params)=>{
    const id=params.public_id
    if(action==='upload'){
      assets.add(id)
      if(failUpload){failUpload=false;throw Error('synthetic lost remote upload response')}
      return {public_id:id,version:123,format:'jpg',resource_type:'image'}
    }
    if(failDestroy){failDestroy=false;throw Error('synthetic remote failure')}
    destroyed.push(id)
    return {result:assets.delete(id)?'ok':'not found'}
  }
  const newService=(db=prisma,call=mock)=>{const s=new AvatarService(db);s.call=call;return s}
  const wrap=mode=>({
    $queryRaw:(...a)=>prisma.$queryRaw(...a),$executeRaw:(...a)=>prisma.$executeRaw(...a),
    $transaction:async cb=>{
      if(mode==='rollback')return prisma.$transaction(async tx=>{await cb(tx);throw Error('synthetic rollback')})
      const result=await prisma.$transaction(cb);throw Error('synthetic lost COMMIT response')
    }
  })
  const bytes=Buffer.alloc(24);Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes)
  bytes.write('IHDR',12);bytes.writeUInt32BE(64,16);bytes.writeUInt32BE(64,20)
  const active=async()=> (await pg.query('SELECT "publicId" FROM "otogUserAvatar" WHERE "userId"=1')).rows[0]?.publicId
  const pending=async()=> (await pg.query('SELECT "publicId" FROM "otogAvatarRetirement" ORDER BY "publicId"')).rows.map(r=>r.publicId)
  const due=()=>pg.query('UPDATE "otogAvatarRetirement" SET "dueAt"=now()-interval \'1 second\', "activationDeadline"=CASE WHEN "activationDeadline" IS NULL THEN NULL ELSE now()-interval \'1 second\' END')
  const collect=async()=>{await due();await newService().collectRetirements(20)}
  try {
    keys.forEach(k=>delete process.env[k])
    assert.deepEqual(await newService().get(1,'default'),{url:null})
    await newService().collectRetirements()
    await assert.rejects(()=>newService().upload(1,bytes),status(503))
    keys.forEach((k,i)=>process.env[k]=['synthetic-cloud','synthetic-key','synthetic-secret'][i])
    await newService().upload(1,bytes)
    const original=await active();assert(assets.has(original))
    await assert.rejects(()=>newService(wrap('rollback')).upload(1,bytes),status(503))
    assert.equal(await active(),original)
    assert.equal((await pending()).length,1)
    await collect();assert.deepEqual([...assets],[original])
    await assert.rejects(()=>newService(wrap('unknown')).upload(1,bytes),status(503))
    const replacement=await active();assert.notEqual(replacement,original);assert(assets.has(replacement))
    assert.deepEqual(await pending(),[original])
    failDestroy=true;await collect();assert(assets.has(original));assert(assets.has(replacement))
    assert.deepEqual(await pending(),[original])
    await collect();assert.deepEqual([...assets],[replacement])
    await assert.rejects(()=>newService(wrap('rollback')).remove(1))
    assert.equal(await active(),replacement);assert(assets.has(replacement))
    failUpload=true
    await assert.rejects(()=>newService().upload(1,bytes))
    assert.equal(await active(),replacement);await collect();assert.deepEqual([...assets],[replacement])
    let enter,release
    const started=new Promise(r=>enter=r), gate=new Promise(r=>release=r)
    const slow=newService(prisma,async(action,params)=>{if(action==='upload'){enter();await gate}return mock(action,params)})
    const upload=slow.upload(1,bytes)
    await started
    await newService().remove(1)
    release()
    await assert.rejects(()=>upload,status(409))
    assert.equal(await active(),undefined)
    assert.deepEqual(await newService().get(1,'default'),{url:null})
    await collect();assert.equal(assets.size,0)
    await newService().upload(1,bytes)
    const final=await active()
    await assert.rejects(()=>newService(wrap('unknown')).remove(1))
    assert.equal(await active(),undefined);assert(assets.has(final))
    await collect();assert.equal(assets.size,0);assert.deepEqual(await pending(),[])
    // Removal invalidates all older pending uploads even if the pointer
    // is empty at both snapshots (including upload/remove ABA).
    for (const interveningUpload of [false,true]) {
      let entered,release
      const started=new Promise(r=>entered=r), gate=new Promise(r=>release=r)
      const older=newService(prisma,async(action,params)=>{
        if(action==='upload'){entered();await gate}
        return mock(action,params)
      })
      const pendingUpload=older.upload(1,bytes)
      await started
      if(interveningUpload) await newService().upload(1,bytes)
      await newService().remove(1)
      release()
      await assert.rejects(()=>pendingUpload,status(409))
      assert.equal(await active(),undefined)
      await collect();assert.equal(assets.size,0);assert.deepEqual(await pending(),[])
    }
    // Force the grace period to expire after a remote upload completes but
    // before its response returns. Even a rolled-back retirement transaction
    // must not permit a later activation of the now-deleted remote image.
    let remoteEntered, remoteRelease
    const remoteStarted=new Promise(r=>remoteEntered=r), remoteGate=new Promise(r=>remoteRelease=r)
    const late=newService(prisma,async(action,params)=>{
      const result=await mock(action,params)
      if(action==='upload'){remoteEntered();await remoteGate}
      return result
    })
    const lateUpload=late.upload(1,bytes)
    await remoteStarted
    await due()
    await assert.rejects(()=>newService(wrap('rollback')).collectRetirements(1))
    assert.equal(assets.size,0);assert.equal((await pending()).length,1)
    remoteRelease()
    await assert.rejects(()=>lateUpload,status(409))
    assert.equal(await active(),undefined)
    await collect();assert.deepEqual(await pending(),[])
    assert(destroyed.includes(original)&&destroyed.includes(replacement)&&destroyed.includes(final))
    console.log('PASS: restricted API role avatar retirement, rollback, uncertain commit, remote failure/retry, concurrent removal and empty-pointer ABA')
  } finally {
    keys.forEach((k,i)=>{if(previous[i]===undefined)delete process.env[k];else process.env[k]=previous[i]})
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

async function classicRevisionIntegration(prisma, pg) {
  // Extend the isolated schema to match the real problem service, then apply
  // the production migration. No production database or storage is touched.
  await pg.query(`CREATE SEQUENCE problem_id_seq START 10000;
    ALTER SEQUENCE problem_id_seq OWNED BY problem.id;
    ALTER TABLE problem ALTER COLUMN id SET DEFAULT nextval('problem_id_seq'),
      ALTER COLUMN area SET DEFAULT 'otog',
      ADD COLUMN name varchar(255), ADD COLUMN sname varchar(255),
      ADD COLUMN score int, ADD COLUMN "timeLimit" int, ADD COLUMN "memoryLimit" int,
      ADD COLUMN "case" varchar(255), ADD COLUMN rating int, ADD COLUMN "recentShowTime" timestamptz,
      ADD COLUMN examples jsonb, ADD COLUMN "attachmentMetadata" jsonb;
    CREATE TABLE "otogProblemKeywordRules"("problemId" int PRIMARY KEY REFERENCES problem(id) ON DELETE CASCADE,
      "requiredKeywords" text[], "bannedKeywords" text[], "updatedAt" timestamptz DEFAULT now());
    CREATE TABLE "otogWorkerMemoryReservation"("workerId" int PRIMARY KEY,"submissionId" int UNIQUE,
      "reservedKiB" bigint,phase text DEFAULT 'compiling',"createdAt" timestamptz DEFAULT now(),"updatedAt" timestamptz DEFAULT now())`)
  await pg.query(fs.readFileSync(path.join(root,'packages/database/prisma/migrations/20261130030000_classic_file_generations/migration.sql'),'utf8'))
  const { ProblemService } = load('apps/api/src/modules/problem/problem.service.ts')
  const { collectClassicTestcases } = load('apps/api/src/utils/classic-revisions.ts')
  const { PDFDocument } = apiRequire('pdf-lib')
  const child = require('node:child_process')
  const promises = require('node:fs/promises')
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(),'goto-ts-classic-revisions-'))
  const previous = process.cwd()
  const previousValidator = process.env.OTOG_CLASSIC_VALIDATOR
  delete process.env.OTOG_CLASSIC_VALIDATOR
  try {
    // Match pnpm --filter @otog/api dev/start: package cwd, no override.
    process.chdir(path.join(root,'apps/api'))
    const { validateClassicContents } = load('apps/api/src/utils/classic-validation.ts')
    const smoke = path.join(temporary,'validator-smoke')
    fs.mkdirSync(smoke)
    fs.writeFileSync(path.join(smoke,'1.in'),'input')
    fs.writeFileSync(path.join(smoke,'1.sol'),'answer')
    await validateClassicContents(smoke,'1')
    await assert.rejects(()=>validateClassicContents(smoke,'2'),status(400))
    process.env.OTOG_CLASSIC_VALIDATOR = path.join(temporary,'nonexistent-validator.py')
    await assert.rejects(()=>validateClassicContents(smoke,'1'),status(503))
    delete process.env.OTOG_CLASSIC_VALIDATOR
    console.log('PASS: bundled classic validator resolves from API package cwd without override; unavailable validator returns 503')
    // The remainder of the real service fixture runs from unrelated cwd
    // with no override as well, proving resolution is module-relative.
    process.chdir(temporary)
    const service = new ProblemService(prisma)
    let sequence = 0
    const upload = (bytes,extension) => {
      const file = path.resolve('upload-'+(++sequence)+extension)
      fs.writeFileSync(file,bytes)
      return { path:file }
    }
    const pdf = async () => {
      const document = await PDFDocument.create();document.addPage()
      return upload(await document.save(),'.pdf')
    }
    const zip = (label,invalid=false,entries=null) => {
      const file = path.resolve('upload-'+(++sequence)+'.zip')
      child.execFileSync('python3',['-c',
        'import sys,zipfile,json; z=zipfile.ZipFile(sys.argv[1],"w"); entries=json.loads(sys.argv[4]); entries=entries if entries is not None else {"../escape" if sys.argv[3]=="1" else "1.in":sys.argv[2]+" input","1.sol":sys.argv[2]+" answer"}; [z.writestr(k,v) for k,v in entries.items()]; z.close()',
        file,label,invalid?'1':'0',JSON.stringify(entries)])
      return { path:file }
    }
    const form = (label, extra={}) => ({name:label,sname:label,score:100,timeLimit:1000,memoryLimit:64,case:'1',requiredKeywords:label,bannedKeywords:'',...extra})
    const active = async id => {
      const p=await prisma.problem.findUnique({where:{id},select:{name:true,score:true,timeLimit:true,memoryLimit:true,case:true,classicRevision:true,testcaseGeneration:true,statementGeneration:true}})
      const rules=await service.getKeywordRules(id)
      return {...p,rules}
    }
    const generationPath = (id,token) => path.join('source','.classic',String(id),token)
    const assertNoStage = () => {
      for (const dir of ['source','docs'])
        if (fs.existsSync(dir)) assert(!fs.readdirSync(dir).some(x=>x.startsWith('.upload-')))
      assert(!fs.readdirSync('.').some(x=>x.startsWith('upload-')))
    }
    const before = await prisma.problem.count()
    await assert.rejects(()=>service.create(form('bad'),{zip:[zip('bad',true)]}))
    assert.equal(await prisma.problem.count(),before)
    assertNoStage()
    await assert.rejects(()=>service.create(form('incomplete'),{zip:[zip('x',false,{'1.in':'input'})]}),status(400))
    assert.equal(await prisma.problem.count(),before)
    const draft=await service.create(form('draft',{case:''}),{})
    await assert.rejects(()=>service.changeProblemShowById(draft.id,true),status(400))
    await service.replaceByProblemId(draft.id,form('draft',{case:''}),{})
    const custom=await service.create(form('custom'),{zip:[zip('x',false,{'1.in':'input','check.cpp':'// checker'})]})
    await service.changeProblemShowById(custom.id,true)
    const created=await service.create(form('old'),{pdfTh:[await pdf()],pdfEn:[await pdf()],zip:[zip('old')]})
    const id=created.id
    const original=await active(id)
    assert.equal(original.name,'old');assert(original.testcaseGeneration&&original.statementGeneration)
    const oldPath=generationPath(id,original.testcaseGeneration)
    assert.equal(fs.readFileSync(path.join(oldPath,'1.in'),'utf8'),'old input')
    const oldStatement=await service.getProblemDocMetadata(id,'en')
    assert(fs.existsSync(oldStatement.filePath))
    const rejected=async files=>{await assert.rejects(()=>service.replaceByProblemId(id,form('bad'),files));assert.deepEqual(await active(id),original);assertNoStage()}
    await rejected({pdfTh:[upload(Buffer.from('not a PDF'),'.pdf')],zip:[zip('bad')]})
    await rejected({pdfTh:[await pdf()],zip:[zip('bad',true)]})
    await rejected({zip:[zip('x',false,{'1.sol':'answer'})]})
    await rejected({zip:[zip('x',false,{'1.in':'input'})]})
    await rejected({zip:[zip('x',false,{'1.in':'input','1.sol':'answer','subtask.json':'{broken'})]})
    await rejected({zip:[zip('x',false,{'1.in':'input','1.sol':'answer','subtask.json':JSON.stringify({version:1,data:{'subtask 1':{case:'1-999999999'}}})})]})
    await rejected({zip:[zip('x',false,{'1.in':'input','1.sol':'answer','subtask.json':JSON.stringify({version:1,data:{'subtask 1':{case:'1',require:1}}})})]})
    for (const setting of [{score:'100'},{score:true},{score:-1},{group:'false'},{option:'invalid'},{option:'max'},{require:99},{require:[true]}]) {
      await rejected({zip:[zip('x',false,{'1.in':'input','1.sol':'answer','subtask.json':JSON.stringify({version:1,data:{'subtask 1':{case:'1',...setting}}})})]})
    }
    await assert.rejects(()=>service.replaceByProblemId(id,form('bad',{case:'2'}),{}),status(400))
    assert.deepEqual(await active(id),original)
    assert.equal(fs.readFileSync(path.join(oldPath,'1.sol'),'utf8'),'old answer')
    // Force failure after the testcase installation, but before statement
    // publication. The DB transaction must preserve the previous revision.
    const rename=promises.rename
    promises.rename=async (from,to)=>{if(String(to).includes('/docs/.classic/'))throw Error('injected publication failure');return rename(from,to)}
    try { await rejected({pdfTh:[await pdf()],zip:[zip('bad')]}) }
    finally { promises.rename=rename }
    // Conflicting keyword rules reject after both files were installed.
    await assert.rejects(()=>service.replaceByProblemId(id,form('bad',{requiredKeywords:'same',bannedKeywords:'same'}),{zip:[zip('bad')]}))
    assert.deepEqual(await active(id),original)
    await collectClassicTestcases(prisma,id)
    assert.deepEqual(fs.readdirSync(path.dirname(oldPath)),[original.testcaseGeneration])
    // Model the durable reservation made by the real Python claim fixture.
    await pg.query('INSERT INTO "otogWorkerMemoryReservation"("workerId","submissionId","reservedKiB","problemId","testcaseGeneration") VALUES(1,123,1024,$1,$2)',[id,original.testcaseGeneration])
    await service.replaceByProblemId(id,form('new',{score:60,timeLimit:2000,memoryLimit:128}),{pdfTh:[await pdf()],zip:[zip('new')]})
    const revised=await active(id)
    assert.notEqual(revised.testcaseGeneration,original.testcaseGeneration)
    assert.equal(revised.score,60);assert.deepEqual(revised.rules.requiredKeywords,['new'])
    assert.equal(fs.readFileSync(path.join(oldPath,'1.sol'),'utf8'),'old answer')
    assert.equal(fs.readFileSync(path.join(generationPath(id,revised.testcaseGeneration),'1.sol'),'utf8'),'new answer')
    const newStatement=await service.getProblemDocMetadata(id,'en')
    assert.notEqual(newStatement.filePath,oldStatement.filePath)
    assert.deepEqual(fs.readFileSync(newStatement.filePath),fs.readFileSync(oldStatement.filePath))
    await collectClassicTestcases(prisma,id);assert(fs.existsSync(oldPath))
    await pg.query('DELETE FROM "otogWorkerMemoryReservation" WHERE "workerId"=1')
    await collectClassicTestcases(prisma,id);assert(!fs.existsSync(oldPath))
    const {compilationProblemIds}=load('apps/api/src/modules/grading/compilation-status.ts')
    assert(!fs.existsSync(path.join('source',String(id))))
    const generations=await prisma.problem.findMany({where:{testcaseGeneration:{not:null}},select:{id:true,testcaseGeneration:true}})
    const eligible=await compilationProblemIds('source',generations)
    assert(eligible.includes(id));assert(!eligible.includes(custom.id))
    // Simulate lost acknowledgement AFTER a real commit. The new file
    // pointer may be committed despite the error: never delete that data.
    const lost = new ProblemService({
      problem:prisma.problem,
      $transaction:async (...args)=>{await prisma.$transaction(...args);throw Error('synthetic lost commit response')},
    })
    await assert.rejects(()=>lost.replaceByProblemId(id,form('uncertain'),{zip:[zip('uncertain')]}))
    const committed=await active(id)
    assert.equal(committed.name,'uncertain')
    await collectClassicTestcases(prisma,id)
    assert.equal(fs.readFileSync(path.join(generationPath(id,committed.testcaseGeneration),'1.sol'),'utf8'),'uncertain answer')
    assertNoStage()
    console.log('PASS: actual classic problem service validation, failure rollback, atomic activation, pinned generations, dashboard eligibility, statement fallback and uncertain commit reconciliation')
  } finally {
    if (previousValidator === undefined) delete process.env.OTOG_CLASSIC_VALIDATOR
    else process.env.OTOG_CLASSIC_VALIDATOR = previousValidator
    process.chdir(previous)
    fs.rmSync(temporary,{recursive:true,force:true})
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
