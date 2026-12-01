// Real Nest HTTP, migrated Prisma schema, CF coordinator and Python queue.
// Loopback-only synthetic identity middleware; no host sandbox is started.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path')
const {createRequire}=require('node:module'),{spawnSync,spawn}=require('node:child_process'),{createHash}=require('node:crypto')
const root=path.resolve(__dirname,'../..'),req=createRequire(root+'/apps/api/package.json')
assert.equal(process.env.DATABASE_URL,'postgresql://test:test@127.0.0.1:5432/otog_test_requeue_boundary')
const {PrismaClient}=req('@otog/database'),db=new PrismaClient(),ts=req('typescript')
const modules=new Map()
function load(file){
  file=path.resolve(root,file)
  if(modules.has(file))return modules.get(file).exports
  const mod={exports:{}};modules.set(file,mod)
  const local=createRequire(file)
  const code=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{
    module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2021,experimentalDecorators:true,esModuleInterop:true
  }}).outputText
  function resolve(name){
    if(name==='src/env'||/(?:^|\/)env$/.test(name))return {environment:{DATABASE_URL:process.env.DATABASE_URL}}
    if(name==='src/core/database/prisma.service')return {PrismaService:class{}}
    if(name==='@otog/contract')return load('packages/contract/src/index.ts')
    const base=name.startsWith('src/')?path.join(root,'apps/api',name):name.startsWith('.')?path.resolve(path.dirname(file),name):null
    if(base){const src=[base+'.ts',base+'.tsx',path.join(base,'index.ts')].find(fs.existsSync);if(src)return load(src)}
    return local(name)
  }
  new Function('require','module','exports','__dirname',code)(resolve,mod,mod.exports,path.dirname(file))
  return mod.exports
}
const queueEnv={...process.env,POSTGRES_HOST:'127.0.0.1',POSTGRES_PORT:'5432',POSTGRES_USER:'test',POSTGRES_PASSWD:'test',POSTGRES_DATABASE:'otog_test_requeue_boundary'}
function queue(action,id,...args){
  const p=spawnSync('python3',[path.join(__dirname,'claim-requeue-fixture.py'),action,String(id),...args.map(String)],{
    encoding:'utf8',timeout:30000,env:queueEnv
  })
  assert.equal(p.status,0,p.stderr||String(p.error))
  return JSON.parse(p.stdout.trim().split('\n').at(-1))
}
async function main(){
  assert.equal(await db.user.count(),0)
  // Recovery metadata was historically provisioned outside Prisma (see
  // GRADER-RECOVERY-HARDENING-20261017.md). Reproduce that prerequisite
  // in this disposable fixture, rather than masking missing-table errors.
  await db.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "otogWorkerAttempt" ("submissionId" integer PRIMARY KEY REFERENCES submission(id) ON DELETE CASCADE, attempts integer NOT NULL CHECK (attempts > 0))')
  const {SubmissionService}=load('apps/api/src/modules/submission/submission.service.ts')
  const {ContestService}=load('apps/api/src/modules/contest/contest.service.ts')
  const {CodeforcesService}=load('apps/api/src/modules/codeforces/codeforces.service.ts')
  const {SubmissionController}=load('apps/api/src/modules/submission/submission.controller.ts')
  const {RolesGuard}=load('apps/api/src/core/guards/roles.guard.ts')
  const {NestFactory,Reflector}=req('@nestjs/core'),{Module}=req('@nestjs/common')
  Reflect.defineMetadata('design:paramtypes',[Reflector],RolesGuard)
  Reflect.defineMetadata('design:paramtypes',[SubmissionService,ContestService],SubmissionController)
  const svc=new SubmissionService(db),cf=new CodeforcesService(db)
  class Fixture{}
  Module({controllers:[SubmissionController],providers:[{provide:SubmissionService,useValue:svc},{provide:ContestService,useValue:new ContestService(db)},RolesGuard]})(Fixture)
  const app=await NestFactory.create(Fixture,{logger:['error','warn'],abortOnError:false})
  app.use((request,response,next)=>{request.user={id:1,role:'admin'};next()})
  try{
    await app.listen(0,'127.0.0.1')
    const base='http://127.0.0.1:'+app.getHttpServer().address().port
    const password='fixture-requeue-password'
    for(const id of [1,2,3])await db.user.create({data:{id,username:'fixture'+id,showName:'Fixture '+id,role:id===1?'admin':'user',password:createHash('sha256').update(password).digest('hex')}})
    for(const id of [1,2])await db.problem.create({data:{id,area:id===1?'otog':'codeforces',name:'Fixture '+id,show:true,score:100,case:'1',timeLimit:1000,memoryLimit:64}})
    const contest=await db.contest.create({data:{name:'CF fixture',mode:'unrated',gradingMode:'classic',scoreboardPolicy:'AFTER_CONTEST',timeStart:new Date(Date.now()-7200000),timeEnd:new Date(Date.now()-3600000)}})
    await db.cfContest.create({data:{contestId:contest.id,phase:'final',settings:{}}})
    const config={taskType:'batch',fullTests:[1],pretests:[1],timeLimit:1000,memoryLimit:64}
    const cfProblem=await db.cfProblem.create({data:{contestId:contest.id,problemId:2,letter:'A',points:100,bundle:'a'.repeat(32),config,validation:'valid'}})
    await db.$executeRawUnsafe('UPDATE "otogWorkerState" SET enabled=true')
    await db.$executeRawUnsafe('UPDATE "otogGradingSettings" SET "maxWorkersPerUser"=7,"memoryReservationsEnabled"=true')
    await db.$executeRawUnsafe('INSERT INTO "otogWorkerMemoryBudget"(id,"budgetKiB") VALUES(1,8388608) ON CONFLICT(id) DO UPDATE SET "budgetKiB"=excluded."budgetKiB"')
    const patch=async(route,body)=>{const response=await fetch(base+route,{method:'PATCH',headers:body?{'content-type':'application/json'}:{},body:body?JSON.stringify(body):undefined});assert.equal(response.status,200,await response.text())}
    for(const kind of ['single','bulk','cf-system']){
      await db.gradingWorkerMemoryReservation.deleteMany()
      await db.gradingWorkerJob.deleteMany()
      await db.submission.deleteMany()
      const prior=await db.submission.create({data:{userId:2,problemId:kind==='cf-system'?2:1,contestId:kind==='cf-system'?contest.id:null,language:'cpp',sourceCode:'int main(){}',status:'accept',submissionResult:{create:{result:'P',score:100,timeUsed:1,memUsed:1}}}})
      if(kind==='cf-system'){
        await db.cfRun.create({data:{submissionId:prior.id,cfProblemId:cfProblem.id,kind:'contest',phase:'pretest',verified:true,plan:{bundle:'a'.repeat(32),config},preOutcome:{verdict:'accepted'},requestId:'fixture-system'}})
        await db.cfContest.update({where:{contestId:contest.id},data:{phase:'system_pending'}})
      }
      // The already-tested persist path retains precisely this reservation
      // after committing the result and deleting its lease.
      await db.gradingWorkerMemoryReservation.create({data:{workerId:1,submissionId:prior.id,problemId:prior.problemId,reservedKiB:1048576n}})
      const waiting=[]
      for(const userId of [2,3])waiting.push(await db.submission.create({data:{userId,problemId:1,language:'cpp',status:'waiting',sourceCode:'int main(){}'}}))
      if(kind==='single')await patch('/submission/'+prior.id+'/rejudge')
      if(kind==='bulk')await patch('/submission/problem/all/rejudge',{password})
      if(kind==='cf-system')await cf.coordinate()
      assert.equal((await db.submission.findUnique({where:{id:prior.id}})).status,'waiting')
      assert.equal(await db.submissionResult.count({where:{submissionId:prior.id}}),0)
      if(kind==='cf-system')assert.equal((await db.cfRun.findUnique({where:{submissionId:prior.id}})).phase,'system')
      assert.equal((await db.gradingWorkerMemoryReservation.findUnique({where:{workerId:1}})).submissionId,prior.id)
      const first=queue('claim',2),second=queue('claim',3)
      assert.deepEqual([first,second].sort((a,b)=>a-b),waiting.map(x=>x.id).sort((a,b)=>a-b))
      assert.equal(queue('claim',4),null)
      assert.equal((await db.gradingWorkerMemoryReservation.findUnique({where:{workerId:1}})).submissionId,prior.id)
      queue('release',1)
      assert.equal(queue('claim',4),prior.id)
      assert.equal(queue('claim',5),null)
      assert.equal(await db.gradingWorkerJob.count({where:{submissionId:prior.id}}),1)
      console.log('PASS actual '+kind+' requeue, retained cleanup reservation, competing claim, same-user progress and exactly one later claim')
    }
    // Real migrated constraints, two contestants, multiple actual worker
    // commits, an old rejudged history and a second pending submission.
    await db.gradingWorkerMemoryReservation.deleteMany()
    await db.gradingWorkerJob.deleteMany()
    await db.submission.deleteMany()
    const classical=await db.contest.create({data:{name:'Mode freeze fixture',mode:'unrated',gradingMode:'bestSubmission',scoreboardPolicy:'AFTER_CONTEST',timeStart:new Date(Date.now()-3600000),timeEnd:new Date(Date.now()+3600000)}})
    const contestService=new ContestService(db)
    const make=async userId=>db.submission.create({data:{userId,problemId:1,contestId:classical.id,language:'cpp',status:'waiting',sourceCode:'int main(){}'}})
    const first=await make(2),second=await make(2),third=await make(3)
    assert.equal(queue('persist',1,first.id,80),first.id)
    assert.equal(queue('persist',1,second.id,40),second.id)
    assert.equal(queue('persist',1,third.id,70),third.id)
    await patch('/submission/'+first.id+'/rejudge')
    const pending=await make(3)
    // Capture committed history before starting the actual worker rejudge.
    const aggregate=()=>db.contestScore.findMany({where:{contestId:classical.id},orderBy:{userId:'asc'},include:{contestScoreHistory:{orderBy:{submissionId:'asc'}}}})
    const before=await aggregate()
    assert.deepEqual(before.map(x=>x.score),[80,70])
    const child=spawn('python3',[path.join(__dirname,'claim-requeue-fixture.py'),'persist-hold','1',String(first.id),'20'],{env:queueEnv,stdio:['pipe','pipe','pipe']})
    let stderr='', output=''
    child.stderr.on('data',chunk=>stderr+=chunk)
    const exited=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve)})
    const {createInterface}=require('node:readline')
    const lines=createInterface({input:child.stdout})
    const ready=new Promise(resolve=>lines.on('line',line=>{output+=line+'\n';try{const value=JSON.parse(line);if(value.gate==='before-commit')resolve(value)}catch{}}))
    let timer
    try{
      const barrier=await Promise.race([ready,exited.then(code=>{throw Error('Worker ended before persistence gate: '+code+' '+stderr)}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Worker persistence gate timed out')),10000)})])
      clearTimeout(timer)
      assert(Number.isInteger(barrier.pid))
      assert.deepEqual(await aggregate(),before,'Uncommitted score leaked')
      // The real worker is blocked in the scoring transaction. The real
      // administrative service must reject a mode edit based on admitted rows.
      // Existing score rows avoid the first-insert FK lock in this case.
      await assert.rejects(()=>contestService.patchContest(classical.id,{gradingMode:'classic'}),e=>e.getStatus?.()===409)
      assert.deepEqual(await aggregate(),before)
      assert.equal((await db.contest.findUnique({where:{id:classical.id}})).gradingMode,'bestSubmission')
      child.stdin.end('commit\n')
      assert.equal(await exited,0,stderr+' '+output)
    }finally{
      clearTimeout(timer)
      if(child.exitCode===null){child.stdin.destroy();child.kill();await exited.catch(()=>{})}
      lines.close()
    }
    const after=await aggregate()
    assert.deepEqual(after.map(x=>x.score),[40,70])
    assert.deepEqual(after[0].contestScoreHistory.map(x=>[x.submissionId,x.score]),[[first.id,20],[second.id,40]])
    assert.deepEqual(after[1],before[1])
    assert.equal((await db.submission.findUnique({where:{id:pending.id}})).status,'waiting')
    assert.equal((await db.contest.findUnique({where:{id:classical.id}})).gradingMode,'bestSubmission')
    console.log('PASS real concurrent worker result persistence and administrative mode rejection; correct rejudge aggregate and multiple-user history')
  }finally{await app.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>db.$disconnect())
