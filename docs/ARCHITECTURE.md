# A.U.D.I.T. architecture

A.U.D.I.T. is a local-first Windows application. The React client works against a loopback-only launcher. The launcher owns Windows identity, authorization, exclusive writer leases, protected local state, filesystem access, evidence publication, audit writes, and recovery.

## Layer boundaries

Dependencies point inward. The `app/` root holds only the route files (`page.tsx`, `layout.tsx`, `globals.css`); every other module lives in one of these folders:

- `app/lib`: small pure helpers with no app dependencies, such as filename, date, text, PDF text, and request utilities. A `lib` module imports only other `lib` modules and packages.
- `app/domain`: stable records and policy-neutral value types. No React, browser, network, or filesystem imports, and no imports from the layers below. It may use `lib`.
- `app/application`: use cases, migrations, runtime decoding, Sync checkpoints, provenance, and commit assembly. It may use domain records and `lib` helpers, but never React pages, components, hooks, or browser services.
- `app/infrastructure`: loopback contracts and filesystem-reference adapters. It validates launcher responses and other external contracts. It may depend on domain types, but not on application orchestration or presentation.
- `app/services`: the browser-side storage services the route uses (`storage-session.ts`, `system-storage.ts`, `evidence-storage.ts`), page helpers, and the workflows the page builds on each render from its current state: choosing and switching the access mode (`access-mode-session.ts`, which also opens Organization Status Files), Outlook notification drafts (`notification-drafts.ts`), saving and publishing the workspace (`workspace-publication.ts`: the local database and backup write, recognition aliases, and shared publication), Sync (`sync-session.ts`, which runs the scan in `sync-scan.ts` and the steps split out of it in order: filename normalization (`sync-filename-normalization.ts`), content-based renames (`sync-content-renames.ts`), SAAR preparation and the SAAR form check (`sync-saar-preparation.ts`, `sync-saar-classification.ts`), Rework promotion (`sync-rework-promotion.ts`), collisions (`sync-collision-review.ts`), identity grouping (`sync-identity-groups.ts`), matching existing users (`sync-evidence-matching.ts`), proposed new users (`sync-new-users.ts`), and archive and duplicate candidates (`sync-archive-candidates.ts`, `sync-duplicate-candidates.ts`); when a review is applied, the chosen collisions (`sync-apply-collisions.ts`), the approved Rework, compression and archive moves (`sync-apply-moves.ts`), the record changes (`sync-apply-records.ts`), and the provenance check (`sync-apply-verification.ts`). A step that changes a Sync variable returns its final value for the workflow to assign back; each step takes what it reads as one typed input, with shared shapes in `sync-phase-types.ts`), the storage maintenance tools (`storage-maintenance-session.ts`: backup restore, the restore drill, storage verification, the audit log, the Operator Directory, and the audit receipt), the reconciliation check (`reconciliation-session.ts`), the operator session (`session-lifecycle.ts`: Commit Session, Log Off, ending a blocked session, and reconnecting), shutdown and inactivity disconnect (`session-shutdown.ts`, which also runs queued evidence moves before a final publication), user records (`user-record-session.ts`: saving, editing, and deleting users, and opening their evidence), information systems (`system-record-session.ts`: selecting, editing, and deleting them), Map Folder (`folder-mapping.ts`), the User Directory's derived view (`directory-view.ts`: the filters the selected system can apply, the users it lists, and its evidence columns), and Read-Only and legacy workspace recovery (`storage-recovery-session.ts`, which also loads a verified shared database). `startup-restore.ts` restores the saved folder mapping once after hydration, `lease-watch.ts` renews the Full Access lease and ends idle sessions, `background-save.ts` saves the leased system after edits, and `session-change-watch.ts` checks for uncommitted changes for the session change indicator; the page's effects call them, so the effects keep their order. `page-context.ts` types what these workflows take from the page. They call the inner layers and may raise operator notifications, so inner layers never import them.
- `app/hooks`: React hooks shared by components. `useDirectoryState.ts` keeps the User Directory's filter, paging and column choices and their saved preferences, and derives its view.
- `app/components` and route files: operator interface and composition only. `PageModals.tsx` hosts the page's open pop-up window and lazy-loads each one. `UserDirectory.tsx` is the User Directory section. They may call the inner layers; inner layers never call them. Large infrequent panels are lazy-loaded.
- `portable-launcher`: the trusted Windows boundary. `Program.cs` handles loopback HTTP and session policy, and partial storage services handle durable storage. `PortableStorage.cs` keeps the class's state, mapping, manifests, publication, and backups; its other areas are partial files: the scan, Sync journal and Sync index (`PortableSyncIndex.cs`), evidence operations (`PortableEvidenceOperations.cs`), the audit log (`PortableAuditLog.cs`), leases (`PortableLeases.cs`), snapshots and database validation (`PortableDatabaseSnapshots.cs`), the published-evidence catalog (`PortablePublishedEvidence.cs`), the protected local workspace (`PortableLocalWorkspace.cs`), storage transactions (`PortableTransactions.cs`), path rules (`PortablePaths.cs`), directory enumeration (`PortableDirectoryEnumeration.cs`), and file validation and atomic writes (`PortableFileValidation.cs`). Both `build-portable.ps1` and `Test-PortableStorage.ps1` list every partial file. New storage capabilities belong in focused partial files instead of `PortableStorage.cs`.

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
