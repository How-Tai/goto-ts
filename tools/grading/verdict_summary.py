"""Bound the optional flat verdict representation without losing structured details."""
MAX_SUMMARY_BYTES = 128 * 1024


def bounded_verdict_summary(summary, groups):
    if len(summary.encode('utf-8')) <= MAX_SUMMARY_BYTES:
        return summary
    count = sum(len(group.verdicts) for group in groups)
    return f'Summary omitted (exceeds 128 KiB); see {count} structured testcase results.'
