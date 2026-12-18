# VS Code Chat Session Harnesses: Storage & Management Reference

Visual Studio Code manages chat sessions using two distinct harnesses. Because their storage locations, database schemas, and caching layers differ completely, operations must handle each harness independently without cross-contamination.

---

## 1. Local Harness (`vscode-chat-session://local/...`)

Used by the built-in VS Code Copilot Chat panel when running in Local mode.

### Storage Locations
All Local harness data for a folder is scoped to its workspace storage directory:
`%APPDATA%\Code\User\workspaceStorage\<workspace-hash>\`

1. **`workspace.json`**
   - Maps the `<workspace-hash>` directory to a folder URI, e.g.:
     ```json
     { "folder": "file:///c%3A/Source/IAG/recover-workflows" }
     ```
2. **`chatSessions\<sessionId>.json` or `.jsonl`**
   - Full conversation transcript and metadata for each local session.
3. **`chatEditingSessions\<sessionId>\`** *(optional)*
   - Working-set / edit tracking state associated with the session.
4. **`state.vscdb`** *(SQLite `ItemTable`)*
   - `chat.ChatSessionStore.index`: JSON `{ version: 1, entries: { [sessionId]: { sessionId, title, lastMessageDate, timing, ... } } }`
   - `agentSessions.model.cache`: JSON array of objects with `resource: "vscode-chat-session://local/<base64(sessionId)>"`
   - `agentSessions.state.cache`: JSON array of objects with `resource: "vscode-chat-session://local/<base64(sessionId)>"`

### Deletion & Restoration Behavior
- Deleting only `chatSessions\<id>.json*` leaves stale entries in `state.vscdb`, causing deleted sessions to remain visible in the VS Code UI (unable to open).
- Clean deletion removes the files **and** prunes the corresponding `sessionId` / base64 resource from `chat.ChatSessionStore.index`, `agentSessions.model.cache`, and `agentSessions.state.cache`.
- **Important:** VS Code's main process caches `state.vscdb` in memory while any VS Code window is open. Close all VS Code windows before modifying `state.vscdb` so VS Code does not overwrite the changes on exit.

---

## 2. Copilot Harness (`ahp-session:/<uuid>` / `copilotcli:/<uuid>`)

Used by the VS Code Agent Host / Copilot CLI harness (`agent-host-copilotcli`).

### Storage Locations
1. **`%APPDATA%\Code\User\globalStorage\agent-host.db`** *(SQLite)*
   - Primary registry and state store for Agent Host sessions:
     - `sessions`, `sessions_v2` (contains `payload` with `data.workingDirectories` and `data.summary`)
     - `session_chat_catalogs`, `session_chats`, `chats_v2` (contains `provider_data.sdkSessionId` and `metadata.data.summary`)
     - `session_state`, `session_state_values` (contains `copilot.project.uri`, `copilot.customizationDirectory`)
     - `session_folder_state`, `session_chat_state`, `chat_row_mirror`, `worktree_co_owners`, `metadata`
2. **`%APPDATA%\Code\agentSessionData\<uuid>*`**
   - Per-session and per-nested-chat directories (`attachments`, `session.db`, etc.).
3. **`%USERPROFILE%\.copilot\session-state\<uuid>\`**
   - Copilot CLI SDK session state (`workspace.yaml`, `events.jsonl`, `checkpoints/`, `files/`, `session.db`).
4. **`%USERPROFILE%\.copilot\session-store.db`** *(SQLite)*
   - Local cross-session index (`sessions`, `turns`, `checkpoints`, `session_files`, `session_refs`, `assistant_usage_events`, `dynamic_context_items`).
5. **`%APPDATA%\Code\User\globalStorage\state.vscdb`** *(SQLite `ItemTable`)*
   - `localAgentHost.cachedSessions.v5`: Cached UI list of Agent Host sessions (`session: "ahp-session:/<uuid>"`).

### Deletion & Restoration Behavior
- Deleting a Copilot harness session removes its rows from `agent-host.db` and `session-store.db` (inside transactions), deletes its `agentSessionData` and `.copilot\session-state` directories, and prunes its entry from `localAgentHost.cachedSessions.v5`.
- Because all DB rows and directories are snapshotted into `db-records.json` and the backup folder with SHA-256 verification, restoration re-inserts the exact rows and restores the directories without affecting any other sessions or the Local harness.

---

## 3. Key Differences & Cross-Harness Isolation

| Aspect | Local Harness | Copilot Harness |
| :--- | :--- | :--- |
| **Folder Mapping** | `workspaceStorage\<hash>\workspace.json` | `sessions_v2.payload`, `session_state_values`, `workspace.yaml`, `session-store.db` |
| **Session ID Format** | `<uuid>` (base64-encoded in `agentSessions.*.cache`) | `copilotcli:/<uuid>` / `ahp-session:/<uuid>` + optional `sdkSessionId` |
| **Title Storage** | `chat.ChatSessionStore.index` / `.jsonl` | `chats_v2.metadata` / `sessions_v2.payload` / `workspace.yaml` |
| **UI Cache** | Workspace `state.vscdb` | Global `state.vscdb` (`localAgentHost.cachedSessions.v5`) |
| **Cross-Harness Impact** | Never touches `agent-host.db`, `agentSessionData`, or `.copilot` | Never touches `workspaceStorage\<hash>\chatSessions` or workspace `state.vscdb` |
