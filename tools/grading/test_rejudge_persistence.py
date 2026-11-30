"""Disposable PostgreSQL regression for atomic classic contest rejudge persistence.

Use the actual queue claim, result/score persistence and reservation release.
Only host capacity inputs are synthetic; no contestant code is executed.
"""
import json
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
 result text,score double precision,"timeUsed" int,"memUsed" int,errmsg text);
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
    with patch.object(queue.os,'cpu_count',return_value=4), \
         patch.object(queue.memory_guard,'allows',return_value=True), \
         patch.object(queue,'pool_kib',return_value=8*1024*1024), \
         patch.object(queue,'read_snapshot_kib',return_value=(16*1024*1024,12*1024*1024)):
        for mode in ('bestSubmission','bestSubtask','classic'):
            for survivor in (False,True):
                for flags in ((False,False),(True,True),(False,True),(True,False)):
                    checks.append(scenario(writer,observer,mode,survivor,flags,True))
print(json.dumps({'passed':True,'checks':checks,'productionWrites':0,'contestProgramsExecuted':0}))
