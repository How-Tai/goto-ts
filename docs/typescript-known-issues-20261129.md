# TypeScript bug fixes — 2026-11-29

This change targets `How-Tai/goto-ts`, which runs Nest, NextAuth and the Python
grader. It is not a deployment to the Rust production services in `How-Tai/goto`.

## Corrected behavior

- An administrator can change a password, role, username and display name in
  one transaction. Password or role changes revoke refresh sessions in that same
  transaction. A revocation failure rolls the account change back. Empty password
  fields retain the previous password. Duplicate names return 409; absent users
  return 404. Registration retains one-character passwords and 1–50-character
  names, counting Unicode code points rather than UTF-16 units.
- Submitted source containing NUL returns 400 before queue admission.
- Ordinary and CF catalog forms use the existing Python CF profile: positive
  integral milliseconds up to 600,000 and 1–1024 MiB. The ordinary form converts
  seconds to milliseconds. This deliberately preserves the Python stack's
  existing 600-second CF support rather than importing the Rust worker's separate
  60-second restriction. Ordinary submissions reject older unsupported problem
  settings with an administrator-facing error before taking queue capacity.
- Invalid create/update forms and failed file operations clean up their uploaded
  temporary files.
- Browser requests use `/api/auth/session` for refresh; they no longer rotate RID
  independently against the API. Server-side refreshes share a bounded pool of
  256 rotations, retaining successful results for ten seconds for concurrent
  requests carrying the consumed RID. A bounded alias also heals an old NextAuth
  cookie paired with the rotated RID after responses arrive out of order.
  Failed requests are retryable. Browser
  session transport errors remain distinct from invalid sessions. Client session
  updates cannot supply replacement access tokens. The 100 ms cookie polling
  loop is removed. This in-memory coordinator assumes one NextAuth server
  process; multiple replicas need shared coordination or session affinity.
- CSRF-validated NextAuth sign-out revokes the API session, including when the
  NextAuth cookie is absent. API cookie deletion headers preserve configured
  cookie domains. The browser's RID and access token are cleared as well.
- Rejudge and problem visibility feedback uses the request promise rather than
  callbacks tied to a mounted mutation observer. Closing a dialog or dropdown
  cannot strand its loading toast. Rejudge acknowledgement does not wait for
  query refetches.
- Leaderboard requests share one expensive aggregation for one second, including
  requests for different pages/searches. The database retains its ordering;
  application code applies visibility before ranks, then search and pagination.
  Private solve counts are removed from non-admin responses. User edits clear
  the local cache. Grader results, contest release times and changes from other
  processes can take up to one second to appear. The aggregate query has a
  three-second PostgreSQL statement timeout. This reduces repeated work but does
  not replace the aggregate with a persisted solve-count read model.
- CF snapshots, testcase publication, source removal and catalog copies share a
  database advisory lock per source problem. At most four storage operations
  acquire dedicated connections per API process; lock acquisition waits at most
  five seconds. These connections stay open through the complete filesystem
  operation rather than an expiring Prisma interactive transaction. Linux CF
  snapshots additionally read through one pinned directory descriptor, protecting
  them from directory generation changes even if a database connection is lost.
- Testcase replacement uses Linux `RENAME_EXCHANGE`, so a published directory
  does not disappear between two renames. The old tree is removed from staging
  after the exchange. Unsupported filesystems or missing helpers fail closed
  with a storage error; the previous directory stays published.

The admin contest response is parsed with its actual contract schema so freshly
generated Prisma JSON types and Zod JSON types agree at the response boundary.
The pre-existing chat test fixture now includes leaderboard visibility and
expects the gateway's current fail-closed WebSocket exceptions.

## Deployment prerequisite: atomic exchange helper

The updated `Dockerfile.api` builds and installs the small, unprivileged C helper
automatically. For an API running directly on Linux, install it before deploying
the API changes:

```sh
cc -O2 -Wall -Wextra -Werror apps/api/native/exchange-directories.c -o /tmp/otog-exchange-directories
sudo install -m0755 /tmp/otog-exchange-directories /usr/local/bin/otog-exchange-directories
```

The staging and published directories must be on the same filesystem supporting
`renameat2(RENAME_EXCHANGE)`. A custom absolute helper location can be supplied
through `OTOG_TESTCASE_EXCHANGE_HELPER`. The helper runs as the API user, with no
setuid bit or additional capabilities. Replacing an existing testcase directory
on Windows is intentionally refused; use the Linux API container for that flow.

No database schema migration or live data repair is included. Multiple Nest API
instances must all use this release's storage locking protocol. Rolling it out
alongside an older writer does not protect that older writer's file operations.

Atomic publication does not itself give a running Python grading job an immutable
version of every testcase. The Python grader still uses links into the published
directory, and its private custom-checker data still uses copies. Cross-job disk
caching and full per-job generation pinning need their own Python sandbox and
resource-limit validation; this change does not claim to port the Rust grader's
cache or sandbox improvements to Python. Rust FFI and Rust web hydration findings
do not apply to this repository's runtime.

## Verification

Run the behavioral tests without production configuration:

```sh
node tools/test-known-issues.cjs
pnpm --filter @otog/api test:chat-auth
```

The first command explicitly skips PostgreSQL/Linux integration unless
`OTOG_TEST_DATABASE_URL` names a disposable localhost database beginning with
`otog_test_`. With that variable and the compiled exchange helper, it exercises
the real leaderboard SQL, cross-connection advisory locks, error cleanup,
Linux directory exchange, pinned generations and the actual CF snapshot manifest.
It creates and drops only its own randomly named schema and temporary files.

The `TypeScript regressions` workflow generates the database and contract
packages, type-checks API/web, compiles the helper, runs these checks against a
fresh PostgreSQL 14 service and runs the existing chat-auth transport tests.
