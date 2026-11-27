'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const E = require('../munjiz-engine.js');

test('computeCoreDataSignature ignores UI navigation but detects every domain edit', () => {
  const defs = E.buildDefaultData('2026-11-27');
  const base = {
    lang: 'ar',
    theme: 'dark',
    textAlignMode: 'auto',
    ambientPreset: 'rain',
    upcomingAlertEnabled: true,
    soundAlertsEnabled: true,
    currentView: 'split',
    splitSubLayout: 'both',
    lastSaved: 1000,
    tasks: defs.defaultTasks.map((t) => E.normalizeTask(t, defs.defaultTasks)),
    projects: defs.defaultProjects.map(E.normalizeProject),
    goals: defs.defaultGoals.map(E.normalizeGoal),
    habits: defs.defaultHabits.map((h) => E.normalizeHabit(h, defs.defaultHabits, '2026-11-27')),
    categories: defs.defaultCategories,
    focusSessions: [],
    weeklyReview: { steps: [false, false, false, false], lastCompletedAt: null },
    dailyReflections: {},
    deletedItems: []
  };

  const sig1 = E.computeCoreDataSignature(base);

  // Changing UI-only fields MUST NOT change signature
  const uiChanged = Object.assign({}, base, {
    currentView: 'projects',
    splitSubLayout: 'kanban',
    lastSaved: 9999999,
    isTimerRunning: true
  });
  assert.equal(E.computeCoreDataSignature(uiChanged), sig1);

  // Changing gtdList MUST change signature (fixing old v15 gtdStatus bug!)
  const gtdMoved = JSON.parse(JSON.stringify(base));
  gtdMoved.tasks[0].gtdList = 'projects';
  assert.notEqual(E.computeCoreDataSignature(gtdMoved), sig1);

  // Changing kanbanStatus MUST change signature
  const kanbanMoved = JSON.parse(JSON.stringify(base));
  kanbanMoved.tasks[0].kanbanStatus = 'review';
  assert.notEqual(E.computeCoreDataSignature(kanbanMoved), sig1);

  // Changing habit urgesResisted MUST change signature
  const urgeChanged = JSON.parse(JSON.stringify(base));
  urgeChanged.habits[2].urgesResisted += 1;
  assert.notEqual(E.computeCoreDataSignature(urgeChanged), sig1);

  // Changing project or goal MUST change signature
  const projChanged = JSON.parse(JSON.stringify(base));
  projChanged.projects[0].status = 'completed';
  assert.notEqual(E.computeCoreDataSignature(projChanged), sig1);

  const goalChanged = JSON.parse(JSON.stringify(base));
  goalChanged.goals[0].keyResults[1].currentValue = 15;
  assert.notEqual(E.computeCoreDataSignature(goalChanged), sig1);

  // Changing language/theme preference MUST change signature
  const prefChanged = Object.assign({}, base, { lang: 'en' });
  assert.notEqual(E.computeCoreDataSignature(prefChanged), sig1);
});

test('Calendar-accurate habit streak & legacy {0..6} migration', () => {
  const today = '2026-11-27';
  const yest = '2026-11-26';
  const day2 = '2026-11-25';

  // Legacy {0: true, 1: true, 2: true} recorded on 2026-11-26 should map to 26, 25, 24
  const legacyHabit = E.normalizeHabit({
    id: 'hab_legacy',
    type: 'build',
    title: 'Read',
    history: { 0: true, 1: true, 2: true }
  }, [], yest);

  assert.equal(legacyHabit.historyByDate[yest], true);
  assert.equal(legacyHabit.historyByDate[day2], true);
  assert.equal(legacyHabit.historyByDate['2026-11-24'], true);
  assert.equal(legacyHabit.historyByDate[today], undefined);

  // Active streak remains alive if checked yesterday even before today is checked
  assert.equal(E.computeHabitStreak({ [yest]: true, [day2]: true }, today), 2);
  // Streak increases when today is also checked
  assert.equal(E.computeHabitStreak({ [today]: true, [yest]: true, [day2]: true }, today), 3);
  // Streak breaks if both today and yesterday are missed
  assert.equal(E.computeHabitStreak({ [day2]: true }, today), 0);
});

test('mergeWorkspaces respects deletion tombstones and resolves conflicts cleanly', () => {
  const NOW = Date.now();
  const cloud = {
    lastSaved: NOW - 2000,
    tasks: [
      E.normalizeTask({ id: 't1', title: 'Cloud Newer', trackedSeconds: 100, updatedAt: NOW - 1000 }),
      E.normalizeTask({ id: 't2', title: 'Deleted Locally', trackedSeconds: 50, updatedAt: NOW - 5000 }),
      E.normalizeTask({ id: 't3', title: 'Cloud Only', trackedSeconds: 20, updatedAt: NOW - 3000 })
    ],
    projects: [E.normalizeProject({ id: 'p1', name: 'P1 Cloud', updatedAt: NOW - 4000 })],
    goals: [],
    habits: [E.normalizeHabit({ id: 'h1', type: 'build', title: 'H1', historyByDate: { '2026-11-26': true }, updatedAt: NOW - 4000 })],
    categories: [{ id: 'Work', nameAr: 'العمل', nameEn: 'Work', color: '#2563eb' }],
    deletedItems: []
  };

  const local = {
    lastSaved: NOW - 500,
    tasks: [
      E.normalizeTask({ id: 't1', title: 'Local Older', trackedSeconds: 180, updatedAt: NOW - 4000 }),
      E.normalizeTask({ id: 't4', title: 'Local Only', trackedSeconds: 10, updatedAt: NOW - 500 })
    ],
    projects: [E.normalizeProject({ id: 'p1', name: 'P1 Local Updated', updatedAt: NOW - 600 })],
    goals: [],
    habits: [E.normalizeHabit({ id: 'h1', type: 'build', title: 'H1', historyByDate: { '2026-11-27': true }, updatedAt: NOW - 800 })],
    categories: [{ id: 'Work', nameAr: 'العمل', nameEn: 'Work', color: '#2563eb' }],
    deletedItems: [{ id: 't2', kind: 'task', deletedAt: NOW - 1200 }]
  };

  const merged = E.mergeWorkspaces(cloud, local);
  const taskIds = merged.tasks.map((t) => t.id);

  // t2 MUST stay deleted and NOT be resurrected!
  assert.equal(taskIds.includes('t2'), false);
  assert.equal(taskIds.includes('t3'), true);
  assert.equal(taskIds.includes('t4'), true);

  // t1 picks cloud title (newer updatedAt) AND preserves max trackedSeconds (180)
  const t1 = merged.tasks.find((t) => t.id === 't1');
  assert.equal(t1.title, 'Cloud Newer');
  assert.equal(t1.trackedSeconds, 180);

  // Project picks newer local version
  assert.equal(merged.projects[0].name, 'P1 Local Updated');

  // Habit unions calendar history dates from both devices
  assert.equal(merged.habits[0].historyByDate['2026-11-26'], true);
  assert.equal(merged.habits[0].historyByDate['2026-11-27'], true);
});

test('parseSmartTaskInput parses Arabic & English natural shortcuts accurately', () => {
  const defs = E.buildDefaultData('2026-11-27');
  const st = { categories: defs.defaultCategories, projects: defs.defaultProjects };

  const ar = E.parseSmartTaskInput('مراجعة العرض غداً 10:30 45د #العمل !1 @تركيز', st, '2026-11-27');
  assert.equal(ar.title, 'مراجعة العرض');
  assert.equal(ar.dueDate, '2026-11-28');
  assert.equal(ar.startTime, '10:30');
  assert.equal(ar.endTime, '11:15');
  assert.equal(ar.durationMins, 45);
  assert.equal(ar.priority, 'p1');
  assert.equal(ar.quadrant, 'q1');
  assert.equal(ar.category, 'Work');
  assert.equal(ar.gtdContext, '@deep-work');

  const en = E.parseSmartTaskInput('Team sync today 14:00-15:30 !p2 #Study #sprint', st, '2026-11-27');
  assert.equal(en.title, 'Team sync');
  assert.equal(en.dueDate, '2026-11-27');
  assert.equal(en.startTime, '14:00');
  assert.equal(en.endTime, '15:30');
  assert.equal(en.durationMins, 90);
  assert.equal(en.priority, 'p2');
  assert.equal(en.category, 'Study');
  assert.deepEqual(en.tags, ['sprint']);
});

test('Recurring tasks, schedule conflicts, and OKR auto-progress work accurately', () => {
  const daily = E.normalizeTask({ id: 'r1', title: 'Standup', dueDate: '2026-11-27', recurrence: 'daily' });
  const nextDaily = E.createNextRecurringOccurrence(daily, '2026-11-27');
  assert.equal(nextDaily.dueDate, '2026-11-28');
  assert.equal(nextDaily.completed, false);
  assert.notEqual(nextDaily.id, daily.id);

  // Friday (2026-11-27) -> weekdays recurrence skips Sat/Sun -> Monday 2026-11-30
  const wd = E.normalizeTask({ id: 'r2', title: 'Work', dueDate: '2026-11-27', recurrence: 'weekdays' });
  assert.equal(E.createNextRecurringOccurrence(wd, '2026-11-27').dueDate, '2026-11-30');

  // Schedule conflict & gap analyzer
  const tA = E.normalizeTask({ id: 'a', dueDate: '2026-11-27', startTime: '09:00', endTime: '10:00', durationMins: 60 });
  const tB = E.normalizeTask({ id: 'b', dueDate: '2026-11-27', startTime: '09:30', endTime: '10:15', durationMins: 45 });
  const tC = E.normalizeTask({ id: 'c', dueDate: '2026-11-27', startTime: '11:30', endTime: '12:00', durationMins: 30 });
  const analysis = E.analyzeDailySchedule([tA, tB, tC], '2026-11-27');
  assert.equal(analysis.conflictIds.has('a'), true);
  assert.equal(analysis.conflictIds.has('b'), true);
  assert.equal(analysis.conflictIds.has('c'), false);
  assert.equal(analysis.freeGaps.length, 1);
  assert.equal(analysis.freeGaps[0].gapMins, 75);

  // OKR auto-project calculation
  const proj = E.normalizeProject({ id: 'p_okr', name: 'Launch', milestones: [{ id: 'm1', title: 'M1', done: true }] });
  const pt1 = E.normalizeTask({ id: 'pt1', projectId: 'p_okr', completed: true });
  const pt2 = E.normalizeTask({ id: 'pt2', projectId: 'p_okr', completed: false });
  const goal = E.normalizeGoal({
    id: 'g_okr',
    title: 'Ship',
    keyResults: [
      { id: 'kr1', title: 'Proj', metricType: 'auto_project', linkedProjectId: 'p_okr' }, // 2/3 = 67%
      { id: 'kr2', title: 'Manual', metricType: 'number', startValue: 0, currentValue: 50, targetValue: 100 } // 50%
    ]
  });
  const pct = E.computeGoalProgress(goal, { projects: [proj], tasks: [pt1, pt2] });
  assert.equal(pct, Math.round((67 + 50) / 2));
});

test('MunjizSync pulls newer Google Drive backup on startup & recovers paused timer', async () => {
  const storageMap = new Map();
  const mockLocalStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  };

  const cloudBackup = {
    id: 'primary_workspace',
    lastSaved: 5000000,
    tasks: [E.normalizeTask({ id: 'cloud_task_1', title: 'From Cloud Device', trackedSeconds: 321 })],
    projects: [E.normalizeProject({ id: 'cloud_proj_1', name: 'Cloud Project' })],
    goals: [],
    habits: []
  };

  let uploadedPayloads = [];
  const mockFetch = async (url, opts) => {
    if (String(url).includes('/drive/v3/files?q=')) {
      return { ok: true, status: 200, json: async () => ({ files: [{ id: 'file_123', name: 'munjiz_planner_backup.json', modifiedTime: new Date(5000000).toISOString() }] }) };
    }
    if (String(url).includes('/drive/v3/files/file_123?alt=media')) {
      return { ok: true, status: 200, json: async () => cloudBackup };
    }
    if (String(url).includes('/upload/drive/v3/files')) {
      uploadedPayloads.push(opts && opts.body ? opts.body : '');
      return { ok: true, status: 200, json: async () => ({ id: 'file_123' }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  // Timer crash snapshot left in localStorage with isTimerRunning: true should ALWAYS restore paused
  mockLocalStorage.setItem('munjiz_live_timer_snapshot_v16', JSON.stringify({
    activeTaskId: 'cloud_task_1',
    timerMode: 'countdown',
    countdownRemainingSec: 1234,
    countdownTotalSec: 2700,
    trackedSeconds: 400,
    isTimerRunning: true,
    savedAt: Date.now()
  }));

  const context = {
    MunjizEngine: E,
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Promise,
    Error,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    localStorage: mockLocalStorage,
    navigator: { onLine: true },
    location: { protocol: 'https:', origin: 'https://nouramohamedshouaib-maker.github.io', hostname: 'nouramohamedshouaib-maker.github.io' },
    document: {
      visibilityState: 'visible',
      title: 'Munjiz',
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {}
    },
    fetch: mockFetch,
    addEventListener: () => {}
  };
  context.window = context;
  context.globalThis = context;
  context.state = {
    id: 'primary_workspace',
    lang: 'ar',
    theme: 'dark',
    tasks: [],
    projects: [],
    goals: [],
    habits: [],
    categories: [],
    isTimerRunning: true,
    lastSaved: 1000
  };
  context.oauthConfig = {
    id: 'oauth_config',
    clientId: 'test-client',
    accessToken: 'ya29.valid_mock_token',
    tokenExpiry: Date.now() + 3600 * 1000,
    autoSync: true,
    userEmail: 'user@example.com'
  };

  const syncCode = fs.readFileSync(path.join(__dirname, '..', 'munjiz-sync.js'), 'utf8');
  vm.runInNewContext(syncCode, context);

  // 1. Load local state & verify paused timer recovery
  await context.MunjizSync.loadState();
  assert.equal(context.state.isTimerRunning, false);
  assert.equal(context.state.countdownRemainingSec, 1234);

  // 2. Smart reconcile pulls newer cloud backup rather than overwriting it!
  const pulled = await context.MunjizSync.smartReconcileWithGoogleCloud(false);
  assert.equal(pulled, true);
  assert.equal(context.state.tasks[0].id, 'cloud_task_1');
  assert.equal(context.state.projects[0].id, 'cloud_proj_1');
  assert.equal(uploadedPayloads.length, 0);

  // 3. Real user edit bumps lastSaved and triggers cloud upload
  context.state.tasks[0].gtdList = 'projects';
  context.state.tasks[0].updatedAt = Date.now();
  await context.MunjizSync.saveState(true);
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(uploadedPayloads.length >= 1, true);

  // 4. Offline edit queues into outbox and flushes when back online
  context.navigator.onLine = false;
  const uploadsBeforeOffline = uploadedPayloads.length;
  context.state.tasks[0].completed = true;
  context.state.tasks[0].updatedAt = Date.now() + 50;
  await context.MunjizSync.saveState(true);
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(uploadedPayloads.length, uploadsBeforeOffline);
  assert.ok(mockLocalStorage.getItem('munjiz_offline_outbox_v16'));
  assert.ok(mockLocalStorage.getItem('munjiz_dirty_edits_ts_v16'));

  // Reconnect online and flush outbox
  context.navigator.onLine = true;
  const flushed = await context.MunjizSync.flushOfflineSyncQueue();
  assert.equal(flushed, true);
  assert.equal(uploadedPayloads.length > uploadsBeforeOffline, true);
  assert.equal(mockLocalStorage.getItem('munjiz_offline_outbox_v16'), null);
});

test('In-flight cloud reconcile/poll never clobbers user UI clicks and prehydrate restores view/theme synchronously', async () => {
  const storageMap = new Map();
  const mockLocalStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  };

  mockLocalStorage.setItem('munjiz_workspace_v6_fallback', JSON.stringify({
    id: 'primary_workspace',
    lang: 'en',
    theme: 'light',
    zenMode: true,
    currentView: 'goals',
    splitSubLayout: 'kanban',
    lastSaved: 2000,
    tasks: [E.normalizeTask({ id: 't_local', title: 'Local Work' })]
  }));

  let resolveSlowFetch;
  const staleCloudBackup = {
    id: 'primary_workspace',
    lang: 'ar',
    theme: 'dark',
    zenMode: false,
    currentView: 'split',
    splitSubLayout: 'both',
    lastSaved: 3000,
    tasks: [E.normalizeTask({ id: 't_local', title: 'Cloud Version' })]
  };

  const mockFetch = async (url) => {
    if (String(url).includes('/drive/v3/files?q=')) {
      return { ok: true, status: 200, json: async () => ({ files: [{ id: 'f_1', name: 'munjiz_planner_backup.json', modifiedTime: new Date(9000).toISOString() }] }) };
    }
    if (String(url).includes('/drive/v3/files/f_1?alt=media')) {
      return new Promise((r) => {
        resolveSlowFetch = () => r({ ok: true, status: 200, json: async () => staleCloudBackup });
      });
    }
    return { ok: true, status: 200, json: async () => ({ id: 'f_1' }) };
  };

  let navDomSyncCalls = 0;
  const context = {
    MunjizEngine: E,
    console, Date, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, Promise, Error,
    encodeURIComponent, setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval: () => {},
    localStorage: mockLocalStorage,
    navigator: { onLine: true },
    location: { protocol: 'https:', origin: 'https://nouramohamedshouaib-maker.github.io', hostname: 'nouramohamedshouaib-maker.github.io' },
    document: { visibilityState: 'visible', title: 'Munjiz', getElementById: () => null, querySelectorAll: () => [], addEventListener: () => {} },
    fetch: mockFetch,
    addEventListener: () => {},
    applyNavigationDomOnly: () => { navDomSyncCalls += 1; }
  };
  context.window = context;
  context.globalThis = context;
  context.state = { id: 'primary_workspace', lang: 'ar', theme: 'dark', zenMode: false, currentView: 'split', tasks: [], projects: [], goals: [], habits: [], categories: [], lastSaved: 0 };
  context.oauthConfig = { id: 'oauth_config', clientId: 'test', accessToken: 'ya29.tok', tokenExpiry: Date.now() + 3600000, autoSync: true };

  const syncCode = fs.readFileSync(path.join(__dirname, '..', 'munjiz-sync.js'), 'utf8');
  vm.runInNewContext(syncCode, context);

  // 1. Synchronous prehydration restores saved theme, lang, zenMode & currentView before async loadState
  const didPrehydrate = context.MunjizSync.prehydrateFromLocalSync();
  assert.equal(didPrehydrate, true);
  assert.equal(context.state.lang, 'en');
  assert.equal(context.state.theme, 'light');
  assert.equal(context.state.zenMode, true);
  assert.equal(context.state.currentView, 'goals');

  await context.MunjizSync.loadState();

  // 2. Start in-flight reconcile fetch, then mutate UI state BEFORE fetch resolves
  const reconcilePromise = context.MunjizSync.smartReconcileWithGoogleCloud(false);
  await new Promise((r) => setTimeout(r, 30));

  context.state.lang = 'en';
  context.state.theme = 'light';
  context.state.zenMode = true;
  context.state.currentView = 'gtd';
  await context.MunjizSync.saveState();

  assert.ok(resolveSlowFetch);
  resolveSlowFetch();
  await reconcilePromise;

  // In-flight stale cloud snapshot must NOT revert user's language, theme, zenMode, or active view!
  assert.equal(context.state.lang, 'en');
  assert.equal(context.state.theme, 'light');
  assert.equal(context.state.zenMode, true);
  assert.equal(context.state.currentView, 'gtd');
  assert.equal(navDomSyncCalls, 0);

  // 3. After syncToGoogleDriveNow succeeds with no newer local edits, session dirty flag resets cleanly
  const upOk = await context.MunjizSync.syncToGoogleDriveNow(false, false);
  assert.equal(upOk, true);
  const diag = context.MunjizSync.getSyncDiagnostics();
  assert.equal(diag.hasLocalDirtyEdits, false);
  assert.equal(diag.hasRealUserEditsInCurrentSession, false);
});

test('Perpetual 24/7 Apps Script Bridge syncs automatically even when 60m OAuth token has expired', async () => {
  const storageMap = new Map();
  const mockLocalStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  };

  let bridgeCalls = [];
  let remoteDriveFile = {
    id: 'primary_workspace',
    lastSaved: 8000000,
    tasks: [E.normalizeTask({ id: 'perp_t1', title: 'Perpetual Remote Task', trackedSeconds: 45 })],
    projects: [],
    goals: [],
    habits: []
  };

  const mockFetch = async (url, opts) => {
    if (String(url).startsWith('https://script.google.com/macros/s/test-deploy/exec')) {
      assert.equal(opts.headers['Content-Type'], 'text/plain;charset=utf-8');
      assert.equal(opts.redirect, 'follow');
      const req = JSON.parse(opts.body);
      assert.equal(req.secret, 'mjz_super_secret_12345');
      bridgeCalls.push(req.action);
      if (req.action === 'load') {
        return { ok: true, status: 200, json: async () => ({ ok: true, found: true, cloudData: remoteDriveFile, modifiedTimeMs: remoteDriveFile.lastSaved }) };
      }
      if (req.action === 'save') {
        remoteDriveFile = req.payload;
        return { ok: true, status: 200, json: async () => ({ ok: true, fileId: 'drv_1', modifiedTimeMs: remoteDriveFile.lastSaved }) };
      }
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const context = {
    MunjizEngine: E,
    console, Date, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, Promise, Error,
    encodeURIComponent, setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval: () => {},
    localStorage: mockLocalStorage,
    navigator: { onLine: true },
    location: { protocol: 'https:', origin: 'https://nouramohamedshouaib-maker.github.io', hostname: 'nouramohamedshouaib-maker.github.io' },
    document: { visibilityState: 'visible', title: 'Munjiz', getElementById: () => null, querySelectorAll: () => [], addEventListener: () => {} },
    fetch: mockFetch,
    addEventListener: () => {}
  };
  context.window = context;
  context.globalThis = context;
  context.state = { id: 'primary_workspace', lang: 'ar', theme: 'dark', tasks: [], projects: [], goals: [], habits: [], categories: [], lastSaved: 1000 };
  // Expired OAuth token (> 60m old) + configured Perpetual Apps Script Bridge
  context.oauthConfig = {
    id: 'oauth_config',
    clientId: 'test',
    accessToken: 'ya29.expired_token',
    tokenExpiry: Date.now() - 3600000,
    autoSync: true,
    appsScriptUrl: 'https://script.google.com/macros/s/test-deploy/exec',
    appsScriptSecret: 'mjz_super_secret_12345'
  };

  const syncCode = fs.readFileSync(path.join(__dirname, '..', 'munjiz-sync.js'), 'utf8');
  vm.runInNewContext(syncCode, context);

  assert.equal(context.MunjizSync.isOAuthTokenValid(), false);
  assert.equal(context.MunjizSync.isAppsScriptConfigured(), true);

  await context.MunjizSync.loadState();
  const pulled = await context.MunjizSync.smartReconcileWithGoogleCloud(false);
  assert.equal(pulled, true);
  assert.equal(context.state.tasks[0].id, 'perp_t1');
  assert.equal(bridgeCalls.includes('load'), true);

  // Edit locally and save -> auto-uploads seamlessly via Apps Script despite expired OAuth token!
  context.state.tasks[0].title = 'Updated Without 60m Re-Auth';
  context.state.tasks[0].updatedAt = Date.now();
  await context.MunjizSync.saveState(true);
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(bridgeCalls.includes('save'), true);
  assert.equal(remoteDriveFile.tasks[0].title, 'Updated Without 60m Re-Auth');
  assert.equal(context.MunjizSync.getSyncDiagnostics().hasLocalDirtyEdits, false);
  assert.equal(context.MunjizSync.getSyncDiagnostics().hasRealUserEditsInCurrentSession, false);
});

test('Quick-close local dirty outbox edits are never overwritten even if cloud timestamp is newer', async () => {
  const storageMap = new Map();
  const mockLocalStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  };

  // Simulate user edited & closed immediately before upload finished (`dirtyTs = 5000`)
  const localOutbox = {
    id: 'primary_workspace',
    lastSaved: 5000,
    tasks: [
      E.normalizeTask({ id: 't_shared', title: 'Old Title', trackedSeconds: 100, updatedAt: 4000 }),
      E.normalizeTask({ id: 't_quick_close', title: 'Added Before Instant Close', trackedSeconds: 0, updatedAt: 5000 })
    ],
    projects: [],
    goals: [],
    habits: []
  };
  mockLocalStorage.setItem('munjiz_offline_outbox_v16', JSON.stringify(localOutbox));
  mockLocalStorage.setItem('munjiz_dirty_edits_ts_v16', '5000');

  // Meanwhile cloud already had a newer edit (`lastSaved = 6000`) from another device
  let uploadedSnapshot = null;
  let cloudSnapshot = {
    id: 'primary_workspace',
    lastSaved: 6000,
    tasks: [
      E.normalizeTask({ id: 't_shared', title: 'Other Device Task Edit', trackedSeconds: 50, updatedAt: 6000 })
    ],
    projects: [],
    goals: [],
    habits: []
  };

  const mockFetch = async (url, opts) => {
    if (String(url).startsWith('https://script.google.com/macros/s/test-deploy/exec')) {
      const req = JSON.parse(opts.body);
      if (req.action === 'load') {
        return { ok: true, status: 200, json: async () => ({ ok: true, found: true, cloudData: cloudSnapshot, modifiedTimeMs: 6000 }) };
      }
      if (req.action === 'save') {
        uploadedSnapshot = req.payload;
        cloudSnapshot = req.payload;
        return { ok: true, status: 200, json: async () => ({ ok: true, fileId: 'drv_1', modifiedTimeMs: uploadedSnapshot.lastSaved }) };
      }
    }
    throw new Error('Unexpected URL');
  };

  const context = {
    MunjizEngine: E,
    console, Date, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, Promise, Error,
    encodeURIComponent, setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval: () => {},
    localStorage: mockLocalStorage,
    navigator: { onLine: true },
    location: { protocol: 'https:', origin: 'https://nouramohamedshouaib-maker.github.io', hostname: 'nouramohamedshouaib-maker.github.io' },
    document: { visibilityState: 'visible', title: 'Munjiz', getElementById: () => null, querySelectorAll: () => [], addEventListener: () => {} },
    fetch: mockFetch,
    addEventListener: () => {}
  };
  context.window = context;
  context.globalThis = context;
  context.state = { id: 'primary_workspace', lang: 'ar', theme: 'dark', tasks: [], projects: [], goals: [], habits: [], categories: [], lastSaved: 0 };
  context.oauthConfig = {
    id: 'oauth_config',
    clientId: 'test',
    autoSync: true,
    lastCloudSync: 3000,
    appsScriptUrl: 'https://script.google.com/macros/s/test-deploy/exec',
    appsScriptSecret: 'mjz_super_secret_12345'
  };

  const syncCode = fs.readFileSync(path.join(__dirname, '..', 'munjiz-sync.js'), 'utf8');
  vm.runInNewContext(syncCode, context);

  await context.MunjizSync.loadState();
  await context.MunjizSync.smartReconcileWithGoogleCloud(false);

  // BOTH edits must survive: local task added right before instant close AND remote device update + max trackedSeconds!
  const taskIds = context.state.tasks.map((t) => t.id);
  assert.equal(taskIds.includes('t_quick_close'), true);
  assert.equal(taskIds.includes('t_shared'), true);
  assert.equal(context.state.tasks.find((t) => t.id === 't_shared').title, 'Other Device Task Edit');
  assert.equal(context.state.tasks.find((t) => t.id === 't_shared').trackedSeconds, 100);
  assert.ok(uploadedSnapshot && uploadedSnapshot.tasks.some((t) => t.id === 't_quick_close'));
});

test('Bilingual signature tracking, nested schedule overlap, kanban normalization & reflection merge', () => {
  // 1. normalizeTask fixes !completed && kanbanStatus === 'done'
  const norm = E.normalizeTask({ id: 'k1', title: 'Incomplete', completed: false, kanbanStatus: 'done' });
  assert.equal(norm.kanbanStatus, 'todo');

  // 2. computeCoreDataSignature detects English-only edits on task notes, project/goal descriptions, and habit laws
  const defs = E.buildDefaultData('2026-11-27');
  const baseState = {
    tasks: defs.defaultTasks.map((t) => ({ ...t })),
    projects: defs.defaultProjects.map((p) => ({ ...p })),
    goals: defs.defaultGoals.map((g) => ({ ...g })),
    habits: defs.defaultHabits.map((h) => ({ ...h })),
    categories: defs.defaultCategories
  };
  const sigBase = E.computeCoreDataSignature(baseState);

  const s1 = JSON.parse(JSON.stringify(baseState));
  s1.tasks[0].notesEn = 'Updated English notes';
  assert.notEqual(E.computeCoreDataSignature(s1), sigBase);

  const s2 = JSON.parse(JSON.stringify(baseState));
  s2.projects[0].descriptionEn = 'Updated English project desc';
  assert.notEqual(E.computeCoreDataSignature(s2), sigBase);

  const s3 = JSON.parse(JSON.stringify(baseState));
  s3.habits[0].law1ObviousEn = 'Updated English habit cue';
  assert.notEqual(E.computeCoreDataSignature(s3), sigBase);

  // 3. Nested long-block overlap: A(09:00-12:00), B(09:30-10:00), C(10:30-11:00) -> all conflict, 0 free gaps
  const tA = E.normalizeTask({ id: 'longA', dueDate: '2026-11-27', startTime: '09:00', endTime: '12:00', durationMins: 180 });
  const tB = E.normalizeTask({ id: 'shortB', dueDate: '2026-11-27', startTime: '09:30', endTime: '10:00', durationMins: 30 });
  const tC = E.normalizeTask({ id: 'shortC', dueDate: '2026-11-27', startTime: '10:30', endTime: '11:00', durationMins: 30 });
  const nested = E.analyzeDailySchedule([tA, tB, tC], '2026-11-27');
  assert.equal(nested.conflictIds.has('longA'), true);
  assert.equal(nested.conflictIds.has('shortB'), true);
  assert.equal(nested.conflictIds.has('shortC'), true);
  assert.equal(nested.freeGaps.length, 0);

  // 4. mergeWorkspaces keeps newer dailyReflection per date by completedAt
  const merged = E.mergeWorkspaces(
    { lastSaved: 5000, dailyReflections: { '2026-11-27': { energy: 5, highlight: 'Cloud newer', completedAt: 9000 } } },
    { lastSaved: 6000, dailyReflections: { '2026-11-27': { energy: 2, highlight: 'Local older', completedAt: 4000 } } }
  );
  assert.equal(merged.dailyReflections['2026-11-27'].highlight, 'Cloud newer');
});


