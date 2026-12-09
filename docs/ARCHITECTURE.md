# A.U.D.I.T. architecture

A.U.D.I.T. is a local-first Windows application. The React client works against a loopback-only launcher. The launcher owns Windows identity, authorization, exclusive writer leases, protected local state, filesystem access, evidence publication, audit writes, and recovery.

## Layer boundaries

Dependencies point inward. The `app/` root holds only the route files (`page.tsx`, `layout.tsx`, `globals.css`); every other module lives in one of these folders:

- `app/lib`: small pure helpers with no app dependencies, such as filename, date, text, PDF text, and request utilities. A `lib` module imports only other `lib` modules and packages.
- `app/domain`: stable records and policy-neutral value types. No React, browser, network, or filesystem imports, and no imports from the layers below. It may use `lib`.
- `app/application`: use cases, migrations, runtime decoding, Sync checkpoints, provenance, and commit assembly. It may use domain records and `lib` helpers, but never React pages, components, hooks, or browser services.
- `app/infrastructure`: loopback contracts and filesystem-reference adapters. It validates launcher responses and other external contracts. It may depend on domain types, but not on application orchestration or presentation.
- `app/services`: the browser-side storage services the route uses (`storage-session.ts`, `system-storage.ts`, `evidence-storage.ts`), the Sync workflow (`sync-session.ts`, whose Sync run calls one function per stage, in this order: `sync-renames.ts` for filename normalization and Document Renamer renames, `sync-saar-preparation.ts` for reading and renaming SAARs, `sync-organization-moves.ts` for filing evidence by organization, `sync-collisions.ts` for collision review, `sync-identity.ts` for indexing evidence and users by identity, `sync-matching.ts` for matching evidence to existing users, `sync-new-users.ts` for proposing new users, and `sync-review-stage.ts` for opening Sync Review or saving a Sync with nothing to review; applying an approved Sync Review calls one function per stage, in this order: `sync-apply-discoveries.ts` for matched discoveries and collision resolutions, `sync-apply-moves.ts` for the Rework, compression and archive moves, `sync-apply-users.ts` for the user records they change, `sync-apply-provenance.ts` for the provenance check, `sync-apply-records.ts` for the verified user records, and, after saving, `sync-apply-remaining.ts` for what is left for Sync Review; and a scan reads the portable app's workspace in `sync-scan-portable.ts` or walks a mapped browser folder in `sync-scan-browser.ts`), the workspace and session lifecycle, user and system edits, reports and recovery, and the remaining operator actions (`workspace-session.ts`, `record-edits.ts`, `reports-recovery.ts`, `page-actions.ts`, which the page builds on each render from its current state; `workspace-session.ts` builds, from the same state, Read-Only and legacy workspace recovery in `workspace-recovery.ts`, manifest writes and workspace publication in `workspace-publication.ts`, log-off, inactivity disconnect and shutdown in `workspace-shutdown.ts`, and folder mapping in `workspace-map-folder.ts`; `record-edits.ts` builds the user record edits in `record-user-edits.ts`; and `reports-recovery.ts` builds backup listing, restore drills, restores and storage verification in `backup-recovery.ts`), the bodies of the page's longer effects (`page-effects.ts`, `mapped-workspace-restore.ts` for restoring the mapped workspace at startup, and `session-effects.ts` for activity tracking, the background save and the session change summary, which the page's effects call with what they use, while the effects and their dependency lists stay in the page), the User Directory's derived view (`directory-view.ts`: which users it lists, which filters apply, and which columns it shows; the filter, paging and column state is held by `useDirectoryState` and the view memoized by `useDirectoryView`, both in `app/hooks/useDirectoryState.ts`, which the page calls), and page helpers. They call the inner layers and may raise operator notifications, so inner layers never import them.
- `app/hooks`: React hooks shared by components.
- `app/components` and route files: operator interface and composition only. They may call the inner layers; inner layers never call them. Large infrequent panels are lazy-loaded. `PageModals.tsx` hosts the page's pop-up windows: it declares the lazy ones, preloads them when the browser is idle, and renders the open one, under its title, with what the page passes it.
- `portable-launcher`: the trusted Windows boundary. `Program.cs` handles loopback HTTP and session policy, and partial storage services handle durable storage. New storage capabilities belong in focused partial files instead of `PortableStorage.cs`.

These rules and the size ceilings are enforced by `tests/architecture-boundaries.test.ts`. Extract new behavior behind a typed, directly tested function or service before a large file reaches its ceiling.

## Authoritative flow

1. Shared data is pulled into the Windows-user-protected local workspace.
2. Sync discovers and validates local evidence, retaining a protected stage checkpoint and per-file journal.
3. Operator review changes the local manifest only after exact evidence provenance verification.
4. Session Commit publishes changed immutable evidence and changed organization shards, then commits the small catalog last.
5. Audit, backup, publication, and transaction journals make interrupted work recoverable.
6. Multiple Read-Only operators may use the same shared system concurrently. Full Access remains a single cross-computer writer: the next editor must acquire the native shared-file lease, verify the latest master, and rebase only non-conflicting protected local changes before editing. Same-record conflicts stop Full Access rather than applying a stale overwrite.
7. A legacy dirty workspace without a valid three-way-merge base enters a dedicated lease-protected recovery flow. Recovery exports a hash-verified local review package, archives the complete old workspace without deletion, initializes from the verified shared master, and records the action in the shared audit chain. Shared records and evidence are never mutated by the recovery operation.

## Security and trust boundaries

- The browser never receives arbitrary host paths or Windows credentials.
- The launcher binds to loopback. Every request is authenticated with the ephemeral session token, checked for allowed origin and access mode, and bounded by endpoint. A mutating request requires the exclusive Full Access lease, which is checked again after queueing.
- Every launcher response is untrusted until decoded by `app/infrastructure/runtime-decoders.ts` and `portable-contracts.ts`.
- Every persisted manifest is untrusted until decoded and migrated by `app/application/manifest-service.ts`.
- File paths, uploaded evidence, ZIP and PDF content, CSV cells, audit text, and Organization Status File imports are hostile inputs.
- Evidence inputs are bounded by endpoint, validated by signature and extension, and stored with SHA-256 provenance.
- Audit records are append-only, hash-chained, and anchored with Windows-user-protected signing material.
- Shared manifests carry a minimum-client version. Once a newer client commits that schema, older clients fail closed; deployments therefore update all operator copies together.

## Change rules

- Preserve strict TypeScript types and use typed runtime decoding at every external boundary.
- Do not add a dependency when a small pure function is sufficient.
- Do not change authentication, authorization, record schemas, or migration versions without explicit approval.
- Manifest changes require a versioned migration plus decoder tests.
- Add behavioral tests for success, rejection, boundary values, interruption, and recovery. A render-only or source-text assertion is not sufficient evidence for critical behavior. Source is formatted with Prettier (`pnpm format`), and `.editorconfig` sets the editor defaults for the other files; a source-text check uses `tests/code-match.ts`, so it holds whatever the layout.
- Real SAARs or operational PII never enter test fixtures; use the sanitized compatibility corpus under `tests/fixtures/saar`.
- Strict TypeScript, ESLint, Prettier, regression, property/fuzz, launcher integration, network-chaos, and Playwright gates are required. Run `pnpm verify:build`, the production build, the Playwright workflows, the launcher and network fault tests, and the dependency audit before release.
