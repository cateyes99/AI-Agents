#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// ---------------------------------------------------------------------------
// Path & URI utilities
// ---------------------------------------------------------------------------

export function normalizeFolderPath(input) {
  if (!input || typeof input !== 'string') return '';
  let s = input.trim();
  if (s.startsWith('file://')) {
    try {
      const u = new URL(s);
      s = decodeURIComponent(u.pathname);
      if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(s)) {
        s = s.slice(1);
      }
    } catch {
      s = s.replace(/^file:\/\/\/?/, '');
      s = decodeURIComponent(s);
    }
  }
  s = s.replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') {
    s = s.toLowerCase();
  }
  return s;
}

function slugifyFolder(folderPath) {
  const norm = normalizeFolderPath(folderPath);
  const base = norm.split('/').filter(Boolean).pop() || 'workspace';
  return base.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 48);
}

function extractUuidFromUri(uri) {
  if (!uri) return null;
  const idx = uri.indexOf(':/');
  return idx >= 0 ? uri.slice(idx + 2) : uri;
}

function decodeBase64Safely(b64) {
  try {
    return Buffer.from(b64, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

function encodeBase64(str) {
  return Buffer.from(str, 'utf8').toString('base64');
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function copyDirRecursive(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.cpSync(src, dst, { recursive: true, force: true });
}

function removePathRecursive(target) {
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// Environment & VS Code process detection
// ---------------------------------------------------------------------------

export function resolveStorageRoots(opts = {}) {
  const home = opts.homeDir || os.homedir();
  const appData = opts.appDataDir || process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const codeDataDir = opts.codeDataDir || path.join(appData, 'Code');
  const codeUserDir = opts.codeUserDir || path.join(codeDataDir, 'User');
  const copilotHome = opts.copilotHome || path.join(home, '.copilot');
  const backupRoot = opts.backupRoot || path.join(copilotHome, 'session-backups');
  return {
    home,
    codeDataDir,
    codeUserDir,
    workspaceStorageDir: path.join(codeUserDir, 'workspaceStorage'),
    globalStorageDir: path.join(codeUserDir, 'globalStorage'),
    globalStateDb: path.join(codeUserDir, 'globalStorage', 'state.vscdb'),
    agentHostDb: path.join(codeUserDir, 'globalStorage', 'agent-host.db'),
    agentSessionDataDir: path.join(codeDataDir, 'agentSessionData'),
    copilotHome,
    copilotSessionStateDir: path.join(copilotHome, 'session-state'),
    copilotSessionStoreDb: path.join(copilotHome, 'session-store.db'),
    backupRoot,
  };
}

export function isVsCodeRunning() {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Code.exe', '/NH'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return out.toLowerCase().includes('code.exe');
    }
    const out = execFileSync('pgrep', ['-x', 'code'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Name matching
// ---------------------------------------------------------------------------

function toList(val) {
  if (Array.isArray(val)) return val.filter((v) => v !== null && v !== undefined && v !== '');
  if (val !== null && val !== undefined && val !== '') return [val];
  return [];
}

export function compileMatcher(matchOpts = {}) {
  const exact = toList(matchOpts.exact);
  const contains = toList(matchOpts.contains);
  const startsWith = toList(matchOpts.startsWith);
  const endsWith = toList(matchOpts.endsWith);
  const regexPatterns = toList(matchOpts.regex);
  const regexFlags = matchOpts.regexFlags ?? '';

  const regexes = regexPatterns.map((pattern) => {
    try {
      return new RegExp(pattern, regexFlags);
    } catch (err) {
      throw new Error(`Invalid regular expression "${pattern}": ${err.message}`);
    }
  });

  const hasFilter = Boolean(
    exact.length > 0 ||
      contains.length > 0 ||
      startsWith.length > 0 ||
      endsWith.length > 0 ||
      regexes.length > 0
  );

  return {
    hasFilter,
    matches(title) {
      if (!hasFilter) return true;
      const name = title ?? '';
      if (exact.some((v) => name === v)) return true;
      if (contains.some((v) => name.includes(v))) return true;
      if (startsWith.some((v) => name.startsWith(v))) return true;
      if (endsWith.some((v) => name.endsWith(v))) return true;
      if (regexes.some((r) => { r.lastIndex = 0; return r.test(name); })) return true;
      return false;
    },
    describe() {
      if (!hasFilter) return 'all sessions';
      const parts = [];
      if (exact.length > 0) parts.push(`exact=${JSON.stringify(exact)}`);
      if (contains.length > 0) parts.push(`contains=${JSON.stringify(contains)}`);
      if (startsWith.length > 0) parts.push(`startsWith=${JSON.stringify(startsWith)}`);
      if (endsWith.length > 0) parts.push(`endsWith=${JSON.stringify(endsWith)}`);
      if (regexPatterns.length > 0) {
        parts.push(`regex=${regexPatterns.map((p) => `/${p}/${regexFlags}`).join(' OR ')}`);
      }
      return parts.join(' OR ');
    },
  };
}

// ---------------------------------------------------------------------------
// Local harness discovery
// ---------------------------------------------------------------------------

function readLocalSessionTitleFromFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (filePath.endsWith('.jsonl')) {
      const firstLine = raw.split(/\r?\n/)[0];
      if (!firstLine) return null;
      const parsed = JSON.parse(firstLine);
      return parsed?.v?.customTitle || parsed?.v?.title || parsed?.customTitle || parsed?.title || null;
    }
    const parsed = JSON.parse(raw);
    return parsed?.customTitle || parsed?.title || null;
  } catch {
    return null;
  }
}

export function discoverLocalSessions(roots, targetFolderNorm) {
  const results = [];
  if (!fs.existsSync(roots.workspaceStorageDir)) {
    return { sessions: results, storageDirs: [] };
  }

  const matchedStorageDirs = [];
  for (const entry of fs.readdirSync(roots.workspaceStorageDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const wsDir = path.join(roots.workspaceStorageDir, entry.name);
    const wsJsonPath = path.join(wsDir, 'workspace.json');
    if (!fs.existsSync(wsJsonPath)) continue;

    let wsJson;
    try {
      wsJson = JSON.parse(fs.readFileSync(wsJsonPath, 'utf8'));
    } catch {
      continue;
    }

    const folderNorm = normalizeFolderPath(wsJson.folder || '');
    if (!folderNorm || folderNorm !== targetFolderNorm) continue;

    matchedStorageDirs.push(wsDir);
    const chatSessionsDir = path.join(wsDir, 'chatSessions');
    const chatEditingDir = path.join(wsDir, 'chatEditingSessions');
    const stateDbPath = path.join(wsDir, 'state.vscdb');

    let indexEntries = {};
    let modelCache = [];
    let stateCache = [];

    if (fs.existsSync(stateDbPath)) {
      const db = new DatabaseSync(stateDbPath, { readOnly: true });
      try {
        const idxRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'chat.ChatSessionStore.index'").get();
        if (idxRow?.value) {
          indexEntries = JSON.parse(idxRow.value)?.entries || {};
        }
        const mRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'agentSessions.model.cache'").get();
        if (mRow?.value) {
          modelCache = JSON.parse(mRow.value) || [];
        }
        const sRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'agentSessions.state.cache'").get();
        if (sRow?.value) {
          stateCache = JSON.parse(sRow.value) || [];
        }
      } finally {
        db.close();
      }
    }

    const fileMap = new Map();
    if (fs.existsSync(chatSessionsDir)) {
      for (const f of fs.readdirSync(chatSessionsDir)) {
        const id = f.replace(/\.(jsonl?|json)$/i, '');
        fileMap.set(id, path.join(chatSessionsDir, f));
      }
    }

    const allIds = new Set([...Object.keys(indexEntries), ...fileMap.keys()]);
    for (const id of allIds) {
      // Skip Agent Host / Copilot harness pointer entries stored in workspace index
      if (id.startsWith('agent-host-')) continue;
      const idx = indexEntries[id] || null;
      const sessionFile = fileMap.get(id) || null;
      const editingPath = path.join(chatEditingDir, id);
      const hasEditingDir = fs.existsSync(editingPath);

      const expectedResource = `vscode-chat-session://local/${encodeBase64(id)}`;
      const modelEntry = modelCache.find((x) => x.resource === expectedResource) || null;
      const stateEntry = stateCache.find((x) => x.resource === expectedResource) || null;

      const title =
        idx?.title ||
        modelEntry?.label ||
        (sessionFile ? readLocalSessionTitleFromFile(sessionFile) : null) ||
        'Untitled';

      const modifiedAt = idx?.lastMessageDate
        ? new Date(idx.lastMessageDate).toISOString()
        : sessionFile && fs.existsSync(sessionFile)
          ? fs.statSync(sessionFile).mtime.toISOString()
          : null;

      results.push({
        harness: 'local',
        id,
        title,
        folder: targetFolderNorm,
        modifiedAt,
        workspaceHash: entry.name,
        workspaceStorageDir: wsDir,
        stateDbPath,
        sessionFile,
        editingDir: hasEditingDir ? editingPath : null,
        hasIndexEntry: Boolean(idx),
        hasModelCacheEntry: Boolean(modelEntry),
        hasStateCacheEntry: Boolean(stateEntry),
      });
    }
  }

  return { sessions: results, storageDirs: matchedStorageDirs };
}

// ---------------------------------------------------------------------------
// Copilot harness discovery
// ---------------------------------------------------------------------------

function parseSimpleYaml(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([a-zA-Z0-9_]+):\s*(.*)$/.exec(line);
    if (m) {
      out[m[1]] = m[2].trim();
    }
  }
  return out;
}

export function discoverCopilotSessions(roots, targetFolderNorm) {
  const sessionsById = new Map();

  // 1. Inspect agent-host.db (primary VS Code Copilot harness store)
  if (fs.existsSync(roots.agentHostDb)) {
    const db = new DatabaseSync(roots.agentHostDb, { readOnly: true });
    try {
      const allSessions = db.prepare('SELECT session_uri, provider, start_time, modified_time FROM sessions').all();
      for (const s of allSessions) {
        const sessionUri = s.session_uri;
        const uuid = extractUuidFromUri(sessionUri);
        const s2 = db.prepare('SELECT payload FROM sessions_v2 WHERE session_uri = ?').get(sessionUri);
        const stateVals = db.prepare('SELECT key, value FROM session_state_values WHERE session_uri = ?').all(sessionUri);
        const chats = db.prepare('SELECT chat_uri, provider_data, working_directories, metadata FROM chats_v2 WHERE owner_session_uri = ?').all(sessionUri);

        const folderCandidates = new Set();
        let title = null;

        if (s2?.payload) {
          try {
            const p = JSON.parse(s2.payload);
            const data = p?.data || p;
            if (Array.isArray(data?.workingDirectories)) {
              for (const wd of data.workingDirectories) {
                folderCandidates.add(normalizeFolderPath(typeof wd === 'string' ? wd : wd?.uri || wd?.path || ''));
              }
            }
            if (data?.summary) title = data.summary;
          } catch {
            // ignore malformed payload
          }
        }

        for (const sv of stateVals) {
          if (sv.key === 'copilot.project.uri' || sv.key === 'copilot.customizationDirectory') {
            if (sv.value) folderCandidates.add(normalizeFolderPath(sv.value));
          }
        }

        const sdkSessionIds = new Set();
        for (const c of chats) {
          if (c.working_directories) {
            try {
              const wds = JSON.parse(c.working_directories);
              if (Array.isArray(wds)) {
                for (const wd of wds) {
                  folderCandidates.add(normalizeFolderPath(typeof wd === 'string' ? wd : wd?.uri || wd?.path || ''));
                }
              }
            } catch {
              // ignore
            }
          }
          if (!title && c.metadata) {
            try {
              const m = JSON.parse(c.metadata);
              title = m?.data?.summary || m?.summary || null;
            } catch {
              // ignore
            }
          }
          if (c.provider_data) {
            try {
              const pd = JSON.parse(c.provider_data);
              if (pd?.sdkSessionId) sdkSessionIds.add(pd.sdkSessionId);
            } catch {
              // ignore
            }
          }
        }

        if (folderCandidates.has(targetFolderNorm)) {
          const modifiedMs = s.modified_time || s.start_time || 0;
          sessionsById.set(uuid, {
            harness: 'copilot',
            id: uuid,
            sessionUri,
            provider: s.provider,
            title: title || 'Untitled',
            folder: targetFolderNorm,
            modifiedAt: modifiedMs ? new Date(modifiedMs).toISOString() : null,
            inAgentHostDb: true,
            sdkSessionIds: [...sdkSessionIds],
            inSessionStoreDb: false,
            sessionStateDirs: [],
            agentSessionDataDirs: [],
          });
        }
      }
    } finally {
      db.close();
    }
  }

  // 2. Inspect .copilot/session-store.db (Copilot CLI / SDK local store)
  if (fs.existsSync(roots.copilotSessionStoreDb)) {
    const db = new DatabaseSync(roots.copilotSessionStoreDb, { readOnly: true });
    try {
      const rows = db.prepare('SELECT id, cwd, summary, created_at, updated_at FROM sessions').all();
      for (const r of rows) {
        if (normalizeFolderPath(r.cwd) !== targetFolderNorm) continue;
        const existing = sessionsById.get(r.id);
        if (existing) {
          existing.inSessionStoreDb = true;
          if (existing.title === 'Untitled' && r.summary) existing.title = r.summary;
        } else {
          // Also check if this id is an sdkSessionId of an existing agent-host session
          let linked = null;
          for (const item of sessionsById.values()) {
            if (item.sdkSessionIds.includes(r.id)) {
              linked = item;
              break;
            }
          }
          if (linked) {
            linked.inSessionStoreDb = true;
          } else {
            sessionsById.set(r.id, {
              harness: 'copilot',
              id: r.id,
              sessionUri: `copilotcli:/${r.id}`,
              provider: 'copilotcli',
              title: r.summary || 'Untitled',
              folder: targetFolderNorm,
              modifiedAt: r.updated_at || r.created_at || null,
              inAgentHostDb: false,
              sdkSessionIds: [r.id],
              inSessionStoreDb: true,
              sessionStateDirs: [],
              agentSessionDataDirs: [],
            });
          }
        }
      }
    } finally {
      db.close();
    }
  }

  // 3. Inspect .copilot/session-state/<id>/workspace.yaml
  if (fs.existsSync(roots.copilotSessionStateDir)) {
    for (const entry of fs.readdirSync(roots.copilotSessionStateDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dirPath = path.join(roots.copilotSessionStateDir, entry.name);
      const wsYaml = path.join(dirPath, 'workspace.yaml');
      if (fs.existsSync(wsYaml)) {
        const meta = parseSimpleYaml(fs.readFileSync(wsYaml, 'utf8'));
        const cwdNorm = normalizeFolderPath(meta.cwd || '');
        const gitRootNorm = normalizeFolderPath(meta.git_root || '');
        if (cwdNorm === targetFolderNorm || gitRootNorm === targetFolderNorm) {
          const id = meta.id || entry.name;
          let target = sessionsById.get(id);
          if (!target) {
            for (const item of sessionsById.values()) {
              if (item.sdkSessionIds.includes(id)) {
                target = item;
                break;
              }
            }
          }
          if (target) {
            if (!target.sessionStateDirs.includes(dirPath)) {
              target.sessionStateDirs.push(dirPath);
            }
            if (target.title === 'Untitled' && meta.name) target.title = meta.name;
          } else {
            sessionsById.set(id, {
              harness: 'copilot',
              id,
              sessionUri: `copilotcli:/${id}`,
              provider: 'copilotcli',
              title: meta.name || 'Untitled',
              folder: targetFolderNorm,
              modifiedAt: meta.updated_at || meta.created_at || null,
              inAgentHostDb: false,
              sdkSessionIds: [id],
              inSessionStoreDb: false,
              sessionStateDirs: [dirPath],
              agentSessionDataDirs: [],
            });
          }
        }
      }
    }
  }

  // 4. Attach any matching session-state or agentSessionData directories for discovered sessions
  const asdEntries = fs.existsSync(roots.agentSessionDataDir)
    ? fs.readdirSync(roots.agentSessionDataDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
    : [];

  for (const s of sessionsById.values()) {
    const candidateIds = new Set([s.id, ...s.sdkSessionIds]);
    for (const cid of candidateIds) {
      const ssPath = path.join(roots.copilotSessionStateDir, cid);
      if (fs.existsSync(ssPath) && !s.sessionStateDirs.includes(ssPath)) {
        s.sessionStateDirs.push(ssPath);
      }
      for (const asdName of asdEntries) {
        if (asdName === cid || asdName.startsWith(`${cid}-`)) {
          const full = path.join(roots.agentSessionDataDir, asdName);
          if (!s.agentSessionDataDirs.includes(full)) {
            s.agentSessionDataDirs.push(full);
          }
        }
      }
    }
  }

  return { sessions: [...sessionsById.values()] };
}

// ---------------------------------------------------------------------------
// Unified discovery & harness resolution
// ---------------------------------------------------------------------------

export function discoverSessions(roots, folderPath, harnessOpt = 'auto') {
  const validHarnesses = new Set(['auto', 'copilot', 'local', 'both']);
  if (!validHarnesses.has(harnessOpt)) {
    throw new Error(`Invalid harness "${harnessOpt}". Expected one of: auto, copilot, local, both.`);
  }

  const targetFolderNorm = normalizeFolderPath(folderPath);
  if (!targetFolderNorm) {
    throw new Error('Folder path is required.');
  }

  const localResult =
    harnessOpt === 'copilot'
      ? { sessions: [], storageDirs: [] }
      : discoverLocalSessions(roots, targetFolderNorm);

  const copilotResult =
    harnessOpt === 'local'
      ? { sessions: [] }
      : discoverCopilotSessions(roots, targetFolderNorm);

  let resolvedHarness = harnessOpt;
  if (harnessOpt === 'auto') {
    const hasLocal = localResult.sessions.length > 0;
    const hasCopilot = copilotResult.sessions.length > 0;
    if (hasLocal && hasCopilot) resolvedHarness = 'both';
    else if (hasCopilot) resolvedHarness = 'copilot';
    else if (hasLocal) resolvedHarness = 'local';
    else resolvedHarness = 'none';
  }

  return {
    folder: folderPath,
    normalizedFolder: targetFolderNorm,
    requestedHarness: harnessOpt,
    resolvedHarness,
    localSessions: localResult.sessions,
    copilotSessions: copilotResult.sessions,
    allSessions: [...copilotResult.sessions, ...localResult.sessions],
  };
}

// ---------------------------------------------------------------------------
// Backup creation & verification
// ---------------------------------------------------------------------------

export function createAndVerifyBackup(roots, selection, folderPath) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const slug = slugifyFolder(folderPath);
  const backupId = `${timestamp}_${slug}_${selection.resolvedHarness}`;
  const backupDir = path.join(roots.backupRoot, backupId);

  if (fs.existsSync(backupDir)) {
    throw new Error(`Backup directory already exists: ${backupDir}`);
  }
  ensureDir(backupDir);

  const manifest = {
    version: 1,
    backupId,
    createdAt: new Date().toISOString(),
    folder: folderPath,
    normalizedFolder: selection.normalizedFolder,
    requestedHarness: selection.requestedHarness,
    resolvedHarness: selection.resolvedHarness,
    local: [],
    copilot: [],
    checksums: {},
  };

  try {
    // --- Back up Local harness sessions ---
    if (selection.local.length > 0) {
      const byWsHash = new Map();
      for (const s of selection.local) {
        if (!byWsHash.has(s.workspaceHash)) byWsHash.set(s.workspaceHash, []);
        byWsHash.get(s.workspaceHash).push(s);
      }

      for (const [wsHash, sessions] of byWsHash.entries()) {
        const wsBackupRoot = path.join(backupDir, 'local', wsHash);
        ensureDir(wsBackupRoot);
        const stateDbPath = sessions[0].stateDbPath;

        let indexEntries = {};
        let modelCache = [];
        let stateCache = [];
        if (fs.existsSync(stateDbPath)) {
          const db = new DatabaseSync(stateDbPath, { readOnly: true });
          try {
            const idxRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'chat.ChatSessionStore.index'").get();
            if (idxRow?.value) indexEntries = JSON.parse(idxRow.value)?.entries || {};
            const mRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'agentSessions.model.cache'").get();
            if (mRow?.value) modelCache = JSON.parse(mRow.value) || [];
            const sRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'agentSessions.state.cache'").get();
            if (sRow?.value) stateCache = JSON.parse(sRow.value) || [];
          } finally {
            db.close();
          }
        }

        for (const s of sessions) {
          const sBackupDir = path.join(wsBackupRoot, s.id);
          ensureDir(sBackupDir);

          let backedUpSessionFile = null;
          if (s.sessionFile && fs.existsSync(s.sessionFile)) {
            const destFile = path.join(sBackupDir, path.basename(s.sessionFile));
            fs.copyFileSync(s.sessionFile, destFile);
            backedUpSessionFile = path.relative(backupDir, destFile);
          }

          let backedUpEditingDir = null;
          if (s.editingDir && fs.existsSync(s.editingDir)) {
            const destEd = path.join(sBackupDir, 'chatEditingSessions');
            copyDirRecursive(s.editingDir, destEd);
            backedUpEditingDir = path.relative(backupDir, destEd);
          }

          const expectedResource = `vscode-chat-session://local/${encodeBase64(s.id)}`;
          manifest.local.push({
            id: s.id,
            title: s.title,
            workspaceHash: s.workspaceHash,
            workspaceStorageDir: s.workspaceStorageDir,
            stateDbPath: s.stateDbPath,
            originalSessionFile: s.sessionFile,
            originalEditingDir: s.editingDir,
            backedUpSessionFile,
            backedUpEditingDir,
            indexEntry: indexEntries[s.id] || null,
            modelCacheEntries: modelCache.filter((x) => x.resource === expectedResource),
            stateCacheEntries: stateCache.filter((x) => x.resource === expectedResource),
          });
        }
      }
    }

    // --- Back up Copilot harness sessions ---
    if (selection.copilot.length > 0) {
      const copilotBackupRoot = path.join(backupDir, 'copilot');
      ensureDir(copilotBackupRoot);

      const ahDb = fs.existsSync(roots.agentHostDb)
        ? new DatabaseSync(roots.agentHostDb, { readOnly: true })
        : null;
      const ssDb = fs.existsSync(roots.copilotSessionStoreDb)
        ? new DatabaseSync(roots.copilotSessionStoreDb, { readOnly: true })
        : null;
      const gDb = fs.existsSync(roots.globalStateDb)
        ? new DatabaseSync(roots.globalStateDb, { readOnly: true })
        : null;

      let cachedSessionsV5 = [];
      if (gDb) {
        try {
          const row = gDb.prepare("SELECT value FROM ItemTable WHERE key = 'localAgentHost.cachedSessions.v5'").get();
          if (row?.value) cachedSessionsV5 = JSON.parse(row.value) || [];
        } finally {
          gDb.close();
        }
      }

      try {
        for (const s of selection.copilot) {
          const sBackupDir = path.join(copilotBackupRoot, s.id);
          ensureDir(sBackupDir);

          // 1. Snapshot agent-host.db rows
          const agentHostRows = {};
          if (ahDb) {
            const uriTables = [
              ['sessions', 'session_uri'],
              ['sessions_v2', 'session_uri'],
              ['session_chat_catalogs', 'session_uri'],
              ['session_chats', 'session_uri'],
              ['chats_v2', 'owner_session_uri'],
              ['session_state', 'session_uri'],
              ['session_state_values', 'session_uri'],
              ['session_folder_state', 'session_uri'],
              ['session_chat_state', 'session_uri'],
              ['chat_row_mirror', 'session_uri'],
              ['worktree_co_owners', 'session_uri'],
            ];
            for (const [tbl, col] of uriTables) {
              agentHostRows[tbl] = ahDb.prepare(`SELECT * FROM "${tbl}" WHERE ${col} = ?`).all(s.sessionUri);
            }
            agentHostRows.metadata = ahDb
              .prepare('SELECT * FROM metadata WHERE key LIKE ?')
              .all(`%${s.sessionUri}%`);
          }

          // 2. Snapshot session-store.db rows
          const sessionStoreRows = {};
          if (ssDb) {
            const ids = [...new Set([s.id, ...(s.sdkSessionIds || [])])];
            const placeholders = ids.map(() => '?').join(',');
            sessionStoreRows.sessions = ssDb.prepare(`SELECT * FROM sessions WHERE id IN (${placeholders})`).all(...ids);
            for (const tbl of ['turns', 'checkpoints', 'session_files', 'session_refs', 'assistant_usage_events', 'dynamic_context_items']) {
              try {
                sessionStoreRows[tbl] = ssDb.prepare(`SELECT * FROM "${tbl}" WHERE session_id IN (${placeholders})`).all(...ids);
              } catch {
                // table may not exist in older schemas
              }
            }
          }

          // 3. Copy agentSessionData directories
          const backedUpAgentSessionData = [];
          for (const srcDir of s.agentSessionDataDirs || []) {
            if (fs.existsSync(srcDir)) {
              const dest = path.join(sBackupDir, 'agentSessionData', path.basename(srcDir));
              copyDirRecursive(srcDir, dest);
              backedUpAgentSessionData.push({
                originalPath: srcDir,
                backupPath: path.relative(backupDir, dest),
              });
            }
          }

          // 4. Copy .copilot/session-state directories
          const backedUpSessionState = [];
          for (const srcDir of s.sessionStateDirs || []) {
            if (fs.existsSync(srcDir)) {
              const dest = path.join(sBackupDir, 'session-state', path.basename(srcDir));
              copyDirRecursive(srcDir, dest);
              backedUpSessionState.push({
                originalPath: srcDir,
                backupPath: path.relative(backupDir, dest),
              });
            }
          }

          const dbRecordFile = path.join(sBackupDir, 'db-records.json');
          fs.writeFileSync(
            dbRecordFile,
            JSON.stringify(
              {
                agentHostRows,
                sessionStoreRows,
                globalCachedSessions: cachedSessionsV5.filter(
                  (x) => x.session === `ahp-session:/${s.id}` || x.session === s.sessionUri
                ),
              },
              null,
              2
            )
          );

          manifest.copilot.push({
            id: s.id,
            sessionUri: s.sessionUri,
            title: s.title,
            sdkSessionIds: s.sdkSessionIds || [],
            dbRecordFile: path.relative(backupDir, dbRecordFile),
            backedUpAgentSessionData,
            backedUpSessionState,
          });
        }
      } finally {
        if (ahDb) ahDb.close();
        if (ssDb) ssDb.close();
      }
    }

    // Compute SHA-256 checksums of all backed-up files
    for (const f of listFilesRecursive(backupDir)) {
      const rel = path.relative(backupDir, f);
      manifest.checksums[rel] = sha256File(f);
    }

    const manifestPath = path.join(backupDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    // Verify backup completeness & integrity
    const verified = verifyBackup(backupDir, selection.local.length, selection.copilot.length);
    if (!verified.ok) {
      throw new Error(`Backup verification failed: ${verified.error}`);
    }

    return { ok: true, backupDir, manifest };
  } catch (err) {
    return { ok: false, backupDir, error: err.message };
  }
}

export function verifyBackup(backupDir, expectedLocalCount = null, expectedCopilotCount = null) {
  const manifestPath = path.join(backupDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, error: 'manifest.json missing' };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, error: `Invalid manifest.json: ${err.message}` };
  }

  if (expectedLocalCount !== null && manifest.local.length !== expectedLocalCount) {
    return { ok: false, error: `Expected ${expectedLocalCount} local backups, found ${manifest.local.length}` };
  }
  if (expectedCopilotCount !== null && manifest.copilot.length !== expectedCopilotCount) {
    return { ok: false, error: `Expected ${expectedCopilotCount} copilot backups, found ${manifest.copilot.length}` };
  }

  for (const [rel, expectedHash] of Object.entries(manifest.checksums || {})) {
    const full = path.join(backupDir, rel);
    if (!fs.existsSync(full)) {
      return { ok: false, error: `Missing backed-up file: ${rel}` };
    }
    const actualHash = sha256File(full);
    if (actualHash !== expectedHash) {
      return { ok: false, error: `Checksum mismatch for ${rel}` };
    }
  }

  return { ok: true, manifest };
}

// ---------------------------------------------------------------------------
// Deletion & Post-deletion verification
// ---------------------------------------------------------------------------

function deleteLocalSessions(sessions) {
  const results = [];
  const byDb = new Map();

  for (const s of sessions) {
    try {
      if (s.sessionFile && fs.existsSync(s.sessionFile)) {
        fs.rmSync(s.sessionFile, { force: true });
      }
      if (s.editingDir && fs.existsSync(s.editingDir)) {
        fs.rmSync(s.editingDir, { recursive: true, force: true });
      }
      if (!byDb.has(s.stateDbPath)) byDb.set(s.stateDbPath, []);
      byDb.get(s.stateDbPath).push(s);
      results.push({ harness: 'local', id: s.id, title: s.title, ok: true });
    } catch (err) {
      results.push({ harness: 'local', id: s.id, title: s.title, ok: false, error: err.message });
    }
  }

  for (const [dbPath, dbSessions] of byDb.entries()) {
    if (!fs.existsSync(dbPath)) continue;
    const idSet = new Set(dbSessions.map((x) => x.id));
    const resourceSet = new Set(dbSessions.map((x) => `vscode-chat-session://local/${encodeBase64(x.id)}`));
    const db = new DatabaseSync(dbPath);
    try {
      const update = db.prepare('UPDATE ItemTable SET value = ? WHERE key = ?');

      const idxRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'chat.ChatSessionStore.index'").get();
      if (idxRow?.value) {
        const idxObj = JSON.parse(idxRow.value);
        if (idxObj?.entries) {
          for (const id of idSet) delete idxObj.entries[id];
          update.run(JSON.stringify(idxObj), 'chat.ChatSessionStore.index');
        }
      }

      for (const cacheKey of ['agentSessions.model.cache', 'agentSessions.state.cache']) {
        const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(cacheKey);
        if (row?.value) {
          const arr = JSON.parse(row.value);
          if (Array.isArray(arr)) {
            const filtered = arr.filter((x) => !resourceSet.has(x.resource));
            update.run(JSON.stringify(filtered), cacheKey);
          }
        }
      }
    } finally {
      db.close();
    }
  }

  return results;
}

function deleteCopilotSessions(roots, sessions) {
  const results = [];
  if (sessions.length === 0) return results;

  const ahDb = fs.existsSync(roots.agentHostDb) ? new DatabaseSync(roots.agentHostDb) : null;
  const ssDb = fs.existsSync(roots.copilotSessionStoreDb) ? new DatabaseSync(roots.copilotSessionStoreDb) : null;
  const gDb = fs.existsSync(roots.globalStateDb) ? new DatabaseSync(roots.globalStateDb) : null;

  try {
    const ahpUrisToRemoveFromGlobalCache = new Set();

    for (const s of sessions) {
      try {
        if (ahDb) {
          ahDb.exec('BEGIN IMMEDIATE');
          try {
            const tables = [
              ['chat_row_mirror', 'session_uri'],
              ['session_chat_state', 'session_uri'],
              ['session_folder_state', 'session_uri'],
              ['session_state_values', 'session_uri'],
              ['session_state', 'session_uri'],
              ['chats_v2', 'owner_session_uri'],
              ['session_chats', 'session_uri'],
              ['session_chat_catalogs', 'session_uri'],
              ['sessions_v2', 'session_uri'],
              ['worktree_co_owners', 'session_uri'],
              ['sessions', 'session_uri'],
            ];
            for (const [tbl, col] of tables) {
              ahDb.prepare(`DELETE FROM "${tbl}" WHERE ${col} = ?`).run(s.sessionUri);
            }
            ahDb.prepare('DELETE FROM metadata WHERE key LIKE ?').run(`%${s.sessionUri}%`);
            ahDb.exec('COMMIT');
          } catch (e) {
            ahDb.exec('ROLLBACK');
            throw e;
          }
        }

        if (ssDb) {
          const ids = [...new Set([s.id, ...(s.sdkSessionIds || [])])];
          const placeholders = ids.map(() => '?').join(',');
          ssDb.exec('BEGIN IMMEDIATE');
          try {
            for (const tbl of ['turns', 'checkpoints', 'session_files', 'session_refs', 'assistant_usage_events', 'dynamic_context_items']) {
              try {
                ssDb.prepare(`DELETE FROM "${tbl}" WHERE session_id IN (${placeholders})`).run(...ids);
              } catch {
                // optional table
              }
            }
            ssDb.prepare(`DELETE FROM sessions WHERE id IN (${placeholders})`).run(...ids);
            ssDb.exec('COMMIT');
          } catch (e) {
            ssDb.exec('ROLLBACK');
            throw e;
          }
        }

        for (const dir of s.agentSessionDataDirs || []) {
          removePathRecursive(dir);
        }
        for (const dir of s.sessionStateDirs || []) {
          removePathRecursive(dir);
        }

        ahpUrisToRemoveFromGlobalCache.add(`ahp-session:/${s.id}`);
        ahpUrisToRemoveFromGlobalCache.add(s.sessionUri);
        results.push({ harness: 'copilot', id: s.id, title: s.title, ok: true });
      } catch (err) {
        results.push({ harness: 'copilot', id: s.id, title: s.title, ok: false, error: err.message });
      }
    }

    if (gDb && ahpUrisToRemoveFromGlobalCache.size > 0) {
      const row = gDb.prepare("SELECT value FROM ItemTable WHERE key = 'localAgentHost.cachedSessions.v5'").get();
      if (row?.value) {
        const arr = JSON.parse(row.value);
        if (Array.isArray(arr)) {
          const filtered = arr.filter((x) => !ahpUrisToRemoveFromGlobalCache.has(x.session));
          gDb.prepare("UPDATE ItemTable SET value = ? WHERE key = 'localAgentHost.cachedSessions.v5'").run(JSON.stringify(filtered));
        }
      }
    }
  } finally {
    if (ahDb) ahDb.close();
    if (ssDb) ssDb.close();
    if (gDb) gDb.close();
  }

  return results;
}

export function verifyDeletion(roots, folderPath, harnessOpt, deletedSelection, preDeletionSnapshot) {
  const after = discoverSessions(roots, folderPath, harnessOpt);
  const discrepancies = [];

  const targetedLocalIds = new Set(deletedSelection.local.map((s) => s.id));
  const targetedCopilotIds = new Set(deletedSelection.copilot.map((s) => s.id));

  for (const s of after.localSessions) {
    if (targetedLocalIds.has(s.id)) {
      discrepancies.push(`Local session still present after deletion: ${s.id} ("${s.title}")`);
    }
  }
  for (const s of after.copilotSessions) {
    if (targetedCopilotIds.has(s.id)) {
      discrepancies.push(`Copilot session still present after deletion: ${s.id} ("${s.title}")`);
    }
  }

  // Verify unrelated sessions in the same folder remain intact
  const expectedRemainingLocal = preDeletionSnapshot.localSessions.filter((s) => !targetedLocalIds.has(s.id));
  const expectedRemainingCopilot = preDeletionSnapshot.copilotSessions.filter((s) => !targetedCopilotIds.has(s.id));

  const afterLocalIds = new Set(after.localSessions.map((s) => s.id));
  const afterCopilotIds = new Set(after.copilotSessions.map((s) => s.id));

  for (const s of expectedRemainingLocal) {
    if (!afterLocalIds.has(s.id)) {
      discrepancies.push(`Unrelated local session unexpectedly missing: ${s.id} ("${s.title}")`);
    }
  }
  for (const s of expectedRemainingCopilot) {
    if (!afterCopilotIds.has(s.id)) {
      discrepancies.push(`Unrelated copilot session unexpectedly missing: ${s.id} ("${s.title}")`);
    }
  }

  return {
    ok: discrepancies.length === 0,
    discrepancies,
    remainingLocalCount: after.localSessions.length,
    remainingCopilotCount: after.copilotSessions.length,
  };
}

// ---------------------------------------------------------------------------
// Restoration from backup
// ---------------------------------------------------------------------------

export function restoreFromBackup(roots, backupDir) {
  const check = verifyBackup(backupDir);
  if (!check.ok) {
    throw new Error(`Cannot restore: backup verification failed (${check.error})`);
  }
  const manifest = check.manifest;
  const restored = { local: [], copilot: [] };

  // Restore Local harness sessions
  const byDb = new Map();
  for (const entry of manifest.local || []) {
    if (entry.backedUpSessionFile && entry.originalSessionFile) {
      ensureDir(path.dirname(entry.originalSessionFile));
      fs.copyFileSync(path.join(backupDir, entry.backedUpSessionFile), entry.originalSessionFile);
    }
    if (entry.backedUpEditingDir && entry.originalEditingDir) {
      copyDirRecursive(path.join(backupDir, entry.backedUpEditingDir), entry.originalEditingDir);
    }
    if (!byDb.has(entry.stateDbPath)) byDb.set(entry.stateDbPath, []);
    byDb.get(entry.stateDbPath).push(entry);
    restored.local.push({ id: entry.id, title: entry.title });
  }

  for (const [dbPath, entries] of byDb.entries()) {
    if (!fs.existsSync(dbPath)) continue;
    const db = new DatabaseSync(dbPath);
    try {
      const update = db.prepare('UPDATE ItemTable SET value = ? WHERE key = ?');

      const idxRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'chat.ChatSessionStore.index'").get();
      const idxObj = idxRow?.value ? JSON.parse(idxRow.value) : { version: 1, entries: {} };
      idxObj.entries = idxObj.entries || {};
      for (const e of entries) {
        if (e.indexEntry) idxObj.entries[e.id] = e.indexEntry;
      }
      update.run(JSON.stringify(idxObj), 'chat.ChatSessionStore.index');

      const mRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'agentSessions.model.cache'").get();
      const mArr = mRow?.value ? JSON.parse(mRow.value) : [];
      for (const e of entries) {
        for (const item of e.modelCacheEntries || []) {
          if (!mArr.some((x) => x.resource === item.resource)) mArr.push(item);
        }
      }
      update.run(JSON.stringify(mArr), 'agentSessions.model.cache');

      const sRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'agentSessions.state.cache'").get();
      const sArr = sRow?.value ? JSON.parse(sRow.value) : [];
      for (const e of entries) {
        for (const item of e.stateCacheEntries || []) {
          if (!sArr.some((x) => x.resource === item.resource)) sArr.push(item);
        }
      }
      update.run(JSON.stringify(sArr), 'agentSessions.state.cache');
    } finally {
      db.close();
    }
  }

  // Restore Copilot harness sessions
  if ((manifest.copilot || []).length > 0) {
    const ahDb = fs.existsSync(roots.agentHostDb) ? new DatabaseSync(roots.agentHostDb) : null;
    const ssDb = fs.existsSync(roots.copilotSessionStoreDb) ? new DatabaseSync(roots.copilotSessionStoreDb) : null;
    const gDb = fs.existsSync(roots.globalStateDb) ? new DatabaseSync(roots.globalStateDb) : null;

    try {
      for (const entry of manifest.copilot) {
        const dbData = JSON.parse(fs.readFileSync(path.join(backupDir, entry.dbRecordFile), 'utf8'));

        if (ahDb && dbData.agentHostRows) {
          ahDb.exec('BEGIN IMMEDIATE');
          try {
            for (const [tbl, rows] of Object.entries(dbData.agentHostRows)) {
              if (!Array.isArray(rows) || rows.length === 0) continue;
              const cols = Object.keys(rows[0]);
              const placeholders = cols.map(() => '?').join(',');
              const stmt = ahDb.prepare(
                `INSERT OR REPLACE INTO "${tbl}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${placeholders})`
              );
              for (const row of rows) {
                stmt.run(...cols.map((c) => row[c]));
              }
            }
            ahDb.exec('COMMIT');
          } catch (e) {
            ahDb.exec('ROLLBACK');
            throw e;
          }
        }

        if (ssDb && dbData.sessionStoreRows) {
          ssDb.exec('BEGIN IMMEDIATE');
          try {
            for (const [tbl, rows] of Object.entries(dbData.sessionStoreRows)) {
              if (!Array.isArray(rows) || rows.length === 0) continue;
              const cols = Object.keys(rows[0]);
              const placeholders = cols.map(() => '?').join(',');
              const stmt = ssDb.prepare(
                `INSERT OR REPLACE INTO "${tbl}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${placeholders})`
              );
              for (const row of rows) {
                stmt.run(...cols.map((c) => row[c]));
              }
            }
            ssDb.exec('COMMIT');
          } catch (e) {
            ssDb.exec('ROLLBACK');
            throw e;
          }
        }

        if (gDb && Array.isArray(dbData.globalCachedSessions) && dbData.globalCachedSessions.length > 0) {
          const row = gDb.prepare("SELECT value FROM ItemTable WHERE key = 'localAgentHost.cachedSessions.v5'").get();
          const arr = row?.value ? JSON.parse(row.value) : [];
          for (const item of dbData.globalCachedSessions) {
            if (!arr.some((x) => x.session === item.session)) arr.push(item);
          }
          gDb.prepare("UPDATE ItemTable SET value = ? WHERE key = 'localAgentHost.cachedSessions.v5'").run(JSON.stringify(arr));
        }

        for (const item of entry.backedUpAgentSessionData || []) {
          copyDirRecursive(path.join(backupDir, item.backupPath), item.originalPath);
        }
        for (const item of entry.backedUpSessionState || []) {
          copyDirRecursive(path.join(backupDir, item.backupPath), item.originalPath);
        }

        restored.copilot.push({ id: entry.id, title: entry.title });
      }
    } finally {
      if (ahDb) ahDb.close();
      if (ssDb) ssDb.close();
      if (gDb) gDb.close();
    }
  }

  return { ok: true, restored, backupDir };
}

// ---------------------------------------------------------------------------
// Backup listing & cleanup
// ---------------------------------------------------------------------------

export function listBackups(roots) {
  if (!fs.existsSync(roots.backupRoot)) return [];
  const items = [];
  for (const entry of fs.readdirSync(roots.backupRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(roots.backupRoot, entry.name);
    const manifestPath = path.join(dir, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      try {
        const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        items.push({
          backupDir: dir,
          backupId: m.backupId,
          createdAt: m.createdAt,
          folder: m.folder,
          resolvedHarness: m.resolvedHarness,
          localCount: (m.local || []).length,
          copilotCount: (m.copilot || []).length,
        });
      } catch {
        // ignore invalid backup
      }
    }
  }
  return items.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

export function cleanupBackup(backupDir, confirmed) {
  if (!confirmed) {
    throw new Error('Explicit --confirm flag is required to remove a backup.');
  }
  const check = verifyBackup(backupDir);
  if (!check.ok) {
    throw new Error(`Refusing to remove unverified path (${check.error}): ${backupDir}`);
  }
  removePathRecursive(backupDir);
  return { ok: !fs.existsSync(backupDir), removedBackupDir: backupDir };
}

// ---------------------------------------------------------------------------
// CLI argument parser & runner
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  const args = {
    action: 'help',
    folder: null,
    harness: 'auto',
    exact: [],
    contains: [],
    startsWith: [],
    endsWith: [],
    regex: [],
    regexFlags: '',
    all: false,
    dryRun: false,
    confirm: false,
    backup: null,
    backupRoot: null,
    excludeSession: [],
    forceWhileVsCodeRunning: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    switch (a) {
      case '--action': args.action = next(); break;
      case '--folder': args.folder = next(); break;
      case '--harness': args.harness = next(); break;
      case '--exact': args.exact.push(next()); break;
      case '--contains': args.contains.push(next()); break;
      case '--starts-with': args.startsWith.push(next()); break;
      case '--ends-with': args.endsWith.push(next()); break;
      case '--regex': args.regex.push(next()); break;
      case '--regex-flags': args.regexFlags = next(); break;
      case '--all': args.all = true; break;
      case '--dry-run': args.dryRun = true; break;
      case '--confirm': args.confirm = true; break;
      case '--backup': args.backup = next(); break;
      case '--backup-dir': args.backupRoot = next(); break;
      case '--exclude-session': args.excludeSession.push(next()); break;
      case '--force-while-vscode-running': args.forceWhileVsCodeRunning = true; break;
      case '--json': args.json = true; break;
      case '--help':
      case '-h': args.action = 'help'; break;
      default:
        throw new Error(`Unknown argument: ${a}`);
    }
  }
  return args;
}

export function printHelp() {
  console.log(`Copilot Session Manager (Local + Copilot Harnesses)

Usage:
  node session-manager.mjs --action <action> [options]

Actions:
  help           Show this usage guide (default when invoked without arguments)
  list           List sessions for --folder
  preview        Dry-run: show matching sessions that would be deleted
  delete         Back up, delete, and verify matching sessions (requires --confirm)
  restore        Restore sessions from a backup directory (--backup <path>)
  list-backups   List available backups
  cleanup        Remove a backup directory (--backup <path> --confirm)

Options:
  --folder <path>          Target workspace folder path (e.g. C:\\Source\\IAG\\recover-workflows)
  --harness <mode>         auto (default) | copilot | local | both
  --all                    Match all sessions for the folder
  --exact <name>           Exact session title match (repeatable)
  --contains <text>        Substring match on session title (repeatable)
  --starts-with <text>     Prefix match on session title (repeatable)
  --ends-with <text>       Suffix match on session title (repeatable)
  --regex <pattern>        Regular expression match on session title (repeatable)
  --regex-flags <flags>    Regex flags (e.g. "i" for case-insensitive)
  --dry-run                Force preview-only without modifying anything
  --confirm                Required for destructive delete and cleanup actions
  --backup <path>          Backup folder path for restore or cleanup
  --backup-dir <path>      Override backup root (default: ~/.copilot/session-backups)
  --exclude-session <id>   Session ID to exclude (e.g. active current session)
  --json                   Output structured JSON`);
}

export function runCli(argv, rootOverrides = {}) {
  const args = parseArgs(argv);
  if (args.action === 'help' || argv.length === 0) {
    if (!args.json) printHelp();
    return { action: 'help' };
  }

  const roots = resolveStorageRoots({
    ...rootOverrides,
    ...(args.backupRoot ? { backupRoot: args.backupRoot } : {}),
  });

  if (args.action === 'list-backups') {
    const backups = listBackups(roots);
    if (args.json) {
      console.log(JSON.stringify({ backups }, null, 2));
    } else {
      console.log(`Found ${backups.length} backup(s):`);
      for (const b of backups) {
        console.log(`  - ${b.backupDir} | folder=${b.folder} | harness=${b.resolvedHarness} | local=${b.localCount}, copilot=${b.copilotCount}`);
      }
    }
    return { action: 'list-backups', backups };
  }

  if (args.action === 'restore') {
    if (!args.backup) throw new Error('--backup <path> is required for restore.');
    if (!args.forceWhileVsCodeRunning && !rootOverrides.skipVsCodeCheck && isVsCodeRunning()) {
      throw new Error('VS Code is currently running. Close all VS Code windows before restoring to prevent in-memory cache overwrite (or pass --force-while-vscode-running).');
    }
    const res = restoreFromBackup(roots, args.backup);
    if (args.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Restored ${res.restored.local.length} local and ${res.restored.copilot.length} copilot session(s) from ${res.backupDir}`);
    return res;
  }

  if (args.action === 'cleanup') {
    if (!args.backup) throw new Error('--backup <path> is required for cleanup.');
    const res = cleanupBackup(args.backup, args.confirm);
    if (args.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Removed backup: ${res.removedBackupDir}`);
    return res;
  }

  if (!args.folder) {
    throw new Error('--folder <path> is required for list, preview, and delete.');
  }

  const discovery = discoverSessions(roots, args.folder, args.harness);
  const matcher = compileMatcher({
    exact: args.exact,
    contains: args.contains,
    startsWith: args.startsWith,
    endsWith: args.endsWith,
    regex: args.regex,
    regexFlags: args.regexFlags,
  });

  const excluded = new Set(args.excludeSession);
  const matchedLocal = discovery.localSessions.filter((s) => !excluded.has(s.id) && matcher.matches(s.title));
  const matchedCopilot = discovery.copilotSessions.filter((s) => !excluded.has(s.id) && matcher.matches(s.title));
  const matchedAll = [...matchedCopilot, ...matchedLocal];

  if (args.action === 'list' || args.action === 'preview' || args.dryRun) {
    const out = {
      action: args.dryRun ? 'preview' : args.action,
      folder: args.folder,
      requestedHarness: discovery.requestedHarness,
      resolvedHarness: discovery.resolvedHarness,
      filter: matcher.describe(),
      matchedCount: matchedAll.length,
      sessions: matchedAll.map((s) => ({
        harness: s.harness,
        id: s.id,
        title: s.title,
        modifiedAt: s.modifiedAt,
      })),
    };
    if (args.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`Folder: ${args.folder}`);
      console.log(`Harness: requested=${discovery.requestedHarness}, resolved=${discovery.resolvedHarness}`);
      console.log(`Filter: ${matcher.describe()}`);
      console.log(`Matched ${matchedAll.length} session(s):`);
      for (const s of out.sessions) {
        console.log(`  [${s.harness}] ${s.id} | "${s.title}" | ${s.modifiedAt || 'unknown'}`);
      }
    }
    return out;
  }

  if (args.action === 'delete') {
    if (!args.confirm) {
      throw new Error('Deletion aborted: explicit --confirm flag is required after previewing and confirming with the user.');
    }
    if (matchedAll.length === 0) {
      const out = { action: 'delete', deletedCount: 0, message: 'No matching sessions found; nothing deleted.' };
      if (args.json) console.log(JSON.stringify(out, null, 2));
      else console.log(out.message);
      return out;
    }
    if (!args.forceWhileVsCodeRunning && !rootOverrides.skipVsCodeCheck && isVsCodeRunning()) {
      throw new Error('VS Code is currently running. Close all VS Code windows before deleting so VS Code does not overwrite state.vscdb / agent-host.db on exit (or pass --force-while-vscode-running).');
    }

    const selection = {
      resolvedHarness: discovery.resolvedHarness,
      requestedHarness: discovery.requestedHarness,
      normalizedFolder: discovery.normalizedFolder,
      local: matchedLocal,
      copilot: matchedCopilot,
    };

    // 1. Mandatory backup + verification
    const backupRes = createAndVerifyBackup(roots, selection, args.folder);
    if (!backupRes.ok) {
      throw new Error(`Backup creation/verification failed; deletion aborted. Error: ${backupRes.error}`);
    }

    // 2. Delete
    const localResults = deleteLocalSessions(matchedLocal);
    const copilotResults = deleteCopilotSessions(roots, matchedCopilot);
    const allResults = [...copilotResults, ...localResults];

    // 3. Post-deletion verification
    const verification = verifyDeletion(roots, args.folder, args.harness, selection, discovery);
    const out = {
      action: 'delete',
      backupDir: backupRes.backupDir,
      results: allResults,
      verification,
      ok: allResults.every((r) => r.ok) && verification.ok,
    };

    if (args.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`Backup verified: ${backupRes.backupDir}`);
      for (const r of allResults) {
        console.log(`  [${r.harness}] ${r.id} ("${r.title}"): ${r.ok ? 'DELETED' : `FAILED (${r.error})`}`);
      }
      if (verification.ok) {
        console.log('Post-deletion verification: PASSED');
      } else {
        console.log('Post-deletion verification: FAILED');
        for (const d of verification.discrepancies) console.log(`  - ${d}`);
      }
      console.log(`Backup retained at: ${backupRes.backupDir}`);
    }
    return out;
  }

  throw new Error(`Unknown action: ${args.action}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, '$1'));
if (isMain) {
  try {
    const res = runCli(process.argv.slice(2));
    if (res && res.ok === false) process.exitCode = 1;
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  }
}
