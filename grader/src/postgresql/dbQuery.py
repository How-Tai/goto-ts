import time
from DTO.result import ResultDTO
from DTO.submission import SubmissionDTO
from DTO.contest import ContestMode, ContestScoreDTO, ContestScoreHistoryDTO
from constants.Enums import SubmissionStatus
from constants.colors import colors
from .dbInit import DB
from datetime import datetime
import traceback
import json
from psycopg2.extras import execute_values
from verdict_summary import bounded_verdict_summary
from subtask_scoring import scoring_revision, RevisionScores

db = DB()


def testDBConnection():
    try:
        db.connect()
    except Exception:
        print(f"{colors.FAIL}[ PostgreSQL ]{colors.RESET} Connection failed.")
        traceback.print_exc()
        exit(1)
    print(
        f"{colors.OKGREEN}[ PostgreSQL ]{colors.RESET} Connect PostgreSQL success fully!.")
    DBDisconnect()


def DBConnect():
    try:
        db.connect()
    except:
        for i in range(5):
            try:
                print(
                    f"{colors.WARNING}[ PostgreSQL ]{colors.RESET} Connection failed, retrying in ({i+1}) secs..."
                )
                time.sleep(i + 1)
                db.connect()
                print(
                    f"{colors.OKGREEN}[ PostgreSQL ]{colors.RESET} Connect PostgreSQL success fully!.")
                return
            except:
                pass
        print(
            f"{colors.FAIL}[ PostgreSQL ]{colors.RESET} Connection Lost.")
        exit(1)


def DBDisconnect():
    db.disconnect()

def getQueueModBalace(nGrader:int, thisGrader:int):
    #thisGrader will count from 1 to nGrader
    db.update()
    cur = db.query(
        f"""SELECT S.*, B."timeLimit", B."memoryLimit", B."case", B."score" as "maxScore" FROM submission as S
            LEFT JOIN problem as B ON S."problemId" = B."id"
            WHERE status = 'waiting' AND mod(S.id,{nGrader}) = {thisGrader - 1} ORDER BY S."creationDate" """
    )
    result = cur.fetchone()
    cur.close()
    return result

def getQueue():
    db.update()
    cur = db.query(
        f"""SELECT S.*, B."timeLimit", B."memoryLimit", B."case", B."score" as "maxScore" FROM submission as S
            LEFT JOIN problem as B ON S."problemId" = B."id"
            WHERE status = 'waiting' ORDER BY S."creationDate" """
    )
    result = cur.fetchone()
    cur.close()
    return result


def initContestScore(contestId, userId, problemId, submissionId):
    sql = """SELECT id, score FROM "contestScore" WHERE
        "contestId" = %s AND
        "userId" = %s AND
        "problemId" = %s"""
    val = (contestId, userId, problemId)
    cur = db.query(sql, val)
    contestScoreId = -1
    score = 0
    if cur.rowcount == 0:
        sql = """INSERT INTO "contestScore" ("contestId", "userId", "problemId", score)
                VALUES (%s, %s, %s, 0) RETURNING id"""
        val = (contestId, userId, problemId)
        cur = db.query(sql, val)
        contestScoreId = cur.fetchone().id
    else:
        result = cur.fetchone()
        contestScoreId = result.id
        score = result.score
    cur.close()
    db.update()
    if submissionId is not None:
        sql = """SELECT * FROM "contestScoreHistory" WHERE "submissionId" = %s"""
        val = (submissionId,)
        cur = db.query(sql, val)
        missing = cur.rowcount == 0
        cur.close()
        if missing:
            sql = """INSERT INTO "contestScoreHistory" ("contestScoreId", "submissionId", score)
                    VALUES (%s, %s, 0)"""
            val = (contestScoreId, submissionId)
            cur = db.query(sql, val)
            cur.close()
    db.update()
    history = []
    sql = """SELECT "submissionId", score FROM "contestScoreHistory" WHERE "contestScoreId" = %s"""
    val = (contestScoreId,)
    cur = db.query(sql, val)
    for row in cur.fetchall():
        history.append(ContestScoreHistoryDTO(submissionId = row.submissionId, score = row.score))
    history.sort(key = lambda x: x.submissionId)
    cur.close()
    return ContestScoreDTO(
        id = contestScoreId,
        score = score,
        history = history
    )


def getContestMode(contestId):
    sql = """SELECT "gradingMode" FROM contest WHERE id = %s"""
    val = (contestId,)
    cur = db.query(sql, val)
    result = cur.fetchone()
    cur.close()
    return ContestMode(result.gradingMode)


def getContestScoringRows(contestScoreId):
    # One statement snapshot prevents mixing a pre-rejudge result with
    # subtasks read after the result has been deleted.
    cur = db.query("""SELECT H."submissionId", H.score AS "historyScore",
        S.status, R.score AS "resultScore", R."scoringRevision", R."scoringMaxScore",
        ARRAY(SELECT T.score FROM "subtaskResult" T
            WHERE T."submissionResultId"=R.id ORDER BY T."subtaskIndex") AS "subtaskScores",
        ARRAY(SELECT T."fullScore" FROM "subtaskResult" T
            WHERE T."submissionResultId"=R.id ORDER BY T."subtaskIndex") AS "subtaskWeights"
        FROM "contestScoreHistory" H JOIN submission S ON S.id=H."submissionId"
        LEFT JOIN "submissionResult" R ON R."submissionId"=S.id
        WHERE H."contestScoreId"=%s ORDER BY H."submissionId" """, (contestScoreId,))
    rows = cur.fetchall()
    cur.close()
    return rows


def updateContestScore(submission: SubmissionDTO, result: ResultDTO):
    scoring = result.status in (SubmissionStatus.accept, SubmissionStatus.reject)
    if not scoring:
        if result.status in (SubmissionStatus.waiting, SubmissionStatus.grading):
            return
        # A fresh compile/judge error never creates a scoring history entry.
        # A rejudge of an old scoring submission must still recompute it.
        cur = db.query('SELECT 1 FROM "contestScoreHistory" WHERE "submissionId"=%s',
                       (submission.id,))
        was_scoring = cur.fetchone() is not None
        cur.close()
        if not was_scoring:
            return

    if scoring:
        revision = scoring_revision(submission, result)
        if revision is not None:
            cur = db.query('UPDATE "submissionResult" SET "scoringRevision"=%s,"scoringMaxScore"=%s WHERE "submissionId"=%s',
                           (revision, submission.maxScore, submission.id))
            cur.close()
    db.update()
    contestMode = getContestMode(submission.contestId)
    contestScore = initContestScore(submission.contestId, submission.userId,
                                   submission.problemId, submission.id if scoring else None)

    sql = []
    val = []
    score = 0
    lastSubmissionId = None
    cohorts = None
    if contestMode == ContestMode.BEST_SUBTASK:
        cur = db.query('SELECT score FROM problem WHERE id=%s', (submission.problemId,))
        cohorts = RevisionScores(cur.fetchone().score)
        cur.close()

    for row in getContestScoringRows(contestScore.id):
        if row.status not in ('accept', 'reject', 'waiting', 'grading'):
            # Match a clean grading run: terminal non-scoring results have
            # no history row. Pending rejudges retain a placeholder.
            sql.append('DELETE FROM "contestScoreHistory" WHERE "submissionId"=%s')
            val.append(row.submissionId)
            continue
        if row.status in ('accept', 'reject') and row.resultScore is not None:
            if contestMode == ContestMode.BEST_SUBMISSION:
                if row.resultScore > score:
                    score = row.resultScore
                    lastSubmissionId = row.submissionId
            elif contestMode == ContestMode.BEST_SUBTASK:
                new_score = cohorts.add(row)
                if new_score > score:
                    score = new_score
                    lastSubmissionId = row.submissionId
            else:
                # Latest-submission mode retains its zero-score timestamp.
                score = row.resultScore
                lastSubmissionId = row.submissionId
        # Pending rejudges contribute no score; never leave their old history
        # value visible after this recomputation.
        if row.historyScore != score:
            sql.append('UPDATE "contestScoreHistory" SET score=%s WHERE "submissionId"=%s')
            val.extend((score, row.submissionId))

    # Persist even when there is no positive improvement. For best modes
    # a zero aggregate has no scoring timestamp (and hence zero penalty).
    sql.append("""UPDATE "contestScore" SET score=%s,
        "latestSubmission"=(SELECT "creationDate" FROM submission WHERE id=%s)
        WHERE id=%s""")
    val.extend((score, lastSubmissionId, contestScore.id))
    cur = db.query(";".join(sql), tuple(val))
    cur.close()
    db.update()


def updateRunningInCase(resultId, case):
    sql = """UPDATE submission SET "updateDate" = %s, status = 'grading' WHERE id = %s"""
    val = (datetime.now(), str(resultId))
    cur = db.query(sql, val)
    cur.close()
    db.update()


def updateResult(result: ResultDTO):
    currentDate = datetime.now()
    sql = ["""UPDATE submission SET status = %s, "updateDate" = %s WHERE id = %s"""]
    val = [result.status.value, currentDate, result.id]
    sql += ["""INSERT INTO "submissionResult" ("submissionId", result, score, "timeUsed", "memUsed", errmsg)
            VALUES (%s, %s, %s, %s, %s, %s) RETURNING id"""]
    val += [result.id, bounded_verdict_summary(result.result, result.fullResult), result.score, result.sumTime, result.memUse, result.errmsg]
    cur = db.query(";".join(sql), tuple(val))
    submissionResultId = cur.fetchone().id
    cur.close()
    # Insert bounded batches rather than one round trip per group and one
    # statement per verdict. Large overlapping layouts can have tens of
    # thousands of groups; the entire operation still shares the claim's
    # result/score transaction.
    if result.fullResult:
        with db.conn.cursor() as cursor:
            groups = execute_values(cursor, """INSERT INTO "subtaskResult"
                ("submissionResultId", "subtaskIndex", score, "fullScore") VALUES %s
                RETURNING "subtaskIndex", id""",
                ((submissionResultId, i, group.score, group.fullScore)
                 for i, group in enumerate(result.fullResult, 1)), page_size=500, fetch=True)
            ids = dict(groups)
            execute_values(cursor, """INSERT INTO verdict
                ("subtaskId", "testcaseIndex", status, percent, "timeUsed", "memUsed") VALUES %s""",
                ((ids[i], j, verdict.status.value, verdict.percent, verdict.timeUse, verdict.memUse)
                 for i, group in enumerate(result.fullResult, 1)
                 for j, verdict in enumerate(group.verdicts, 1)), page_size=1000)
    db.update()
