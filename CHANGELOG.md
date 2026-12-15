# Changelog

All operator copies of A.U.D.I.T. must be upgraded together. Once a newer release saves a shared system, older releases refuse to open it.

## 1.6.0 (unreleased)

- **Group emails for organizations.** A system can record one to four group emails per organization in Organization Contacts. Users in that organization are no longer emailed directly; instead, A.U.D.I.T. prepares one Organization Notice (a PDF stored in Reports, an audit entry, and one Outlook draft to the group email). The database format moves to v12, so 1.5.0 cannot open a system saved by 1.6.0.
- **Contact Users** replaces the notifications window, with individual, organization, and all-users views and optional batching by organization.
- **Evidence requirements.** DOE and NNSA starting points in the requirement editor, and a per-system revalidation period for SAARs.
- **Speed.** Faster User Directory, audit log, Sync, Save, Sync Review, and trend chart; the first save of a new system no longer waits about 15 seconds.
- **Fixes.** Multi-word privileged SAAR names, the stored name shown live, files locked by another program, short reporting windows, a pending privilege change leaking into other User Record saves, and Outlook draft subject checks.
- Manual evidence uploads and receipts now go through the launcher's evidence router.
- **Interface fixes.** Contact Users opens on the evidence type with the most users to contact and shows a count beside each type. Add User holds its button with a reason when a SAAR cannot be read. Access Roles are checkboxes instead of a Ctrl+click list. Manage Systems has visible labels and says which field is missing. Column switches appear only for columns that can show. Dark Mode buttons and column switches have proper contrast. Escape from a menu returns focus to its button.
- **First-run setup.** A new workstation sees three numbered steps (add a system, map its folder, add users), each with its own button, in place of empty tiles and an empty chart. Unavailable buttons say why on hover, and Operator Directory and Recovery Center are shown only in the Windows app.
- **New look, step 1.** Design tokens for colour, type, spacing, corner radii and shadows. Segoe UI with even-width figures, nothing smaller than 12 px, warm paper background, one navy action colour (gold is no longer a button colour), flat sections with thin rules, and status colours shared by light and dark mode. Colour schemes still re-tint the navy.
- **App bar and Directory-first screen.** The tall banner is now a one-line app bar: the menus, the access badge, the User Guide link and a Session menu (map folder, commit, switch access, Dark Mode, Log Off, version). The system picker sits with Sync, Clean Up and Contact Users. The User Directory comes straight after the counts, with the system's rules (folded) and the trend chart below it. At 1280 by 720 the user table now starts about 840 px down instead of 1,600. Count tiles show colour only when they count someone.
- **Sections and dialogs.** Page sections are set off by thin rules instead of cards; the counts sit in one strip. In Add User and the User Record, the main button (and what is still needed) stays pinned at the bottom of the dialog. In windows under 900 px wide, the User Directory folds Account Status, Organization and Role into the user's cell so the evidence columns stay in view, and the table scrolls with the page. A SAAR now reads On File, and current evidence shows the date it falls due. CSV exports keep their old wording.
- **Status lines, trend and Recovery Center.** The storage line shows its times as one plain sentence ("Saved … · Backed up … · Never synced"), the change line uses plain words and is left out when there is nothing to report, the trend panel is one line until there are two weeks of history (always, for an Organization Status File), and Recovery Center moved into System Tools.
- **Recovery banner.** In the Windows app, when the launcher kept actions that did not finish, a banner under the status lines says how many and for which organizations, with an Open Recovery Center button. The check runs quietly when a folder is mapped, when the session starts and after each Sync.

## 1.5.0

Earlier releases are not recorded here.
