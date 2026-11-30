"""Pure classic grading input contract shared by the API and worker.

No uploaded code is executed. The CLI is a bounded, data-only preflight.
"""
from pathlib import Path
import json
import math
import re
import sys

CHECKERS = ('interactive_script.py', 'check.cpp', 'thaco.cpp', 'partial.cpp')
MAX_CASES = 10000
MAX_REFERENCES = 100000
MAX_CONFIG_BYTES = 1024 * 1024


def checker_filename(root):
    return next((name for name in CHECKERS if (root / name).is_file()), None)


def validate(root, count):
    import subtask
    # startJudge always parses the metadata as an integer, even if a
    # subtask.json overrides the evaluation layout.
    count = int(count)
    if not 1 <= count <= MAX_CASES:
        raise ValueError('Invalid testcase count.')
    config = root / 'subtask.json'
    if config.exists():
        with config.open('rb') as stream:
            content = stream.read(MAX_CONFIG_BYTES + 1)
        if len(content) > MAX_CONFIG_BYTES:
            raise ValueError('Subtask configuration too large.')
        content = content.decode('utf-8')
    else:
        content = str(count)
    # Bound range expansion BEFORE calling the real parser (which expands
    # ranges into sets). Use the same numeric extraction as that parser.
    numeric = subtask.tryNumFormat(content.strip())
    data = numeric if isinstance(numeric, dict) else json.loads(content)
    if not isinstance(data, dict) or not isinstance(data.get('data'), dict):
        raise ValueError('Invalid subtask configuration.')
    refs = 0
    names = set()
    for name, group in data['data'].items():
        number = subtask.parseNumFromStr(name)
        if not isinstance(number, int) or number in names:
            raise ValueError('Invalid or duplicate subtask number.')
        names.add(number)
        if not isinstance(group, dict) or not isinstance(group.get('case'), str):
            raise ValueError('Invalid subtask cases.')
        for chunk in group['case'].strip().split(','):
            values = subtask.parseNumFromStr(chunk, 2)
            if values == []:
                continue
            endpoints = values if isinstance(values, list) else [values]
            if min(endpoints) < 1 or max(endpoints) > MAX_CASES:
                raise ValueError('Subtask testcase out of range.')
            refs += max(endpoints) - min(endpoints) + 1
            if refs > MAX_REFERENCES:
                raise ValueError('Too many subtask testcase references.')
    # The legacy parser warns and substitutes defaults for malformed explicit
    # settings. Reject them at publication rather than silently changing the
    # author's intended scoring contract. Omitted values retain legacy defaults.
    for group in data['data'].values():
        if 'score' in group:
            weight = group['score']
            if type(weight) not in (int, float) or not math.isfinite(weight) or weight < 0:
                raise ValueError('Invalid subtask weight.')
        if 'group' in group and type(group['group']) is not bool:
            raise ValueError('Invalid subtask grouping.')
        if 'option' in group:
            option = group['option']
            if type(option) is not str or option not in ('sum', 'min', 'max'):
                raise ValueError('Invalid subtask option.')
            if group.get('group', True) and option != 'sum':
                raise ValueError('Grouped subtasks cannot use min/max.')
        if 'require' in group:
            required = group['require']
            if type(required) is int:
                required = [required]
            if type(required) is not list or any(type(n) is not int or n not in names for n in required):
                raise ValueError('Invalid or nonexistent subtask prerequisite.')
    tasks = subtask.compile(content)
    weights = [float(group.score) for group in tasks.subtasks]
    if not weights or not all(math.isfinite(weight) and weight >= 0 for weight in weights) or max(weights) <= 0:
        raise ValueError('Invalid subtask weights.')
    cases = set(range(1, count + 1))
    for group in tasks.subtasks:
        cases.update(group.cases)
    checker = checker_filename(root)
    for case in sorted(cases):
        if not (root / f'{case}.in').is_file():
            raise ValueError(f'Missing testcase {case}.in.')
        if checker is None and not (root / f'{case}.sol').is_file():
            raise ValueError(f'Missing testcase {case}.sol.')


if __name__ == '__main__':
    try:
        if len(sys.argv) != 3:
            raise ValueError('Invalid validation arguments.')
        validate(Path(sys.argv[1]), sys.argv[2])
    except Exception:
        # Never echo untrusted config or hidden test contents to the API.
        sys.exit(2)
