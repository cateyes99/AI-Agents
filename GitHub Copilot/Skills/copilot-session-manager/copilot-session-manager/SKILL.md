---
name: copilot-session-manager
description: 'Manage, preview, back up, selectively delete, verify, and restore GitHub Copilot chat sessions for a specific folder across both the Copilot harness and Local harness in VS Code. Use when: deleting all or selected chat sessions for a folder, previewing/dry-running session cleanup, restoring deleted sessions from backup, or cleaning up session backups.'
argument-hint: '<folder-path> [--harness auto|copilot|local|both] [--all | --exact <name> | --contains <str> | --starts-with <str> | --ends-with <str> | --regex <pattern>] [--dry-run]'
user-invocable: true
disable-model-invocation: false
---

# GitHub Copilot Chat Session Manager

Safely discover, preview, back up, selectively delete, verify, and restore GitHub Copilot chat sessions scoped to a specific workspace folder across **both** VS Code harnesses:
- **Copilot harness** (`ahp-session` / `copilotcli` / `agent-host.db` + `agentSessionData` + `.copilot/session-state`)
- **Local harness** (`vscode-chat-session://local/...` in `workspaceStorage/<hash>/chatSessions` + `state.vscdb`)

See [references/harnesses.md](./references/harnesses.md) for storage layout and harness isolation details.

---

## When Invoked Without Arguments

If the user invokes this Skill without a target folder or specific action, **display the full usage guide below** (do not run any destructive commands):

1. **Supported Actions:**
   - **List / Preview (Dry-Run):** Inspect sessions for a folder without modifying anything.
   - **Delete (All or Selective):** Back up, delete, and verify removal of matching sessions after explicit user confirmation.
   - **Restore:** Recover deleted sessions (files + database metadata + UI index) from a verified backup.
   - **List Backups / Cleanup:** Inspect retained backups or remove a specific backup after explicit user confirmation.

2. **Supported Matching Methods (all repeatable with OR logic):**
   - `--all` — Match all sessions for the specified folder.
   - `--exact "<title>"` — Exact title match (repeatable).
   - `--contains "<text>"` — Substring match (titles containing `<text>`, repeatable).
   - `--starts-with "<text>"` — Prefix match (titles starting with `<text>`, repeatable).
   - `--ends-with "<text>"` — Suffix match (titles ending with `<text>`, repeatable).
   - `--regex "<pattern>"` (with optional `--regex-flags "i"`) — Regular expression match (repeatable).

3. **Harness Selection (`--harness`):**
   - `auto` *(default)* — Automatically detects sessions in Copilot harness, Local harness, or both, and displays the detected harness for each session.
   - `copilot` — Target Copilot harness only.
   - `local` — Target Local harness only.
   - `both` — Target both harnesses.

4. **Practical Examples:**
   - **Delete all sessions for a folder (`harness=auto`):**
     `node <skill-dir>/scripts/session-manager.mjs --action preview --folder "C:\Source\IAG\recover-workflows" --all`
   - **Delete all sessions using Copilot harness only:**
     `node <skill-dir>/scripts/session-manager.mjs --action preview --folder "C:\Source\IAG\recover-workflows" --harness copilot --all`
   - **Delete all sessions using Local harness only:**
     `node <skill-dir>/scripts/session-manager.mjs --action preview --folder "C:\Source\IAG\recover-workflows" --harness local --all`
   - **Delete by exact name(s):**
     `--exact "Fix auth bug" --exact "Refactor API"`
   - **Delete sessions containing a string across both harnesses:**
     `--harness both --contains "debug"`
   - **Preview sessions starting with a prefix (`harness=auto`):**
     `--harness auto --starts-with "test" --dry-run`
   - **Delete sessions ending with a suffix:**
     `--ends-with "(draft)"`
   - **Delete sessions matching a regular expression:**
     `--regex "^GUA-\d+" --regex-flags "i"`
   - **Restore sessions from a backup:**
     `node <skill-dir>/scripts/session-manager.mjs --action restore --backup "<backup-dir>"`
   - **Remove a backup after explicit confirmation:**
     `node <skill-dir>/scripts/session-manager.mjs --action cleanup --backup "<backup-dir>" --confirm`

5. **Prerequisites & Limitations:**
   - Requires Node.js (v22.5+ with built-in `node:sqlite`).
   - **Close all VS Code windows** before running `delete` or `restore` so VS Code's in-memory cache does not overwrite `state.vscdb` or `agent-host.db` on exit.
   - Never deletes the currently active session if its ID is passed via `--exclude-session`.
   - Backups are stored in `%USERPROFILE%\.copilot\session-backups\` and are **never** automatically deleted.

---

## Mandatory 9-Step Workflow

Follow this exact sequence for every deletion request:

### 1. Select & Discover (Read-Only)
Run [scripts/session-manager.mjs](./scripts/session-manager.mjs) with `--action preview` (or `--dry-run`) and `--json`:
```powershell
node "<skill-dir>\scripts\session-manager.mjs" --action preview --folder "<folder>" --harness "<auto|copilot|local|both>" [matching-flags] --json
```
- Always pass `--exclude-session <current-session-id>` if running inside an active Copilot session.
- If the folder has no matching sessions, report that clearly and stop.
- If `harness=auto` detects sessions or ambiguity that needs user clarification, show the resolved harness (`copilot`, `local`, or `both`) before proceeding.

### 2. Preview
Display a clear table/list of all matched sessions showing:
- **Harness** (`copilot` or `local`)
- **Session ID**
- **Title / Name**
- **Last Modified**
- **Resolved Harness Selection** (`copilot`, `local`, or `both`)

If the user only asked for a preview / dry-run, **stop here**.

### 3. Confirm
Ask the user for **explicit confirmation** (using `ask_user`) before deleting anything. Never proceed with deletion without explicit approval.

### 4. Back Up & Verify (Mandatory)
Ensure VS Code windows are closed (unless the user explicitly instructs otherwise). Run `--action delete --confirm`:
```powershell
node "<skill-dir>\scripts\session-manager.mjs" --action delete --folder "<folder>" --harness "<resolved-harness>" [matching-flags] --exclude-session "<current-id>" --confirm --json
```
The script automatically:
- Creates a timestamped backup in `%USERPROFILE%\.copilot\session-backups\<timestamp>_<folder>_<harness>\` with `manifest.json`, session files, editing sessions, and `db-records.json`.
- Computes and verifies SHA-256 checksums and record counts before touching any original data.
- **Aborts immediately** if backup creation or verification fails.

### 5. Delete
Deletes only the matched sessions in the selected harness(es):
- **Local harness:** Removes `chatSessions/<id>.json*`, `chatEditingSessions/<id>`, and prunes `state.vscdb` (`chat.ChatSessionStore.index`, `agentSessions.model.cache`, `agentSessions.state.cache`).
- **Copilot harness:** Removes rows from `agent-host.db` and `session-store.db` transactionally, removes `agentSessionData/<id>*` and `.copilot/session-state/<id>`, and prunes `localAgentHost.cachedSessions.v5`.

### 6. Verify Post-Deletion
The script independently re-queries storage after deletion to confirm:
- All targeted sessions are gone.
- Unrelated sessions (in the same folder and other folders/harnesses) remain intact.
- If any discrepancy is found, it marks verification as **FAILED** and preserves the backup.

### 7. Report
Report:
- Each session's deletion status (`DELETED` or `FAILED` with error).
- Post-deletion verification result (`PASSED` or `FAILED` with discrepancies).
- Exact backup location (retained for safety).

### 8. Restore (Optional)
If the user wants to undo the deletion, run:
```powershell
node "<skill-dir>\scripts\session-manager.mjs" --action restore --backup "<backup-dir>" --json
```

### 9. Clean Up (Explicit Confirmation Only)
- **Never** automatically delete the backup after deletion.
- Once the user confirms the deletion results are satisfactory, offer to remove the backup.
- Ask for explicit confirmation identifying the exact `<backup-dir>` path, then run:
```powershell
node "<skill-dir>\scripts\session-manager.mjs" --action cleanup --backup "<backup-dir>" --confirm --json
```

---

## Hard Safety Rules

1. **Never** delete sessions without explicit user confirmation.
2. **Never** proceed with deletion if backup creation or verification fails.
3. **Never** delete backups automatically or without explicit user confirmation.
4. **Never** silently fall back from one harness to another if the selected harness has no sessions or is unsupported.
5. **Never** modify sessions belonging to the unselected harness or unrelated folders.
6. **Preserve** the backup whenever deletion or post-deletion verification fails.
