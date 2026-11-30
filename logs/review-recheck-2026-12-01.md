# Reviewer re-check – 2026-12-01

Role: Reviewer (read-only). Re-checks that the fixes for findings 1, 2, 3, 6 and 7 in [review-2026-12-01.md](review-2026-12-01.md) fully resolve them. Method: read the current code and tests on `main` (commit `9a6586b`), not the old report. Line numbers are from that tree. The one behaviour run is noted under finding 1. Nothing in `src/`, `tests/` or `plan.md` was changed.

| # | Finding | Result |
| --- | --- | --- |
| 1 | Schema opens with missing tables | PASS |
| 2 | Audit passes a misdirected deposit | PASS |
| 3 | Concurrency tests use one connection | PASS |
| 6 | Plan says 413, implementation uses 400 | PASS |
| 7 | AGENTS.md outdated and not in Git | PASS |

## 1. Schema validated before startup writes – PASS

- `src/db.ts:71-81` builds the expected schema in a scratch in-memory database; `src/db.ts:67-69` compares every non-internal schema object (type, name, table, SQL) plus `user_version`.
- `src/db.ts:100` calls `needsInitialization()`, which throws `unsupportedSchema` on any mismatch (`src/db.ts:94`), before `journal_mode = WAL` (`src/db.ts:101`, the first startup write). It is checked again inside the immediate transaction at `src/db.ts:105`.
- Tables are created only when the database is empty (`src/db.ts:93`: one row, `version 0`, no name; initialized at `src/db.ts:105-108`).
- Test: `src/repository/__tests__/db.test.ts:97-123` rejects a versioned database with a missing balance CHECK and asserts the file bytes are unchanged. `db.test.ts:8-27` does the same for a legacy schema.
- Extra check run during this re-check (not committed): a temp database with `user_version = 1` and the `ledger_entries` table dropped was rejected by `openDb`, and the file stayed byte-identical. This is the finding's literal case; the committed tests cover the constraint variant, not a dropped table.

## 2. Deposit attribution checked by the audit – PASS

- `src/repository/index.ts:69-79` (`ledgerMismatches`): a deposit must have exactly one ledger entry (`:74`) and exactly one entry where `account_id = to_id` and `delta_paise = amount_paise` (`:75`). Transfers additionally need the matching debit (`:76-77`). The count feeds `transfer_ledger_mismatch_count` (`src/repository/index.ts:105`, via `ledgerMismatches.get()`).
- Test: `src/repository/__tests__/audit.test.ts:7-39` moves a deposit's ledger entry and balance to another account so totals still reconcile, and expects `transfer_ledger_mismatch_count: 1` and `ok: false`.

## 3. Independent writers on one WAL database – PASS

- `tests/wal-concurrency.integration.test.ts:47` forks child processes, each running `tests/fixtures/wal-writer.ts`, which opens the same temp file with `openDb(path)` (`wal-writer.ts:13`). `:44` asserts `journal_mode` is `wal`.
- The fixture probes the application's own connection while the test holds the write lock, and the test requires `blocked` to be true for both writers (`wal-concurrency.integration.test.ts:97`; probe defined at `wal-writer.ts:17`, sent at `wal-writer.ts:35`). This proves real lock contention.
- Rush case: `:105-132` runs ten simultaneous 10,000-paise transfers from a 50,000-paise wallet and checks the status split, the sender at 0, each recipient's balance, and the audit. Replay case: `:135-160` sends ten same-key requests and expects one committed transfer with identical responses.

## 6. Plan matches the implementation for oversized JSON – PASS

- `plan.md:60` lists `400 payload_too_large`. `src/errors.ts:60-61` maps `entity.too.large` to 400 with that code; the parser limit is 10 KB (`src/app.ts:10`).
- `tests/wallet.integration.test.ts:107-109` sends an oversized body and expects status 400 and `payload_too_large`.
- No `413` appears in `src/`, `tests/`, `plan.md`, `README.md` or `AGENTS.md`.

## 7. Agent guide tracked and current – PASS

- `git ls-files AGENTS.md` lists it, and `git check-ignore -v AGENTS.md` reports it is not ignored, so new worktrees receive it.
- It describes the TypeScript stack (`AGENTS.md:4`), has an "Agent roles and ownership" section (`AGENTS.md:26`) and a "Handoff protocol" section (`AGENTS.md:49`). It has no remaining reference to the Python prototype (`grep -i python|flask|wallet.py|pytest` finds nothing).

## Not checked

- Findings 4 and 5 (deferred) and the auditor report. Findings 1–3 and 6–7 were not run end to end beyond the one check under finding 1; the test suite result is the `npm run verify` output recorded with the commit.
- Whether `ownership.json` and the `AGENTS.md` table still match.
