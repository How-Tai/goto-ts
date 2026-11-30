"""Revision-aware classic BEST_SUBTASK aggregation.

Never infer compatible identities from positional scores in legacy history.
Compatible results use the ordered semantic subtask definitions and original
maximum; different revisions compete as independent normalized score cohorts.
"""
import hashlib
import json
import math
from pathlib import Path


def scoring_revision(submission, result):
    if not result.fullResult:
        return None
    from subtask import compile as compile_subtasks
    file = Path(submission.problemPath) / 'subtask.json'
    config = file.read_text(encoding='utf-8') if file.is_file() else submission.testcase
    tasks = compile_subtasks(config).subtasks
    weights = tuple(float(task.score) for task in tasks)
    if len(tasks) != len(result.fullResult) or weights != tuple(float(g.fullScore) for g in result.fullResult):
        # An unidentifiable result can still compete as a standalone score.
        return None
    if not weights or not all(math.isfinite(w) and w >= 0 for w in weights) or max(weights) <= 0:
        return None
    identity = [1, submission.maxScore, getattr(submission, 'testcaseGeneration', None),
                [[task.number, task.cases, float(task.score), task.group,
                  sorted(task.require), task.option.value] for task in tasks]]
    return hashlib.sha256(json.dumps(identity, separators=(',', ':'), allow_nan=False).encode()).hexdigest()


class RevisionScores:
    def __init__(self, max_score):
        self.max_score = max(0, float(max_score))
        self.cohorts = {}
        self.best = 0.0

    def add(self, row):
        weights = tuple(float(w) for w in row.subtaskWeights)
        scores = tuple(float(s) for s in row.subtaskScores)
        original_max = row.scoringMaxScore
        valid = (row.scoringRevision is not None and original_max is not None and original_max > 0
                 and len(weights) == len(scores) and bool(weights)
                 and all(math.isfinite(w) and w >= 0 for w in weights)
                 and all(math.isfinite(s) for s in scores) and max(weights) > 0)
        if valid:
            # Defense in depth: even a corrupt revision tag cannot combine
            # differently sized or weighted subtask vectors.
            key = (row.scoringRevision, original_max, weights)
            previous = self.cohorts.get(key, (0.0,) * len(weights))
            merged = tuple(max(p, min(w, max(0.0, s))) for p,w,s in zip(previous,weights,scores))
            self.cohorts[key] = merged
            exponent = math.frexp(max(weights))[1]
            ratio = math.fsum(math.ldexp(s, -exponent) for s in merged) / math.fsum(math.ldexp(w, -exponent) for w in weights)
            candidate = min(1.0, max(0.0, ratio)) * self.max_score
        else:
            # Historical results lack a provable revision. Preserve their
            # individual reported points, but never merge raw subtask scores.
            candidate = float(row.resultScore)
        if math.isfinite(candidate):
            self.best = max(self.best, min(self.max_score, max(0.0,candidate)))
        return self.best
