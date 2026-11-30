"""Disposable PostgreSQL regression for atomic classic contest rejudge persistence.

Use the actual queue claim, result/score persistence and reservation release.
Only host capacity inputs are synthetic; no contestant code is executed.
"""
import json
import tempfile
import os
import sys
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'grader' / 'src'))
import psycopg2
from postgresql.dbConfig import dbConfig
from postgresql import dbQuery as database
from DTO.submission import SubmissionDTO
from DTO.result import ResultDTO, GroupResult
from DTO.verdictTestcase import VerdictTestcase
from constants.Enums import SubmissionStatus, VerdictStatus
import worker_queue as queue
import classic_generation

DB = 'otog_worker_test_rejudge_20261130'
if len(sys.argv) != 2 or sys.argv[1] != DB or dbConfig['dbname'] != DB:
    raise RuntimeError('Refusing a database other than the disposable rejudge fixture')
os.environ.update(OTOG_COMPILE_PIPELINE='0', OTOG_DEDICATED_COMPILER='0', OTOG_WORKER_ROLE='grader')

# Match the tables and types used by current claim/persist SQL, including
# fractional scores, queue timestamps, CF lookup, and memory reservations.
SCHEMA = '''
CREATE TABLE contest(id int PRIMARY KEY,"gradingMode" text,"timeStart" timestamptz,"timeEnd" timestamptz);
CREATE TABLE problem(id int PRIMARY KEY,"timeLimit" int,"memoryLimit" int,"case" text,score int,
 "classicRevision" varchar(32),"testcaseGeneration" varchar(32),"statementGeneration" varchar(32));
CREATE TABLE "otogProblemKeywordRules"("problemId" int PRIMARY KEY,"requiredKeywords" text[],"bannedKeywords" text[]);
CREATE TABLE submission(id int PRIMARY KEY,"userId" int,"problemId" int REFERENCES problem(id),
 "contestId" int REFERENCES contest(id),status text,"sourceCode" text,language text,
 "creationDate" timestamptz,"queuedAt" timestamptz,"updateDate" timestamptz DEFAULT now());
CREATE TABLE "submissionResult"(id serial PRIMARY KEY,"submissionId" int UNIQUE REFERENCES submission(id) ON DELETE CASCADE,
 result varchar(255),score double precision,"timeUsed" int,"memUsed" int,errmsg text);
CREATE TABLE "subtaskResult"(id serial PRIMARY KEY,"submissionResultId" int REFERENCES "submissionResult"(id) ON DELETE CASCADE,
 "subtaskIndex" int,score double precision,"fullScore" double precision);
CREATE TABLE verdict(id serial PRIMARY KEY,"subtaskId" int REFERENCES "subtaskResult"(id) ON DELETE CASCADE,
 "testcaseIndex" int,status text,percent double precision,"timeUsed" int,"memUsed" int);
CREATE TABLE "contestScore"(id serial PRIMARY KEY,"contestId" int,"userId" int,"problemId" int,
 score double precision,"latestSubmission" timestamptz,UNIQUE("contestId","userId","problemId"));
CREATE TABLE "contestScoreHistory"(id serial PRIMARY KEY,"contestScoreId" int REFERENCES "contestScore"(id) ON DELETE CASCADE,
 "submissionId" int UNIQUE REFERENCES submission(id) ON DELETE CASCADE,score double precision);
CREATE TABLE "cfProblem"(id int PRIMARY KEY,"contestId" int,bundle text);
CREATE TABLE "cfRun"("submissionId" int PRIMARY KEY REFERENCES submission(id) ON DELETE CASCADE,
 "cfProblemId" int REFERENCES "cfProblem"(id),kind text,phase text,plan jsonb);
CREATE TABLE "otogWorkerState"("workerId" int PRIMARY KEY,enabled boolean);
CREATE TABLE "otogGradingSettings"(id int PRIMARY KEY,"maxWorkersPerUser" int,"memoryReservationsEnabled" boolean);
CREATE TABLE "otogWorkerMemoryBudget"(id int PRIMARY KEY,"budgetKiB" bigint,"updatedAt" timestamptz DEFAULT now());
CREATE TABLE "otogWorkerMemoryReservation"("workerId" int PRIMARY KEY,"submissionId" int UNIQUE,"reservedKiB" bigint,phase text,"updatedAt" timestamptz DEFAULT now(),"problemId" int,"testcaseGeneration" varchar(32));
CREATE TABLE "otogWorkerJob"("workerId" int UNIQUE,"submissionId" int PRIMARY KEY REFERENCES submission(id));
CREATE TABLE "otogCompilationProfile"("submissionId" int PRIMARY KEY);
CREATE TABLE "otogWorkerAttempt"("submissionId" int PRIMARY KEY,attempts int);
CREATE TABLE "otogProblemGradingLimit"("problemId" int PRIMARY KEY,"maxWorkers" int);
INSERT INTO problem VALUES(1,1000,64,'1',100);
INSERT INTO contest VALUES(1,'bestSubmission',now()-interval '1 hour',now()+interval '1 hour');
INSERT INTO "otogWorkerState" VALUES(1,true),(2,true),(3,true);
INSERT INTO "otogGradingSettings" VALUES(1,3,true);
INSERT INTO "otogWorkerMemoryBudget" VALUES(1,8388608,now());
'''

def connect():
    return psycopg2.connect(**dbConfig, application_name='otog-rejudge-regression',
                            options='-c statement_timeout=10000 -c lock_timeout=5000')

def sql(conn, statement, args=None):
    with conn.cursor() as cur:
        cur.execute(statement, args)
        result = cur.fetchall() if cur.description else None
    conn.commit()
    return result

def aggregate(conn):
    return (sql(conn, 'SELECT score,"latestSubmission" FROM "contestScore"'),
            sql(conn, 'SELECT "submissionId",score FROM "contestScoreHistory" ORDER BY "submissionId"'))

def state(conn):
    # Includes durable result, history, attempt, and lease records observed
    # by a separate connection before and after an injected failed commit.
    return (aggregate(conn),
            sql(conn, 'SELECT id,status FROM submission ORDER BY id'),
            sql(conn, 'SELECT "submissionId",score FROM "submissionResult" ORDER BY "submissionId"'),
            sql(conn, 'SELECT * FROM "subtaskResult" ORDER BY id'),
            sql(conn, 'SELECT * FROM verdict ORDER BY id'),
            sql(conn, 'SELECT * FROM "otogWorkerJob" ORDER BY "submissionId"'),
            sql(conn, 'SELECT * FROM "otogWorkerAttempt" ORDER BY "submissionId"'),
            sql(conn, 'SELECT * FROM "otogWorkerMemoryReservation" ORDER BY "submissionId"'))

def make_result(job, points, terminal):
    if terminal:
        return ResultDTO(job.id, 'Compile Error', 0, 0, 0, None, SubmissionStatus.compileError, [])
    verdict = VerdictTestcase(VerdictStatus.reject if points == 0 else VerdictStatus.partial,
                              points / 100, 1, 1024)
    return ResultDTO(job.id, '-' if points == 0 else 'X', points, 1, 1024, None,
                     SubmissionStatus.reject, [GroupResult(points, 100, [verdict])])

def complete(conn, worker, job, points, terminal=False):
    submission = SubmissionDTO(job.id, job.userId, job.problemId, '', job.contestId,
                               job.sourceCode, job.language, job.maxScore,
                               job.timeLimit, job.memoryLimit, job.case, 'classic')
    database.db.conn = conn
    queue.persist(conn, database, submission, make_result(job, points, terminal), worker)

def finish(conn, observer, worker, job, points, terminal=False):
    complete(conn, worker, job, points, terminal)
    assert sql(observer, 'SELECT 1 FROM "otogWorkerJob" WHERE "submissionId"=%s',(job.id,)) == []
    assert sql(observer, 'SELECT 1 FROM "otogWorkerAttempt" WHERE "submissionId"=%s',(job.id,)) == []
    assert sql(observer, 'SELECT score FROM "submissionResult" WHERE "submissionId"=%s',(job.id,)) == [(points,)]
    # Persistence does not release RAM before sandbox cleanup. No sandbox is
    # created here, so explicitly follow the real release protocol afterwards.
    assert sql(observer, 'SELECT 1 FROM "otogWorkerMemoryReservation" WHERE "submissionId"=%s',(job.id,)) == [(1,)]
    queue.release_memory(conn, worker)

def reset(conn, mode, count):
    sql(conn, '''TRUNCATE submission,"contestScore","contestScoreHistory","otogWorkerJob",
        "otogWorkerAttempt","otogWorkerMemoryReservation","otogCompilationProfile" RESTART IDENTITY CASCADE''')
    sql(conn, 'UPDATE contest SET "gradingMode"=%s',(mode,))
    sql(conn, '''INSERT INTO submission(id,"userId","problemId","contestId",status,"sourceCode",language,"creationDate","queuedAt")
        SELECT i,1,1,1,'waiting','','cpp',timestamp with time zone '2026-01-01 00:00:00+00' + i*interval '1 minute',
          timestamp with time zone '2026-01-01 00:00:00+00' + i*interval '1 minute'
        FROM generate_series(1,%s) AS i''',(count,))

def claim_expected(conn, worker, sid):
    job = queue.claim(conn, worker)
    assert job is not None and job.id == sid, (worker,sid,job)
    return job

def scenario(conn, observer, mode, survivor, terminal_flags, inject):
    count = 3 if survivor else 2
    ids = (count-1,count)
    reset(conn,mode,count)
    for sid in range(1,count+1):
        points = 30.5 if survivor and sid==1 else 80 if sid==ids[0] else 40
        finish(conn,observer,1,claim_expected(conn,1,sid),points)
    assert aggregate(observer)[0][0][0] == (40 if mode=='classic' else 80)
    # Same reset semantics as the API: old history retained, result deleted,
    # status waiting, queue timestamps refreshed in one transaction.
    sql(conn, '''DELETE FROM "submissionResult" WHERE "submissionId"=ANY(%s);
        UPDATE submission SET status='waiting',"queuedAt"=now() WHERE id=ANY(%s)''',
        (list(ids),list(ids)))
    earlier=claim_expected(conn,1,ids[0])
    later=claim_expected(conn,2,ids[1])
    if inject:
        before=state(observer)
        original=database.updateContestScore
        def fail_after_score(*args):
            original(*args)
            assert state(observer)==before, 'uncommitted scoring changes escaped transaction'
            raise RuntimeError('injected failure after score recomputation')
        with patch.object(database,'updateContestScore',side_effect=fail_after_score):
            try:
                complete(conn,2,later,0,terminal_flags[1])
            except RuntimeError as error:
                assert str(error)=='injected failure after score recomputation',error
            else:
                raise AssertionError('injected persistence failure did not propagate')
        assert state(observer)==before, 'result, score, history or lease failed to roll back'
    # Finish the newer submission first. The older pending rejudge must not
    # contribute its previous score.
    finish(conn,observer,2,later,0,terminal_flags[1])
    interim=aggregate(observer)
    expected_interim = 30.5 if survivor and (mode!='classic' or terminal_flags[1]) else 0
    assert interim[0][0][0]==expected_interim,(mode,survivor,terminal_flags,interim)
    finish(conn,observer,1,earlier,0,terminal_flags[0])
    rejudged=aggregate(observer)
    # Compare both history and timestamp/penalty against a clean grading run
    # with identical submission timestamps and final verdicts.
    reset(conn,mode,count)
    for sid in range(1,count+1):
        if survivor and sid==1:
            finish(conn,observer,1,claim_expected(conn,1,sid),30.5)
        else:
            finish(conn,observer,1,claim_expected(conn,1,sid),0,terminal_flags[ids.index(sid)])
    clean=aggregate(observer)
    # A clean all-compile-error history has no aggregate row. A rejudge may
    # retain a zero aggregate row; its effective score/penalty must be equal.
    if not clean[0]:
        assert rejudged==([(0.0,None)],[]),rejudged
    else:
        assert rejudged==clean,(mode,survivor,terminal_flags,rejudged,clean)
    return {'mode':mode,'survivor':survivor,'terminal':terminal_flags,'rollbackInjected':inject}

checks=[]
with connect() as writer, connect() as observer:
    sql(writer,SCHEMA)
    migration = Path(__file__).resolve().parents[2] / 'packages/database/prisma/migrations/20261130020000_subtask_scoring_revision/migration.sql'
    sql(writer,migration.read_text())
    # Seed the old column before applying the production migration, then
    # confirm both the existing data and actual PostgreSQL type survive.
    sql(writer,"INSERT INTO submission(id,status) VALUES(999,'accept')")
    sql(writer,'INSERT INTO "submissionResult"("submissionId",result,score) VALUES(999,%s,100)',('P'*255,))
    verdict_migration = migration.parents[1] / '20261130113000_verdict_summary_text' / 'migration.sql'
    sql(writer,verdict_migration.read_text())
    assert sql(observer,"SELECT data_type FROM information_schema.columns WHERE table_name='submissionResult' AND column_name='result' AND table_schema=current_schema()")==[('text',)]
    assert sql(observer,'SELECT result FROM "submissionResult" WHERE "submissionId"=999')==[('P'*255,)]
    checks.append({'productionMigration':True,'existingRowsPreserved':True})
    with patch.object(queue.os,'cpu_count',return_value=4), \
         patch.object(queue.memory_guard,'allows',return_value=True), \
         patch.object(queue,'pool_kib',return_value=8*1024*1024), \
         patch.object(queue,'read_snapshot_kib',return_value=(16*1024*1024,12*1024*1024)):
        for mode in ('bestSubmission','bestSubtask','classic'):
            for survivor in (False,True):
                for flags in ((False,False),(True,True),(False,True),(True,False)):
                    checks.append(scenario(writer,observer,mode,survivor,flags,True))
# Exercise the real persistence boundary and crash recovery with a second
# connection. The status reset uses the same SQL transition as API rejudge;
# the separate TypeScript API suite covers route-level requeue semantics.
with connect() as writer, connect() as observer:
    with patch.object(queue.os,'cpu_count',return_value=4), patch.object(queue.memory_guard,'allows',return_value=True), patch.object(queue,'pool_kib',return_value=8*1024*1024):
        for policy in (False,True):
            reset(writer,'bestSubmission',3)
            sql(writer,'UPDATE "otogGradingSettings" SET "memoryReservationsEnabled"=%s',(policy,))
            job=claim_expected(writer,1,1)
            complete(writer,1,job,80)
            assert sql(observer,'SELECT "submissionId",score FROM "submissionResult"')==[(1,80.0)]
            assert sql(observer,'SELECT "submissionId" FROM "otogWorkerJob"')==[]
            assert sql(observer,'SELECT "submissionId" FROM "otogWorkerMemoryReservation"')==[(1,)]
            sql(observer,'''DELETE FROM "submissionResult" WHERE "submissionId"=1;
                UPDATE submission SET status='waiting',"queuedAt"=now()-interval '1 day' WHERE id=1''')
            # The reserved submission has the earliest FIFO key, but other
            # jobs (including another from the same user) must progress.
            job2=claim_expected(observer,2,2)
            job3=claim_expected(observer,3,3)
            assert sql(observer,'SELECT "workerId","submissionId" FROM "otogWorkerMemoryReservation" ORDER BY "workerId"')==[(1,1),(2,2),(3,3)]
            finish(observer,observer,2,job2,40)
            assert queue.claim(observer,2) is None
            queue.release_memory(writer,1)
            replay=claim_expected(observer,2,1)
            finish(observer,observer,2,replay,20)
            finish(observer,observer,3,job3,30)
            assert sql(observer,'SELECT "submissionId",score FROM "submissionResult" ORDER BY "submissionId"')==[(1,20.0),(2,40.0),(3,30.0)]
            assert sql(observer,'SELECT count(*) FROM "otogWorkerMemoryReservation"')==[(0,)]
            # Recover an actually claimed lease under the worker session
            # lock; it is now waiting but must remain unclaimable until cleanup.
            reset(writer,'bestSubmission',2)
            queue.lock_worker(writer,1)
            claim_expected(writer,1,1)
            assert queue.recover_owned(writer,1)==[1]
            assert sql(observer,'SELECT status FROM submission WHERE id=1')==[('waiting',)]
            assert sql(observer,'SELECT "submissionId" FROM "otogWorkerMemoryReservation"')==[(1,)]
            second=claim_expected(observer,2,2)
            assert queue.claim(observer,3) is None
            queue.release_memory(writer,1)
            recovered=claim_expected(observer,3,1)
            assert queue.claim(writer,1) is None
            finish(observer,observer,3,recovered,60)
            finish(observer,observer,2,second,40)
            sql(writer,'SELECT pg_advisory_unlock_all()')
            assert sql(observer,'SELECT count(*) FROM "otogWorkerMemoryReservation"')==[(0,)]
            checks.append({'persistThenRequeueCleanup':True,'crashRecoveryCleanup':True,'memoryPolicy':policy})
        sql(writer,'UPDATE "otogGradingSettings" SET "memoryReservationsEnabled"=true')

# A separate real-persist scenario exercises mixed historical scoring revisions.
def revision_scenario(conn, observer):
    reset(conn,'bestSubtask',5)
    sql(conn,'UPDATE problem SET score=60 WHERE id=1')
    layouts = [
        ([(1,'1',20),(2,'2',30)], [20,0], 24),
        ([(1,'1',20),(2,'2',30)], [0,30], 36),
        ([(1,'2',20),(2,'1',30)], [20,0], 24),
        ([(1,'1',10),(2,'2',20),(3,'3',30)], [0,20,30], 50),
        ([(1,'1',40)], [20], 30),
    ]
    with tempfile.TemporaryDirectory() as directory:
        for sid,(layout,points,total) in enumerate(layouts,1):
            job=claim_expected(conn,1,sid)
            Path(directory,'subtask.json').write_text(json.dumps({'version':1,'data':{
                'subtask '+str(i):{'case':cases,'score':weight,'group':True}
                for i,cases,weight in layout}}))
            submission=SubmissionDTO(sid,job.userId,job.problemId,directory,job.contestId,
                job.sourceCode,job.language,job.maxScore,job.timeLimit,job.memoryLimit,job.case,'classic')
            result=ResultDTO(sid,'X',total,1,1024,None,SubmissionStatus.reject,
                [GroupResult(value,weight,[]) for (_,_,weight),value in zip(layout,points)])
            database.db.conn=conn
            queue.persist(conn,database,submission,result,1)
            queue.release_memory(conn,1)
            assert aggregate(observer)[0][0][0] == (24 if sid==1 else 60)
    revisions=sql(observer,'SELECT "scoringRevision","scoringMaxScore" FROM "submissionResult" ORDER BY "submissionId"')
    assert revisions[0]==revisions[1] and len({x[0] for x in revisions})==4
    assert all(x[0] and x[1]==60 for x in revisions)
    assert aggregate(observer)[1]==[(1,24),(2,60),(3,60),(4,60),(5,60)]
    # Rejudge the first two under a different one-group revision; existing
    # incompatible cohorts must not be combined even when dimensions differ.
    sql(conn,'DELETE FROM "submissionResult" WHERE "submissionId" IN (1,2); UPDATE submission SET status=\'waiting\' WHERE id IN (1,2)')
    for sid in (1,2):
        finish(conn,observer,1,claim_expected(conn,1,sid),0)
    assert aggregate(observer)[0][0][0]==50,aggregate(observer)
    sql(conn,'UPDATE problem SET score=100 WHERE id=1')
    checks.append({'revisionCohorts':True,'normalization':True,'rejudge':True})

with connect() as writer, connect() as observer:
    with patch.object(queue.os,'cpu_count',return_value=4), patch.object(queue.memory_guard,'allows',return_value=True), patch.object(queue,'pool_kib',return_value=8*1024*1024):
        revision_scenario(writer,observer)

def generation_scenario(conn, observer):
    # Use two actual immutable directories with the SAME subtask layout and
    # different testcase contents. Complementary scores across generations
    # must not combine, but two compatible results on generation B may.
    reset(conn,'bestSubtask',4)
    sql(conn,'UPDATE problem SET score=60 WHERE id=1')
    with tempfile.TemporaryDirectory() as directory:
        root=Path(directory)/'shared'
        first='a'*32
        second='b'*32
        layout={'version':1,'data':{'subtask 1':{'case':'1','score':20,'group':True},
                                    'subtask 2':{'case':'2','score':30,'group':True}}}
        for generation in (first,second):
            path=classic_generation.shared_problem_path(1,generation,root)
            path.mkdir(parents=True)
            (path/'subtask.json').write_text(json.dumps(layout))
            for case in (1,2):
                (path/f'{case}.in').write_text(f'{generation} input {case}')
                (path/f'{case}.sol').write_text(f'{generation} answer {case}')
        with patch.object(classic_generation,'ROOT',root):
            for sid,generation,points,total,expected in [
                (1,first,[20,0],24,24),
                (2,second,[0,30],36,36),
                (3,second,[20,0],24,60),
                (4,first,[0,0],0,60)]:
                sql(conn,'UPDATE problem SET "testcaseGeneration"=%s WHERE id=1',(generation,))
                job=claim_expected(conn,1,sid)
                assert job.testcaseGeneration==generation
                private=classic_generation.prepare_problem(1,generation,private_root=Path(directory)/'private')
                assert Path(private,'1.in').read_text().startswith(generation)
                assert Path(private,'1.sol').read_text().startswith(generation)
                submission=SubmissionDTO(sid,job.userId,job.problemId,private,job.contestId,
                    job.sourceCode,job.language,job.maxScore,job.timeLimit,job.memoryLimit,job.case,'classic',
                    testcaseGeneration=job.testcaseGeneration)
                result=ResultDTO(sid,'X',total,1,1024,None,SubmissionStatus.reject,
                    [GroupResult(points[0],20,[]),GroupResult(points[1],30,[])])
                database.db.conn=conn
                queue.persist(conn,database,submission,result,1)
                queue.release_memory(conn,1)
                assert aggregate(observer)[0][0][0]==expected,aggregate(observer)
        revisions=sql(observer,'SELECT "scoringRevision" FROM "submissionResult" ORDER BY "submissionId"')
        assert revisions[0]==revisions[3] and revisions[1]==revisions[2] and revisions[0]!=revisions[1]
        assert aggregate(observer)[1]==[(1,24),(2,36),(3,60),(4,60)]
    sql(conn,'UPDATE problem SET "testcaseGeneration"=NULL,score=100 WHERE id=1')
    checks.append({'immutableGenerationCohorts':True,'identicalLayoutDifferentFiles':True})

with connect() as writer, connect() as observer:
    with patch.object(queue.os,'cpu_count',return_value=4), patch.object(queue.memory_guard,'allows',return_value=True), patch.object(queue,'pool_kib',return_value=8*1024*1024):
        generation_scenario(writer,observer)
# Real persistence at old varchar boundary, byte budget, and above budget.
def summary_scenario(conn, observer, group_sizes, accepted, keyword=False):
    import subtask
    from verdict_summary import MAX_SUMMARY_BYTES, bounded_verdict_summary
    from keyword_rules import policy_rejection
    import time
    reset(conn,'bestSubtask',1)
    with tempfile.TemporaryDirectory() as directory:
        # Groups intentionally reuse the same numbered cases, matching the
        # overlapping layouts accepted by the classic parser.
        layout={'version':1,'data':{str(i+1):{'case':f'1-{n}','group':True,'score':1}
                                   for i,n in enumerate(group_sizes)}}
        # Compact JSON keeps the deliberately large layout within the actual
        # validator's byte limit. Exercise the shared grading contract too.
        from classic_contract import validate
        content=json.dumps(layout,separators=(',',':'))
        Path(directory,'subtask.json').write_text(content)
        for case in range(1,max(group_sizes)+1):
            Path(directory,f'{case}.in').write_text('input')
            Path(directory,f'{case}.sol').write_text('answer')
        validate(Path(directory),str(max(group_sizes)))
        tasks=subtask.compile(content)
        sql(conn,'UPDATE problem SET "case"=%s WHERE id=1',(str(max(group_sizes)),))
        job=claim_expected(conn,1,1)
        submission=SubmissionDTO(job.id,job.userId,job.problemId,directory,job.contestId,
            job.sourceCode,job.language,job.maxScore,job.timeLimit,job.memoryLimit,job.case,'classic')
        symbol='P' if accepted else '-'
        raw=''.join('['+symbol*n+']' for n in group_sizes)
        status=SubmissionStatus.accept if accepted else SubmissionStatus.reject
        points=100 if accepted else 0
        verdict=VerdictTestcase(VerdictStatus.accept if accepted else VerdictStatus.reject,1 if accepted else 0,1,1024)
        if keyword:
            result=policy_rejection(submission,conn,(['required_identifier'],[]))
            assert result.status==SubmissionStatus.reject and result.result==bounded_verdict_summary(raw,result.fullResult)
        else:
            result=ResultDTO(job.id,raw,points,1,1024,None,status,[GroupResult(1 if accepted else 0,1,[verdict]*n) for n in group_sizes])
        started=time.monotonic()
        database.db.conn=conn
        queue.persist(conn,database,submission,result,1)
        queue.release_memory(conn,1)
        elapsed=time.monotonic()-started
        saved=sql(observer,'SELECT S.status,R.score,R.result FROM submission S JOIN "submissionResult" R ON R."submissionId"=S.id')
        assert saved==[(status.value,points,bounded_verdict_summary(raw,result.fullResult))]
        if len(raw.encode())<=MAX_SUMMARY_BYTES:
            assert saved[0][2]==raw
        else:
            assert saved[0][2].startswith('Summary omitted')
        assert sql(observer,'SELECT count(*) FROM "subtaskResult"')==[(len(group_sizes),)]
        assert sql(observer,'SELECT count(*),count(*) FILTER (WHERE status=%s) FROM verdict',(verdict.status.value,))==[(sum(group_sizes),sum(group_sizes))]
        # Check all group boundaries and the actual stored verdict indices.
        assert sql(observer,'SELECT T."subtaskIndex",count(V.id),min(V."testcaseIndex"),max(V."testcaseIndex") FROM "subtaskResult" T JOIN verdict V ON V."subtaskId"=T.id GROUP BY T."subtaskIndex" ORDER BY T."subtaskIndex"')==[(i,n,1,n) for i,n in enumerate(group_sizes,1)]
        assert aggregate(observer)[0][0][0]==points
        for table in ('otogWorkerJob','otogWorkerAttempt','otogWorkerMemoryReservation'):
            assert sql(observer,'SELECT count(*) FROM "'+table+'"')==[(0,)]
        assert len(tasks.subtasks)==len(group_sizes)
        checks.append({'verdictBytes':len(raw.encode()),'details':sum(group_sizes),'groups':len(group_sizes),'keyword':keyword,'accepted':accepted,'seconds':round(elapsed,3)})
    sql(conn,'UPDATE problem SET "case"=\'1\' WHERE id=1')

with connect() as writer, connect() as observer:
    with patch.object(queue.os,'cpu_count',return_value=4), patch.object(queue.memory_guard,'allows',return_value=True), patch.object(queue,'pool_kib',return_value=8*1024*1024):
        for n in (255,256,300,1000):
            summary_scenario(writer,observer,[n-2],True)
        summary_scenario(writer,observer,[298],False,True)
        # 20,000 groups of 4 or 5 references: <=100,000 testcase
        # references, but delimiters make the raw summary exceed 128 KiB.
        summary_scenario(writer,observer,[5]*11072+[4]*8928,True)
        summary_scenario(writer,observer,[5]*11073+[4]*8927,False,True)
print(json.dumps({'passed':True,'checks':checks,'productionWrites':0,'contestProgramsExecuted':0}))
