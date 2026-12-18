import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  normalizeFolderPath,
  compileMatcher,
  discoverSessions,
  createAndVerifyBackup,
  verifyBackup,
  restoreFromBackup,
  cleanupBackup,
  listBackups,
  runCli,
} from '../scripts/session-manager.mjs';

function encodeB64(s) {
  return Buffer.from(s, 'utf8').toString('base64');
}

function toFileUri(winPath) {
  const norm = winPath.replace(/\\/g, '/');
  return `file:///${norm.replace(/^([a-zA-Z]):/, (_, d) => `${d.toLowerCase()}%3A`)}`;
}

function createTestEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-test-'));
  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const codeDataDir = path.join(appDataDir, 'Code');
  const codeUserDir = path.join(codeDataDir, 'User');
  const wsStorageDir = path.join(codeUserDir, 'workspaceStorage');
  const globalStorageDir = path.join(codeUserDir, 'globalStorage');
  const agentSessionDataDir = path.join(codeDataDir, 'agentSessionData');
  const copilotHome = path.join(homeDir, '.copilot');
  const sessionStateDir = path.join(copilotHome, 'session-state');
  const backupRoot = path.join(copilotHome, 'session-backups');

  for (const d of [wsStorageDir, globalStorageDir, agentSessionDataDir, sessionStateDir, backupRoot]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // Initialize globalStorage/state.vscdb
  const globalStateDbPath = path.join(globalStorageDir, 'state.vscdb');
  const gDb = new DatabaseSync(globalStateDbPath);
  gDb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
  gDb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('localAgentHost.cachedSessions.v5', '[]');
  gDb.close();

  // Initialize agent-host.db
  const agentHostDbPath = path.join(globalStorageDir, 'agent-host.db');
  const ahDb = new DatabaseSync(agentHostDbPath);
  ahDb.exec(`
    CREATE TABLE sessions (session_uri TEXT PRIMARY KEY, provider TEXT, start_time INTEGER, external INTEGER, registration_source TEXT, modified_time INTEGER);
    CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE sessions_v2 (session_uri TEXT PRIMARY KEY, provider TEXT, start_time INTEGER, external INTEGER, registration_source TEXT, session_generation TEXT, source_revision INTEGER, payload_version INTEGER, payload_hash TEXT, verified INTEGER, payload TEXT, is_chat_backing INTEGER, modified_time INTEGER);
    CREATE TABLE session_chat_catalogs (session_uri TEXT PRIMARY KEY, revision INTEGER, legacy_mirrored_revision INTEGER, authority_version INTEGER, default_chat_uri TEXT, session_generation TEXT, normalization_source_revision INTEGER, normalization_payload_hash TEXT, projected_revision INTEGER);
    CREATE TABLE session_chats (session_uri TEXT, chat_uri TEXT, chat_order INTEGER, provider_data TEXT, origin TEXT, inherited_turn_id TEXT, archived INTEGER, is_read INTEGER, PRIMARY KEY (session_uri, chat_uri));
    CREATE TABLE chats_v2 (chat_uri TEXT PRIMARY KEY, owner_session_uri TEXT, chat_order INTEGER, storage_resource TEXT, parent_chat TEXT, provider_data TEXT, origin TEXT, is_read INTEGER, archived INTEGER, inherited_turn_id TEXT, working_directories TEXT, metadata TEXT, metadata_hash TEXT, ownership_revision INTEGER, metadata_revision INTEGER, tombstoned INTEGER, origin_session_uri TEXT);
    CREATE TABLE session_state (session_uri TEXT PRIMARY KEY, revision INTEGER, legacy_mirrored_revision INTEGER, rows_revision INTEGER, rows_mirrored_revision INTEGER, import_version INTEGER);
    CREATE TABLE session_state_values (session_uri TEXT, key TEXT, value TEXT, revision INTEGER, PRIMARY KEY (session_uri, key));
    CREATE TABLE session_folder_state (session_uri TEXT, folder_key TEXT, kind TEXT, value TEXT, storage_resource TEXT, revision INTEGER, PRIMARY KEY (session_uri, folder_key, kind));
    CREATE TABLE session_chat_state (session_uri TEXT, chat_uri TEXT, is_default INTEGER, storage_resource TEXT, title TEXT, title_source TEXT, is_read INTEGER, working_directories TEXT, launch_working_directories TEXT, changes_summary TEXT, revision INTEGER, PRIMARY KEY (session_uri, chat_uri));
    CREATE TABLE chat_row_mirror (session_uri TEXT, chat_uri TEXT, kind TEXT, base TEXT, PRIMARY KEY (session_uri, chat_uri, kind));
    CREATE TABLE worktree_co_owners (worktree_path TEXT, session_uri TEXT, repository_root TEXT, branch TEXT, PRIMARY KEY (worktree_path, session_uri));
  `);
  ahDb.close();

  // Initialize .copilot/session-store.db
  const ssDbPath = path.join(copilotHome, 'session-store.db');
  const ssDb = new DatabaseSync(ssDbPath);
  ssDb.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, host_type TEXT, branch TEXT, summary TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT);
  `);
  ssDb.close();

  const overrides = {
    homeDir,
    appDataDir,
    codeDataDir,
    codeUserDir,
    copilotHome,
    backupRoot,
    skipVsCodeCheck: true,
  };

  function seedLocalWorkspace(hash, folderPath, sessions) {
    const wsDir = path.join(wsStorageDir, hash);
    const csDir = path.join(wsDir, 'chatSessions');
    const cesDir = path.join(wsDir, 'chatEditingSessions');
    fs.mkdirSync(csDir, { recursive: true });
    fs.mkdirSync(cesDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'workspace.json'), JSON.stringify({ folder: toFileUri(folderPath) }, null, 2));

    const indexEntries = {};
    const modelCache = [];
    const stateCache = [];

    for (const s of sessions) {
      const filePath = path.join(csDir, `${s.id}.jsonl`);
      fs.writeFileSync(filePath, JSON.stringify({ kind: 0, v: { customTitle: s.title } }) + '\n');
      if (s.withEditing) {
        const ed = path.join(cesDir, s.id);
        fs.mkdirSync(ed, { recursive: true });
        fs.writeFileSync(path.join(ed, 'state.json'), '{"edits":[]}');
      }
      indexEntries[s.id] = {
        sessionId: s.id,
        title: s.title,
        lastMessageDate: s.ts || 1790000000000,
      };
      const res = `vscode-chat-session://local/${encodeB64(s.id)}`;
      modelCache.push({ resource: res, label: s.title });
      stateCache.push({ resource: res, read: 1790000000000 });
    }

    const db = new DatabaseSync(path.join(wsDir, 'state.vscdb'));
    db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
    const ins = db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)');
    ins.run('chat.ChatSessionStore.index', JSON.stringify({ version: 1, entries: indexEntries }));
    ins.run('agentSessions.model.cache', JSON.stringify(modelCache));
    ins.run('agentSessions.state.cache', JSON.stringify(stateCache));
    db.close();
  }

  function seedCopilotSession(s) {
    const uri = `copilotcli:/${s.id}`;
    const sdkId = s.sdkId || s.id;
    const folderUri = toFileUri(s.folder);
    const db = new DatabaseSync(agentHostDbPath);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)').run(uri, 'copilotcli', 1790000000000, 0, 'explicit', 1790000100000);
    db.prepare('INSERT INTO sessions_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      uri, 'copilotcli', 1790000000000, 0, 'explicit', 'gen-1', 1, 2, 'hash', 1,
      JSON.stringify({ data: { summary: s.title, workingDirectories: [folderUri] } }),
      0, 1790000100000
    );
    db.prepare('INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      `ahp-chat://default/${encodeB64(uri)}`, uri, 0, uri, null,
      JSON.stringify({ sdkSessionId: sdkId }), null, 1, 0, null, null,
      JSON.stringify({ data: { summary: s.title } }), 'mhash', 1, 1, 0, null
    );
    db.prepare('INSERT INTO session_state_values VALUES (?, ?, ?, ?)').run(uri, 'copilot.project.uri', folderUri, 1);
    db.close();

    // Agent session data dir
    const asd = path.join(agentSessionDataDir, s.id);
    fs.mkdirSync(asd, { recursive: true });
    fs.writeFileSync(path.join(asd, 'session.db'), 'dummy-session-db');

    // .copilot/session-state dir
    const ss = path.join(sessionStateDir, sdkId);
    fs.mkdirSync(ss, { recursive: true });
    fs.writeFileSync(path.join(ss, 'workspace.yaml'), `id: ${sdkId}\ncwd: ${s.folder}\nname: ${s.title}\n`);
    fs.writeFileSync(path.join(ss, 'events.jsonl'), '{"type":"user.message"}\n');

    // .copilot/session-store.db
    const sdb = new DatabaseSync(ssDbPath);
    sdb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      sdkId, s.folder, 'org/repo', 'github', 'main', s.title, '2026-12-01T00:00:00Z', '2026-12-01T01:00:00Z'
    );
    sdb.prepare('INSERT INTO turns VALUES (?, ?, ?, ?, ?)').run(sdkId, 0, 'hello', 'world', '2026-12-01T00:00:00Z');
    sdb.close();

    // globalStorage cachedSessions
    const gdb = new DatabaseSync(globalStateDbPath);
    const row = gdb.prepare("SELECT value FROM ItemTable WHERE key = 'localAgentHost.cachedSessions.v5'").get();
    const arr = JSON.parse(row.value);
    arr.push({ session: `ahp-session:/${s.id}`, title: s.title });
    gdb.prepare("UPDATE ItemTable SET value = ? WHERE key = 'localAgentHost.cachedSessions.v5'").run(JSON.stringify(arr));
    gdb.close();
  }

  return {
    root,
    overrides,
    agentHostDbPath,
    ssDbPath,
    globalStateDbPath,
    wsStorageDir,
    seedLocalWorkspace,
    seedCopilotSession,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('normalizeFolderPath handles Windows paths and file URIs consistently', () => {
  assert.equal(
    normalizeFolderPath('C:\\Source\\IAG\\recover-workflows\\'),
    normalizeFolderPath('file:///c%3A/Source/IAG/recover-workflows')
  );
});

test('compileMatcher supports repeatable exact, contains, startsWith, endsWith, regex, and rejects invalid regex', () => {
  assert.equal(compileMatcher({ exact: ['Alpha', 'Beta'] }).matches('Beta'), true);
  assert.equal(compileMatcher({ exact: ['Alpha', 'Beta'] }).matches('Gamma'), false);
  assert.equal(compileMatcher({ contains: ['debug', 'trace'] }).matches('Fix debug issue'), true);
  assert.equal(compileMatcher({ contains: ['debug', 'trace'] }).matches('Add trace log'), true);
  assert.equal(compileMatcher({ contains: ['debug', 'trace'] }).matches('Clean refactor'), false);
  assert.equal(compileMatcher({ startsWith: ['test', 'tmp'] }).matches('test-auth'), true);
  assert.equal(compileMatcher({ startsWith: ['test', 'tmp'] }).matches('tmp-check'), true);
  assert.equal(compileMatcher({ startsWith: ['test', 'tmp'] }).matches('prod-check'), false);
  assert.equal(compileMatcher({ endsWith: ['(draft)', '(wip)'] }).matches('Feature (draft)'), true);
  assert.equal(compileMatcher({ endsWith: ['(draft)', '(wip)'] }).matches('Feature (wip)'), true);
  assert.equal(compileMatcher({ endsWith: ['(draft)', '(wip)'] }).matches('Feature (final)'), false);
  assert.equal(compileMatcher({ regex: ['^GUA-\\d+', '^INC-\\d+'], regexFlags: 'i' }).matches('gua-123 fix'), true);
  assert.equal(compileMatcher({ regex: ['^GUA-\\d+', '^INC-\\d+'], regexFlags: 'i' }).matches('inc-456 fix'), true);
  assert.equal(compileMatcher({ regex: ['^GUA-\\d+', '^INC-\\d+'], regexFlags: 'i' }).matches('chore: deps'), false);
  assert.throws(() => compileMatcher({ regex: ['^ok$', '[unclosed'] }), /Invalid regular expression/);
});

test('CLI preview accepts multiple --contains, --exact, --starts-with, --ends-with, --regex without overriding', () => {
  const env = createTestEnv();
  try {
    const target = 'C:\\Source\\IAG\\recover-workflows';
    env.seedLocalWorkspace('hash-multi', target, [
      { id: 'm-1', title: 'ExactOne' },
      { id: 'm-2', title: 'has-alpha-mid' },
      { id: 'm-3', title: 'has-beta-mid' },
      { id: 'm-4', title: 'pre1-item' },
      { id: 'm-5', title: 'pre2-item' },
      { id: 'm-6', title: 'item-suf1' },
      { id: 'm-7', title: 'item-suf2' },
      { id: 'm-8', title: 'TICKET-101' },
      { id: 'm-9', title: 'BUG-202' },
      { id: 'm-10', title: 'KeepMe' },
    ]);

    const res = runCli(
      [
        '--action', 'preview',
        '--folder', target,
        '--exact', 'ExactOne',
        '--contains', 'alpha',
        '--contains', 'beta',
        '--starts-with', 'pre1',
        '--starts-with', 'pre2',
        '--ends-with', 'suf1',
        '--ends-with', 'suf2',
        '--regex', '^TICKET-\\d+$',
        '--regex', '^BUG-\\d+$',
        '--json',
      ],
      env.overrides
    );
    assert.equal(res.matchedCount, 9);
    const titles = new Set(res.sessions.map((s) => s.title));
    assert.equal(titles.has('KeepMe'), false);
    for (const expected of ['ExactOne', 'has-alpha-mid', 'has-beta-mid', 'pre1-item', 'pre2-item', 'item-suf1', 'item-suf2', 'TICKET-101', 'BUG-202']) {
      assert.ok(titles.has(expected), `Expected ${expected} to be matched`);
    }
  } finally {
    env.cleanup();
  }
});

test('help / no arguments returns help cleanly without side effects', () => {
  const res = runCli([]);
  assert.equal(res.action, 'help');
});

test('Local harness: preview, mandatory backup, selective delete, verification, restore, and cleanup', () => {
  const env = createTestEnv();
  try {
    const target = 'C:\\Source\\IAG\\recover-workflows';
    const other = 'C:\\Source\\IAG\\other-repo';

    env.seedLocalWorkspace('hash-target', target, [
      { id: 'loc-1', title: 'test: login flow', withEditing: true },
      { id: 'loc-2', title: 'test: logout flow' },
      { id: 'loc-3', title: 'Keep this session' },
    ]);
    env.seedLocalWorkspace('hash-other', other, [
      { id: 'other-1', title: 'test: unrelated repo' },
    ]);

    // Dry-run preview
    const preview = runCli(['--action', 'preview', '--folder', target, '--starts-with', 'test:', '--json'], env.overrides);
    assert.equal(preview.resolvedHarness, 'local');
    assert.equal(preview.matchedCount, 2);

    // Delete without --confirm must fail
    assert.throws(
      () => runCli(['--action', 'delete', '--folder', target, '--starts-with', 'test:', '--json'], env.overrides),
      /--confirm/
    );

    // Delete with --confirm
    const del = runCli(['--action', 'delete', '--folder', target, '--starts-with', 'test:', '--confirm', '--json'], env.overrides);
    assert.equal(del.ok, true);
    assert.equal(del.verification.ok, true);
    assert.equal(del.verification.remainingLocalCount, 1);
    assert.ok(fs.existsSync(del.backupDir), 'Backup must be retained after deletion');

    // Unrelated folder must remain untouched
    const otherAfter = runCli(['--action', 'list', '--folder', other, '--json'], env.overrides);
    assert.equal(otherAfter.matchedCount, 1);

    // Restore from backup
    const restored = runCli(['--action', 'restore', '--backup', del.backupDir, '--json'], env.overrides);
    assert.equal(restored.ok, true);
    assert.equal(restored.restored.local.length, 2);

    const targetAfterRestore = runCli(['--action', 'list', '--folder', target, '--json'], env.overrides);
    assert.equal(targetAfterRestore.matchedCount, 3);

    // Cleanup requires --confirm
    assert.throws(
      () => runCli(['--action', 'cleanup', '--backup', del.backupDir, '--json'], env.overrides),
      /--confirm/
    );
    const cleaned = runCli(['--action', 'cleanup', '--backup', del.backupDir, '--confirm', '--json'], env.overrides);
    assert.equal(cleaned.ok, true);
    assert.equal(fs.existsSync(del.backupDir), false);
  } finally {
    env.cleanup();
  }
});

test('Copilot harness: backup, delete, verify, restore, and cleanup', () => {
  const env = createTestEnv();
  try {
    const target = 'C:\\Source\\IAG\\recover-workflows';
    const other = 'C:\\Source\\IAG\\other-repo';

    env.seedCopilotSession({ id: 'cop-1', sdkId: 'sdk-1', folder: target, title: 'Debug workflow error' });
    env.seedCopilotSession({ id: 'cop-2', sdkId: 'sdk-2', folder: target, title: 'Production release' });
    env.seedCopilotSession({ id: 'cop-other', sdkId: 'sdk-other', folder: other, title: 'Debug other repo' });

    const del = runCli(
      ['--action', 'delete', '--folder', target, '--harness', 'copilot', '--contains', 'Debug', '--confirm', '--json'],
      env.overrides
    );
    assert.equal(del.ok, true);
    assert.equal(del.verification.ok, true);
    assert.equal(del.verification.remainingCopilotCount, 1);

    // Unrelated repo session must still exist
    const otherList = runCli(['--action', 'list', '--folder', other, '--json'], env.overrides);
    assert.equal(otherList.matchedCount, 1);

    // Restore Copilot session
    const res = runCli(['--action', 'restore', '--backup', del.backupDir, '--json'], env.overrides);
    assert.equal(res.ok, true);
    assert.equal(res.restored.copilot.length, 1);

    const afterRestore = runCli(['--action', 'list', '--folder', target, '--harness', 'copilot', '--json'], env.overrides);
    assert.equal(afterRestore.matchedCount, 2);
  } finally {
    env.cleanup();
  }
});

test('Cross-harness isolation: deleting one harness never affects the other; harness=both handles both', () => {
  const env = createTestEnv();
  try {
    const target = 'C:\\Source\\IAG\\recover-workflows';
    env.seedLocalWorkspace('hash-1', target, [
      { id: 'loc-a', title: 'shared-name' },
    ]);
    env.seedCopilotSession({ id: 'cop-a', folder: target, title: 'shared-name' });

    // auto detects both
    const previewAuto = runCli(['--action', 'preview', '--folder', target, '--harness', 'auto', '--json'], env.overrides);
    assert.equal(previewAuto.resolvedHarness, 'both');
    assert.equal(previewAuto.matchedCount, 2);

    // Delete local only -> copilot must remain intact
    const delLocal = runCli(
      ['--action', 'delete', '--folder', target, '--harness', 'local', '--all', '--confirm', '--json'],
      env.overrides
    );
    assert.equal(delLocal.ok, true);

    const remaining = runCli(['--action', 'list', '--folder', target, '--harness', 'auto', '--json'], env.overrides);
    assert.equal(remaining.resolvedHarness, 'copilot');
    assert.equal(remaining.matchedCount, 1);
    assert.equal(remaining.sessions[0].harness, 'copilot');

    // Restore local, then delete both
    runCli(['--action', 'restore', '--backup', delLocal.backupDir, '--json'], env.overrides);
    const delBoth = runCli(
      ['--action', 'delete', '--folder', target, '--harness', 'both', '--exact', 'shared-name', '--confirm', '--json'],
      env.overrides
    );
    assert.equal(delBoth.ok, true);
    assert.equal(delBoth.results.length, 2);

    // Verify both backups exist (creating new backup never deletes existing backups)
    const backups = listBackups( { backupRoot: env.overrides.backupRoot } );
    assert.equal(backups.length, 2);

    const afterDelBoth = runCli(['--action', 'list', '--folder', target, '--harness', 'both', '--json'], env.overrides);
    assert.equal(afterDelBoth.matchedCount, 0);

    // Restore both
    const restoreBoth = runCli(['--action', 'restore', '--backup', delBoth.backupDir, '--json'], env.overrides);
    assert.equal(restoreBoth.restored.local.length, 1);
    assert.equal(restoreBoth.restored.copilot.length, 1);
  } finally {
    env.cleanup();
  }
});

test('Tampered backup fails verification and aborts restore safely', () => {
  const env = createTestEnv();
  try {
    const target = 'C:\\Source\\IAG\\recover-workflows';
    env.seedLocalWorkspace('hash-1', target, [{ id: 'loc-1', title: 'Important chat' }]);

    const del = runCli(['--action', 'delete', '--folder', target, '--all', '--confirm', '--json'], env.overrides);
    assert.equal(del.ok, true);

    // Tamper with backed-up session file
    const backedUpFile = path.join(del.backupDir, 'local', 'hash-1', 'loc-1', 'loc-1.jsonl');
    fs.appendFileSync(backedUpFile, 'corrupted');

    const v = verifyBackup(del.backupDir);
    assert.equal(v.ok, false);
    assert.match(v.error, /Checksum mismatch/);
    assert.throws(() => restoreFromBackup({}, del.backupDir), /backup verification failed/);
  } finally {
    env.cleanup();
  }
});
