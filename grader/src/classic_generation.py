"""Resolve one immutable testcase generation and prepare private worker files."""
from pathlib import Path
import os
import re
import shutil

ROOT = Path('/usr/src/app/shared-source')


def shared_problem_path(problem_id, generation=None, root=None):
    root = ROOT if root is None else Path(root)
    problem = str(int(problem_id))
    if generation is None:
        return root / problem
    if not isinstance(generation, str) or not re.fullmatch(r'[a-f0-9]{32}', generation):
        raise ValueError('Invalid testcase generation.')
    return root / '.classic' / problem / generation


def prepare_problem(problem_id, generation=None, root=None, private_root=None):
    """Symlink read-only large test data to its fixed path; copy all tools."""
    shared = shared_problem_path(problem_id, generation, root)
    private = (Path('source') if private_root is None else Path(private_root)) / str(int(problem_id))
    if private.exists():
        shutil.rmtree(private)
    if not shared.is_dir():
        if generation is not None:
            raise RuntimeError('Claimed testcase generation is missing.')
        return str(private)
    private.mkdir(parents=True)
    for directory, dirs, files in os.walk(shared):
        relative = Path(directory).relative_to(shared)
        destination = private / relative
        destination.mkdir(parents=True, exist_ok=True)
        for filename in files:
            original = Path(directory) / filename
            target = destination / filename
            if original.suffix in ('.in', '.sol'):
                target.symlink_to(original.resolve())
            elif filename != 'binCheck':
                shutil.copy2(original, target)
    return str(private)
