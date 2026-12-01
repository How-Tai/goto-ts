"""Actual queue operations on the loopback disposable requeue DB only."""
import os, sys, json
from pathlib import Path
from unittest.mock import patch
assert os.environ.get("POSTGRES_HOST") == "127.0.0.1"
assert os.environ.get("POSTGRES_DATABASE") == "otog_test_requeue_boundary"
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "grader" / "src"))
os.environ.update(OTOG_COMPILE_PIPELINE="0", OTOG_DEDICATED_COMPILER="0", OTOG_WORKER_ROLE="grader")
import psycopg2
from postgresql.dbConfig import dbConfig
import worker_queue as queue
with psycopg2.connect(**dbConfig, options="-c lock_timeout=5000 -c statement_timeout=10000") as conn:
    with patch.object(queue.os,"cpu_count",return_value=8), patch.object(queue.memory_guard,"allows",return_value=True), patch.object(queue,"pool_kib",return_value=8*1024*1024), patch.object(queue,"read_snapshot_kib",return_value=(16*1024*1024,12*1024*1024)):
        if sys.argv[1] == "claim":
            job=queue.claim(conn,int(sys.argv[2]))
            print(json.dumps(job.id if job is not None else None))
        elif sys.argv[1] in ("persist", "persist-hold"):
            from postgresql import dbQuery as database
            from DTO.submission import SubmissionDTO
            from DTO.result import ResultDTO, GroupResult
            from DTO.verdictTestcase import VerdictTestcase
            from constants.Enums import SubmissionStatus, VerdictStatus
            worker, sid, points = int(sys.argv[2]), int(sys.argv[3]), float(sys.argv[4])
            job = queue.claim(conn, worker)
            assert job is not None and job.id == sid, (sid, job)
            submission = SubmissionDTO(job.id, job.userId, job.problemId, '', job.contestId,
                                       job.sourceCode, job.language, job.maxScore,
                                       job.timeLimit, job.memoryLimit, job.case, 'classic')
            verdict = VerdictTestcase(VerdictStatus.partial, points/100, 1, 1024)
            result = ResultDTO(job.id, 'X', points, 1, 1024, None, SubmissionStatus.reject,
                               [GroupResult(points, 100, [verdict])])
            database.db.conn = conn
            original = database.updateContestScore
            def pause_after_scoring(*args):
                original(*args)
                print(json.dumps({"gate":"before-commit","pid":conn.get_backend_pid()}), flush=True)
                if sys.stdin.readline().strip() != "commit":
                    raise RuntimeError("Persistence barrier cancelled")
            if sys.argv[1] == "persist-hold":
                with patch.object(database, "updateContestScore", side_effect=pause_after_scoring):
                    queue.persist(conn, database, submission, result, worker)
            else:
                queue.persist(conn, database, submission, result, worker)
            queue.release_memory(conn, worker)
            print(json.dumps(job.id), flush=True)
        elif sys.argv[1] == "release":
            queue.release_memory(conn,int(sys.argv[2]))
            print("null")
        else:
            raise RuntimeError("unknown fixture operation")
