"""Real claim transactions in a disposable database; no contestant programs run."""
from pathlib import Path
import concurrent.futures,importlib.util,json,os,statistics,sys,tempfile,threading,time
from unittest.mock import patch
sys.path.insert(0,'/usr/src/app/src')
sys.path.insert(0,str(Path(__file__).resolve().parents[2]/'grader'/'src'))
import psycopg2
from psycopg2.extras import execute_values
from postgresql.dbConfig import dbConfig

DB='otog_contest_priority_test_20261030'
if len(sys.argv) not in (2,4) or sys.argv[1]!=DB or dbConfig['dbname']!=DB:
 raise RuntimeError('Refusing a database other than the disposable priority fixture')
os.environ.update(OTOG_COMPILE_PIPELINE='0', OTOG_DEDICATED_COMPILER='0', OTOG_WORKER_ROLE='grader')
import compile_pipeline
import classic_generation
config={**dbConfig,'dbname':DB}
def connect():return psycopg2.connect(**config,application_name='otog-contest-priority-test',options='-c statement_timeout=10000 -c lock_timeout=5000')
def load(name,file):
 spec=importlib.util.spec_from_file_location(name,file);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
 module.memory_guard=type('MemoryFixture',(),{'allows':lambda self:True})()
 module.pool_kib=lambda snapshot:8*1024*1024
 module.read_snapshot_kib=lambda:(16*1024*1024,12*1024*1024)
 return module
new=load('contest_priority',sys.argv[2] if len(sys.argv)==4 else '/candidate-queue.py')
old=load('baseline_priority',sys.argv[3] if len(sys.argv)==4 else '/baseline-queue.py')
admin=connect();admin.autocommit=True
def sql(text,args=None):
 with admin.cursor() as cursor:
  cursor.execute(text,args)
  return cursor.fetchall() if cursor.description else None
sql('''CREATE TABLE contest(id int PRIMARY KEY,"timeStart" timestamptz,"timeEnd" timestamptz);
CREATE TABLE problem(id int PRIMARY KEY,"timeLimit" int,"memoryLimit" int,"case" text,score int,
 "classicRevision" varchar(32),"testcaseGeneration" varchar(32),"statementGeneration" varchar(32));
CREATE TABLE "otogProblemKeywordRules"("problemId" int PRIMARY KEY,"requiredKeywords" text[],"bannedKeywords" text[]);
CREATE TABLE submission(id int PRIMARY KEY,"userId" int,"problemId" int REFERENCES problem(id),status text,"contestId" int REFERENCES contest(id),language text DEFAULT 'cpp',"sourceCode" text DEFAULT '',"creationDate" timestamptz DEFAULT now(),"queuedAt" timestamptz DEFAULT now(),"updateDate" timestamptz DEFAULT now());
CREATE TABLE "cfRun"("submissionId" int PRIMARY KEY REFERENCES submission(id) ON DELETE CASCADE,plan jsonb NOT NULL);
CREATE TABLE "submissionResult"("submissionId" int PRIMARY KEY REFERENCES submission(id) ON DELETE CASCADE);
CREATE TABLE "otogWorkerState"("workerId" int PRIMARY KEY,enabled boolean);
CREATE TABLE "otogGradingSettings"(id int PRIMARY KEY,"maxWorkersPerUser" int,"memoryReservationsEnabled" boolean,"maxCompilerJobs" int DEFAULT 3);
CREATE TABLE "otogCompilerState"("workerId" int PRIMARY KEY,enabled boolean);
CREATE TABLE "otogCompiledArtifact"("submissionId" int PRIMARY KEY REFERENCES submission(id) ON DELETE CASCADE,state text);
CREATE TABLE "otogWorkerMemoryBudget"(id int PRIMARY KEY,"budgetKiB" bigint,"updatedAt" timestamptz DEFAULT now());
CREATE TABLE "otogWorkerMemoryReservation"("workerId" int PRIMARY KEY,"submissionId" int UNIQUE,"reservedKiB" bigint,phase text,"updatedAt" timestamptz DEFAULT now(),"problemId" int,"testcaseGeneration" varchar(32));
CREATE TABLE "otogWorkerJob"("workerId" int UNIQUE,"submissionId" int PRIMARY KEY REFERENCES submission(id));
CREATE TABLE "otogCompilationProfile"("submissionId" int PRIMARY KEY);
CREATE TABLE "otogWorkerAttempt"("submissionId" int PRIMARY KEY,attempts int);
CREATE TABLE "otogProblemGradingLimit"("problemId" int PRIMARY KEY,"maxWorkers" int);
CREATE INDEX queue_fifo ON submission("creationDate",id) WHERE status='waiting';
CREATE INDEX queue_user_fifo ON submission("userId","creationDate",id) WHERE status IN ('waiting','grading');
CREATE INDEX queue_status_problem_user ON submission(status,"problemId","userId");
INSERT INTO problem VALUES(9001,1000,64,'1',100),(9002,1000,64,'1',100),(9003,1000,1048576,'1',100);
INSERT INTO "otogWorkerState" SELECT i,true FROM generate_series(1,7) i;
INSERT INTO "otogGradingSettings" VALUES(1,7,false,3);
INSERT INTO "otogCompilerState" VALUES(7,true);
INSERT INTO "otogWorkerMemoryBudget" VALUES(1,8388608,now());''')
def reset(limit=7):
 sql('TRUNCATE submission,"otogWorkerJob","otogWorkerMemoryReservation","otogCompilationProfile","otogWorkerAttempt","otogProblemGradingLimit",contest CASCADE')
 sql('UPDATE "otogWorkerState" SET enabled=true')
 sql('UPDATE "otogGradingSettings" SET "maxWorkersPerUser"=%s,"memoryReservationsEnabled"=false',(limit,))
 sql('''INSERT INTO contest VALUES(1,now()-interval '1 hour',now()+interval '1 hour'),(2,now()-interval '2 days',now()-interval '1 day'),(3,now()+interval '1 day',now()+interval '2 days')''')
def add(sid,user,contest,minutes,problem=9001,creation_minutes=None):
 sql('''INSERT INTO submission(id,"userId","problemId",status,"contestId","queuedAt","creationDate") VALUES(%s,%s,%s,'waiting',%s,now()-(%s*interval '1 minute'),now()-(%s*interval '1 minute'))''',(sid,user,problem,contest,minutes,minutes if creation_minutes is None else creation_minutes))
def fixtures():
 add(1,10,None,30);add(2,10,2,29);add(3,11,3,28);add(4,10,1,10);add(5,11,1,10);add(6,12,None,29)
def claim(worker,module=new):
 conn=connect()
 try:return module.claim(conn,worker)
 finally:conn.close()
# Model seven logical worker slots even on a smaller CI runner. No sandbox
# or contestant process runs; the real SQL locks and reservations are tested.
os.cpu_count=lambda:16
checks=[]
reset();fixtures();order=[claim(worker).id for worker in range(1,7)]
assert order==[4,5,2,3,1,6],order
checks.append('live contests before other contest work before practice, including older practice from the same user')
reset();fixtures();add(7,13,1,0,creation_minutes=100000)
assert [claim(i).id for i in [1,2,3]]==[4,5,7]
checks.append('FIFO uses latest enqueue time with ID tie-breaker; rejudging an old submission does not jump its priority group')
reset();fixtures();sql('UPDATE contest SET "timeEnd"=now()-interval \'1 second\' WHERE id=1');assert claim(1).id==2
reset();fixtures();sql('UPDATE contest SET "timeStart"=now()-interval \'1 second\' WHERE id=3');assert claim(1).id==3
checks.append('contest start/end and schedule changes are reflected on the next claim')
reset(1);fixtures();assert [claim(i).id for i in [1,2,3]]==[4,5,6]
assert claim(4) is None
checks.append('per-user concurrency remains enforced; capped users do not block another user')
reset();fixtures();sql('INSERT INTO "otogProblemGradingLimit" VALUES(9001,1)');add(8,14,None,0,problem=9002)
assert claim(1).id==4;assert claim(2).id==8;assert claim(3) is None
checks.append('per-problem limits still apply and do not block eligible lower-priority work')
reset();sql('UPDATE "otogGradingSettings" SET "memoryReservationsEnabled"=true');add(1,10,1,30,problem=9003);add(2,10,None,20)
assert claim(1).id==2
checks.append('an ineligible large contest job does not block a smaller eligible job')
# One catalog problem, multiple frozen limits and one classic job. An
# oversized old CF revision must not block a later feasible one for this user.
def cf(sid, memory):
 sql('INSERT INTO "cfRun" VALUES(%s,%s::jsonb)', (sid,json.dumps({'config':{'timeLimit':777,'memoryLimit':memory}})))
reset();sql('UPDATE "otogGradingSettings" SET "memoryReservationsEnabled"=true')
add(1,10,1,30,problem=9003);cf(1,1048576)
add(2,10,1,20,problem=9003);cf(2,64)
add(3,10,1,10,problem=9003)
job=claim(1);assert job.id==2 and (job.timeLimit,job.memoryLimit)==(777,64)
assert sql('SELECT "reservedKiB" FROM "otogWorkerMemoryReservation" WHERE "workerId"=1')[0][0]>=1024*1024
assert claim(2) is None
# The current small catalog limit cannot admit a large frozen configuration.
reset();sql('UPDATE "otogGradingSettings" SET "memoryReservationsEnabled"=true')
add(1,10,1,30);cf(1,1048576)
add(2,10,1,20)
add(3,10,1,10);cf(3,128)
assert claim(1).id==2
job=claim(2);assert job.id==3 and job.memoryLimit==128
assert claim(3) is None
checks.append('CF admission and user FIFO use each immutable revision rather than the catalog limit')
# Exercise dedicated-compiler routing with real claim/plan code. The only
# filesystem substitute is the fixed list of plain classic problem IDs.
with patch.dict(os.environ, {'OTOG_COMPILE_PIPELINE':'1','OTOG_DEDICATED_COMPILER':'1','OTOG_WORKER_ROLE':'grader'}), patch.object(compile_pipeline,'queue_problem_ids',return_value=[9001,9002,9003]):
 reset();sql('UPDATE "otogGradingSettings" SET "memoryReservationsEnabled"=true')
 add(1,10,1,30,problem=9003);cf(1,1048576)
 add(2,10,1,20,problem=9003);cf(2,64)
 add(3,10,1,10,problem=9001)
 sql('INSERT INTO "otogCompiledArtifact" VALUES(3,\'bypass\')')
 with patch.dict(os.environ, {'OTOG_WORKER_ROLE':'compiler'}):
  assert claim(7) is None,'Compiler must not claim CF or bypass work'
 job=claim(1);assert job.id==2 and job.memoryLimit==64 and job.pipelineStage=='legacy'
 assert sql('SELECT "reservedKiB" FROM "otogWorkerMemoryReservation" WHERE "workerId"=1')[0][0]>=1024*1024
 job=claim(2);assert job.id==3 and job.pipelineStage=='legacy'
 assert claim(3) is None
 reset();sql('UPDATE "otogGradingSettings" SET "memoryReservationsEnabled"=true')
 add(1,10,1,30);cf(1,1048576)
 add(2,10,1,20);cf(2,128)
 job=claim(1);assert job.id==2 and job.memoryLimit==128
 assert claim(2) is None
checks.append('split compiler routing, immutable limits, mixed CF/classic FIFO and full reservation')
reset();fixtures();sql('UPDATE "otogWorkerState" SET enabled=false WHERE "workerId"=1');assert claim(1) is None
hold=connect()
try:
 with hold.cursor() as cursor:cursor.execute('SELECT id FROM submission WHERE id=4 FOR UPDATE')
 assert claim(2).id==5
finally:hold.rollback();hold.close()
checks.append('paused workers stay paused and row locking allows other eligible users to progress')
reset(2)
for sid in range(1,31):add(sid,1,None if sid<=10 else 1,100-sid)
barrier=threading.Barrier(7)
def parallel(worker):barrier.wait();job=claim(worker);return job.id if job else None
with concurrent.futures.ThreadPoolExecutor(max_workers=7) as pool:results=list(pool.map(parallel,range(1,8)))
claimed=sorted(x for x in results if x is not None);assert claimed==[11,12],claimed
assert sql('SELECT count(*) FROM "otogWorkerMemoryReservation"')[0][0]==2
assert sql('SELECT sum(attempts) FROM "otogWorkerAttempt"')[0][0]==2
checks.append('seven concurrent claimers create exactly two distinct contest leases under a per-user cap of two')
# Hold a real claimed attempt between input and answer access, switch the
# active pointer and rules, and verify both old and new attempts use the
# correct immutable generation. No sandbox or contestant program is run.
reset()
with tempfile.TemporaryDirectory() as temporary:
 root=Path(temporary)/'shared'
 old_token='a'*32;new_token='b'*32
 for token,label in ((old_token,'old'),(new_token,'new')):
  folder=root/'.classic'/'9001'/token
  folder.mkdir(parents=True)
  for name in ('1.in','1.sol','check.cpp','subtask.json'):
   (folder/name).write_text(label+' '+name)
 sql('UPDATE problem SET "testcaseGeneration"=%s WHERE id=9001',(old_token,))
 sql('INSERT INTO "otogProblemKeywordRules" VALUES(9001,ARRAY[\'old\'],ARRAY[]::text[])')
 add(1,10,1,30);add(2,11,1,20)
 with patch.object(classic_generation,'ROOT',root):
  job=claim(1);assert job.id==1 and job.testcaseGeneration==old_token
  assert job.requiredKeywords==['old']
  private=Path(classic_generation.prepare_problem(9001,job.testcaseGeneration,private_root=Path(temporary)/'private1'))
  assert (private/'1.in').read_text()=='old 1.in'
  assert (private/'1.in').is_symlink() and not (private/'check.cpp').is_symlink()
  sql('''UPDATE problem SET "testcaseGeneration"=%s,"timeLimit"=2000,"memoryLimit"=128 WHERE id=9001;
      UPDATE "otogProblemKeywordRules" SET "requiredKeywords"=ARRAY['new'] WHERE "problemId"=9001''',(new_token,))
  assert (private/'1.sol').read_text()=='old 1.sol'
  assert (private/'check.cpp').read_text()=='old check.cpp'
  assert (private/'subtask.json').read_text()=='old subtask.json'
  job2=claim(2);assert job2.id==2 and job2.testcaseGeneration==new_token
  assert (job2.timeLimit,job2.memoryLimit,job2.requiredKeywords)==(2000,128,['new'])
  second=Path(classic_generation.prepare_problem(9001,job2.testcaseGeneration,private_root=Path(temporary)/'private2'))
  assert (second/'1.in').read_text()=='new 1.in' and (second/'1.sol').read_text()=='new 1.sol'
  assert sql('SELECT "testcaseGeneration" FROM "otogWorkerMemoryReservation" ORDER BY "workerId"')==[(old_token,),(new_token,)]
  recovery=connect()
  try:
   new.lock_worker(recovery,1)
   assert new.recover_owned(recovery,1)==[1]
   # Recovery alone must not release the generation: old sandbox cleanup
   # precedes release_memory in the actual worker startup path.
   assert sql('SELECT "testcaseGeneration" FROM "otogWorkerMemoryReservation" WHERE "workerId"=1')==[(old_token,)]
   new.release_memory(recovery,1)
   assert sql('SELECT "testcaseGeneration" FROM "otogWorkerMemoryReservation" WHERE "workerId"=1')==[]
  finally:recovery.close()
sql('UPDATE problem SET "testcaseGeneration"=NULL,"timeLimit"=1000,"memoryLimit"=64 WHERE id=9001')
sql('DELETE FROM "otogProblemKeywordRules"')
checks.append('classic claim freezes generation, settings and rules; recovery retains generation until cleanup')
# Persist releases the job lease before sandbox cleanup releases its memory
# reservation. Model the terminal result and immediate requeue while the
# original reservation is still held, including a CF system/retry plan.
for cf_job in (False,True):
 reset()
 add(1,10,1,30)
 if cf_job:cf(1,64)
 assert claim(1).id==1
 sql('DELETE FROM "otogWorkerJob" WHERE "submissionId"=1')
 sql("UPDATE submission SET status='accept' WHERE id=1")
 sql('INSERT INTO "submissionResult" VALUES(1)')
 sql('DELETE FROM "submissionResult" WHERE "submissionId"=1')
 sql("UPDATE submission SET status='waiting' WHERE id=1")
 # Earlier reserved work must not block another eligible job from this user.
 add(2,10,1,20)
 assert claim(2).id==2
 assert claim(3) is None
 conn=connect()
 try:new.release_memory(conn,1)
 finally:conn.close()
 assert claim(3).id==1
 assert sql('SELECT "workerId","submissionId" FROM "otogWorkerMemoryReservation" ORDER BY "workerId"')==[(2,2),(3,1)]
checks.append('classic and CF requeue wait for prior memory cleanup without blocking unrelated or same-user eligible work')
bench=[]
for size in [100,1000,5000]:
 row={'queued':size}
 for label,module in [('before',old),('after',new)]:
  reset()
  with admin.cursor() as cursor:execute_values(cursor,'''INSERT INTO submission(id,"userId","problemId",status,"contestId","queuedAt","creationDate") VALUES %s''',[(i,i%100+1,9001,'waiting',None if i%3==0 else 1 if i%3==1 else 2,'2026-01-01','2026-01-01') for i in range(1,size+1)])
  # Both revisions see identical feasible classic/CF mixes for this comparison.
  sql('''INSERT INTO "cfRun" SELECT id, '{"config":{"timeLimit":777,"memoryLimit":64}}'::jsonb FROM submission WHERE id%4=0''')
  sql('ANALYZE submission');sql('ANALYZE "cfRun"');times=[]
  for worker in range(1,8):
   start=time.perf_counter();assert claim(worker,module) is not None;times.append((time.perf_counter()-start)*1000)
  row[label+'MedianClaimMs']=round(statistics.median(times),3);row[label+'MaxClaimMs']=round(max(times),3)
 bench.append(row)
admin.close()
print(json.dumps({'passed':True,'checks':checks,'claimBenchmarks':bench,'database':DB,'productionWrites':0,'contestProgramsExecuted':0}),flush=True)
