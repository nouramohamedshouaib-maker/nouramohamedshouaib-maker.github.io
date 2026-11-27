/* ==========================================================================
 * MUNJIZ PRO SYNC & FOCUS TIMER ENGINE (munjiz-sync.js)
 * - Unified Multi-Tier Persistence: IndexedDB + LocalStorage + Disk File Handle
 * - Pull-First & Tombstone-Aware 2-Way Google Drive Auto-Sync + Silent Renewal
 * - Cross-Tab BroadcastChannel Real-Time Sync (no echo / no timer hijack)
 * - Drift-Free Wall-Clock Focus Timer + Pomodoro Cycles + Crash Recovery
 * ========================================================================== */
(function (root) {
  'use strict';

  const E = root.MunjizEngine;
  if (!E) {
    console.error('[MunjizSync] MunjizEngine must load before munjiz-sync.js');
    return;
  }

  const DEFAULT_GOOGLE_CLIENT_ID = '840816100126-70sj7pkum9muemp8aik12tdrg6giu2lu.apps.googleusercontent.com';
  const DRIVE_BACKUP_FILENAME = 'munjiz_planner_backup.json';
  const LEGACY_BACKUP_FILENAMES = ['munjiz_planner_backup.json', 'munjiz_planner_backup_v14.json', 'munjiz_planner_backup_v1.json'];
  const IDB_NAME = 'MunjizPersistentDB';
  const IDB_VERSION = 1;
  const IDB_STORE = 'app_state';
  const OAUTH_STORAGE_KEY = 'munjiz_oauth_config_v4';
  const LEGACY_OAUTH_KEY = 'munjiz_oauth_config_v3';
  const LOCAL_FALLBACK_KEY = 'munjiz_workspace_v6_fallback';
  const LIVE_TIMER_SNAPSHOT_KEY = 'munjiz_live_timer_snapshot_v16';
  const LEGACY_TIMER_SNAPSHOT_KEY = 'munjiz_live_timer_snapshot_v14';
  const OFFLINE_OUTBOX_KEY = 'munjiz_offline_outbox_v16';
  const DIRTY_EDITS_TS_KEY = 'munjiz_dirty_edits_ts_v16';
  const TAB_INSTANCE_ID = 'tab_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);

  const syncChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('munjiz_realtime_sync') : null;

  let silentRefreshPromise = null;
  let periodicSyncHeartbeat = null;
  let remotePollInterval = null;
  let proactiveTokenTimer = null;
  let autoSyncDebounceTimer = null;
  let lastTickWallClock = 0;
  let lastCheckpointIdbMs = 0;
  let activeSessionAccumSec = 0;
  let activeSessionTaskId = null;

  let hasLocalDirtyEdits = false;
  let hasRealUserEditsInCurrentSession = false;
  let hasFinishedInitialLocalLoad = false;
  let isBootstrappingApp = true;
  let isUiNavigationOnly = false;
  let isInternalStateLoadOrRestore = false;
  let localMutationEpoch = 0;
  let lastLocalUiMutationAt = 0;
  let lastSavedDataSignature = null;
  let lastKnownCloudModifiedMs = 0;
  let pendingPostAuthAction = null;
  let isCloudSyncInProgress = false;
  let lastSyncError = null;
  let lastSyncBadgeStatus = 'saved_local';
  let lastSilentRefreshAttemptAt = 0;

  function hasSavedGoogleConnection() {
    return Boolean(
      root.oauthConfig &&
      (root.oauthConfig.userEmail || root.oauthConfig.lastCloudSync || root.oauthConfig.driveFileId || root.oauthConfig.accessToken)
    );
  }

  function isAppsScriptConfigured() {
    const cfg = root.oauthConfig;
    return Boolean(
      cfg &&
      typeof cfg.appsScriptUrl === 'string' &&
      cfg.appsScriptUrl.trim().startsWith('https://script.google.com/') &&
      typeof cfg.appsScriptSecret === 'string' &&
      cfg.appsScriptSecret.trim().length >= 8
    );
  }

  function generateRandomSyncSecret() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let out = 'mjz_';
    for (let i = 0; i < 28; i++) {
      out += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return out;
  }

  function generateAppsScriptCode(secretVal) {
    const sec = (secretVal || (root.oauthConfig && root.oauthConfig.appsScriptSecret) || generateRandomSyncSecret()).trim();
    return `const MUNJIZ_SYNC_SECRET = ${JSON.stringify(sec)};
const BACKUP_FILE_NAME = 'munjiz_planner_backup.json';

function jsonReply(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return jsonReply({ ok: true, service: 'Munjiz Perpetual Drive Bridge' });
}

function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const req = JSON.parse(raw);
    if (!req || req.secret !== MUNJIZ_SYNC_SECRET) {
      return jsonReply({ ok: false, error: 'Unauthorized' });
    }
    const targetName = req.fileName || BACKUP_FILE_NAME;
    const files = DriveApp.getFilesByName(targetName);
    let targetFile = null;
    while (files.hasNext()) {
      const f = files.next();
      if (!targetFile || f.getLastUpdated().getTime() > targetFile.getLastUpdated().getTime()) {
        targetFile = f;
      }
    }

    if (req.action === 'load') {
      if (!targetFile) {
        return jsonReply({ ok: true, found: false, cloudData: null, modifiedTimeMs: 0 });
      }
      const txt = targetFile.getBlob().getDataAsString('UTF-8');
      const parsed = txt ? JSON.parse(txt) : null;
      return jsonReply({
        ok: true,
        found: Boolean(parsed),
        cloudData: parsed,
        modifiedTimeMs: targetFile.getLastUpdated().getTime()
      });
    }

    if (req.action === 'save') {
      const bodyStr = JSON.stringify(req.payload || {});
      if (targetFile) {
        targetFile.setContent(bodyStr);
      } else {
        targetFile = DriveApp.createFile(targetName, bodyStr, MimeType.PLAIN_TEXT);
      }
      return jsonReply({
        ok: true,
        fileId: targetFile.getId(),
        modifiedTimeMs: targetFile.getLastUpdated().getTime()
      });
    }

    return jsonReply({ ok: false, error: 'Unknown action' });
  } catch (err) {
    return jsonReply({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}`;
  }

  function getUtf8ByteLength(str) {
    if (!str) return 0;
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str).length;
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) bytes += 1;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xD800 && c <= 0xDBFF) { bytes += 4; i++; }
      else bytes += 3;
    }
    return bytes;
  }

  async function callAppsScriptBridge(action, payloadObj, useKeepalive) {
    if (!isAppsScriptConfigured()) {
      throw new Error('Apps Script Bridge not configured');
    }
    const url = root.oauthConfig.appsScriptUrl.trim();
    const secret = root.oauthConfig.appsScriptSecret.trim();
    const body = JSON.stringify({
      secret,
      action,
      fileName: DRIVE_BACKUP_FILENAME,
      payload: payloadObj || null
    });
    const fetchOpts = {
      method: 'POST',
      mode: 'cors',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body
    };
    if (useKeepalive && getUtf8ByteLength(body) < 62000) {
      fetchOpts.keepalive = true;
    }
    const res = await fetch(url, fetchOpts);
    if (!res.ok) {
      throw new Error(`Apps Script HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!data || data.ok === false) {
      throw new Error((data && data.error) || 'Apps Script error');
    }
    return data;
  }

  async function configureAppsScriptSync(urlVal, secretVal, testNow) {
    if (!root.oauthConfig) return false;
    root.oauthConfig.appsScriptUrl = String(urlVal || '').trim();
    root.oauthConfig.appsScriptSecret = String(secretVal || '').trim();
    root.oauthConfig.autoSync = true;
    await saveOAuthConfig();
    renderGoogleAccountUI();
    updateSyncStatusBadge(isAppsScriptConfigured() ? 'synced_perpetual' : 'saved_local');
    if (testNow && isAppsScriptConfigured()) {
      return await smartReconcileWithGoogleCloud(true, { isSignInFlow: false });
    }
    return true;
  }

  function waitForGoogleGsi(timeoutMs) {
    if (typeof window === 'undefined') return Promise.resolve(false);
    if (window.google && window.google.accounts && window.google.accounts.oauth2) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const start = Date.now();
      const limit = Number(timeoutMs) || 3500;
      const timer = setInterval(() => {
        if (window.google && window.google.accounts && window.google.accounts.oauth2) {
          clearInterval(timer);
          resolve(true);
        } else if (Date.now() - start >= limit) {
          clearInterval(timer);
          resolve(false);
        }
      }, 120);
    });
  }

  // Clean obsolete v14 dirty keys that caused false dirty flags
  try {
    localStorage.removeItem('munjiz_dirty_edits_ts_v14');
    localStorage.removeItem('munjiz_offline_outbox_v14');
  } catch (e) {}

  let lastSavedCheckpointJson = '';
  let deferredSaveTimerId = null;

  function safeLocalSetRaw(key, rawString) {
    try {
      localStorage.setItem(key, rawString);
      return true;
    } catch (err) {
      return false;
    }
  }

  function safeLocalSet(key, val) {
    try {
      localStorage.setItem(key, typeof val === 'string' ? val : JSON.stringify(val));
      return true;
    } catch (err) {
      return false;
    }
  }

  function safeLocalGet(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (err) {
      return null;
    }
  }

  let cachedDbPromise = null;

  function openMunjizDB() {
    if (cachedDbPromise) return cachedDbPromise;
    cachedDbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        return reject(new Error('IndexedDB not supported'));
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cachedDbPromise = null;
          reject(new Error('IndexedDB open timeout'));
        }
      }, 600);
      try {
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = (e) => {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            const db = e.target.result;
            db.onclose = () => { cachedDbPromise = null; };
            db.onversionchange = () => { db.close(); cachedDbPromise = null; };
            resolve(db);
          }
        };
        req.onerror = (e) => {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            cachedDbPromise = null;
            reject(e.target.error || new Error('IndexedDB error'));
          }
        };
        req.onblocked = () => {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            cachedDbPromise = null;
            reject(new Error('IndexedDB blocked'));
          }
        };
      } catch (err) {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          cachedDbPromise = null;
          reject(err);
        }
      }
    });
    return cachedDbPromise;
  }

  async function idbPutRecord(record) {
    try {
      const db = await openMunjizDB();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(false), 600);
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(record);
        tx.oncomplete = () => { clearTimeout(timer); resolve(true); };
        tx.onerror = (e) => { clearTimeout(timer); reject(e.target.error); };
      });
    } catch (err) {}
  }

  async function idbGetRecord(key) {
    try {
      const db = await openMunjizDB();
      return await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 600);
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => { clearTimeout(timer); resolve(req.result || null); };
        req.onerror = () => { clearTimeout(timer); resolve(null); };
      });
    } catch (err) {
      return null;
    }
  }

  function getActiveClientId() {
    const inputClient = document.getElementById('inputGoogleClientId');
    const fromInput = inputClient && inputClient.value ? inputClient.value.trim() : '';
    const fromConfig = (root.oauthConfig && root.oauthConfig.clientId) ? String(root.oauthConfig.clientId).trim() : '';
    return fromInput || fromConfig || DEFAULT_GOOGLE_CLIENT_ID;
  }

  async function saveOAuthConfig() {
    if (!root.oauthConfig) return;
    if (!root.oauthConfig.clientId) {
      root.oauthConfig.clientId = getActiveClientId();
    }
    root.oauthConfig.id = 'oauth_config';
    safeLocalSet(OAUTH_STORAGE_KEY, root.oauthConfig);
    await idbPutRecord(JSON.parse(JSON.stringify(root.oauthConfig)));
  }

  function markDirtyEdit(ts) {
    const stamp = Number(ts || Date.now());
    hasLocalDirtyEdits = true;
    safeLocalSet(DIRTY_EDITS_TS_KEY, String(stamp));
  }

  function clearDirtyEdit() {
    hasLocalDirtyEdits = false;
    try {
      localStorage.removeItem(DIRTY_EDITS_TS_KEY);
      localStorage.removeItem(OFFLINE_OUTBOX_KEY);
    } catch (e) {}
    if (root.state) {
      root.state.pendingOfflineCloudSync = false;
    }
  }

  function getSavedDirtyTimestamp() {
    try {
      const v = Number(localStorage.getItem(DIRTY_EDITS_TS_KEY) || 0);
      return Number.isFinite(v) ? v : 0;
    } catch (e) {
      return 0;
    }
  }

  function runWithoutDirtyTracking(fn) {
    const prev = isUiNavigationOnly;
    isUiNavigationOnly = true;
    try {
      return fn();
    } finally {
      isUiNavigationOnly = prev;
    }
  }

  function hydrateWorkspaceIntoState(rawObj, defaultsRef) {
    const defs = defaultsRef || E.buildDefaultData();
    const refIso = E.getLocalIsoDate(rawObj && rawObj.lastSaved ? new Date(Number(rawObj.lastSaved)) : new Date());

    const normTasks = Array.isArray(rawObj && rawObj.tasks)
      ? rawObj.tasks.map((t) => E.normalizeTask(t, defs.defaultTasks))
      : defs.defaultTasks.map((t) => E.normalizeTask(t, defs.defaultTasks));

    const normHabits = Array.isArray(rawObj && rawObj.habits)
      ? rawObj.habits.map((h) => E.normalizeHabit(h, defs.defaultHabits, refIso))
      : defs.defaultHabits.map((h) => E.normalizeHabit(h, defs.defaultHabits, refIso));

    const normProjects = Array.isArray(rawObj && rawObj.projects)
      ? rawObj.projects.map(E.normalizeProject)
      : defs.defaultProjects.map(E.normalizeProject);

    const normGoals = Array.isArray(rawObj && rawObj.goals)
      ? rawObj.goals.map(E.normalizeGoal)
      : defs.defaultGoals.map(E.normalizeGoal);

    const categories = Array.isArray(rawObj && rawObj.categories) && rawObj.categories.length > 0
      ? rawObj.categories
      : (root.state && Array.isArray(root.state.categories) && root.state.categories.length > 0
        ? root.state.categories
        : defs.defaultCategories);

    root.state = Object.assign({}, root.state, rawObj || {}, {
      id: 'primary_workspace',
      schemaVersion: E.SCHEMA_VERSION,
      isTimerRunning: false,
      isTimerFloating: false,
      tasks: normTasks,
      habits: normHabits,
      projects: normProjects,
      goals: normGoals,
      categories,
      focusSessions: Array.isArray(rawObj && rawObj.focusSessions) ? rawObj.focusSessions.slice(0, 500) : (root.state.focusSessions || []),
      dailyReflections: (rawObj && rawObj.dailyReflections && typeof rawObj.dailyReflections === 'object') ? rawObj.dailyReflections : (root.state.dailyReflections || {}),
      deletedItems: E.pruneTombstones((rawObj && rawObj.deletedItems) || root.state.deletedItems || []),
      weeklyReview: (rawObj && rawObj.weeklyReview) || root.state.weeklyReview || { steps: [false, false, false, false], lastCompletedAt: null },
      pomodoroSettings: Object.assign(
        { focusMins: 25, shortBreakMins: 5, longBreakMins: 15, cyclesBeforeLong: 4, autoStartBreaks: false },
        (root.state && root.state.pomodoroSettings) || {},
        (rawObj && rawObj.pomodoroSettings) || {}
      ),
      pomodoroPhase: (rawObj && rawObj.pomodoroPhase) || (root.state && root.state.pomodoroPhase) || 'focus',
      pomodoroCycle: Number((rawObj && rawObj.pomodoroCycle) || (root.state && root.state.pomodoroCycle) || 1),
      lastSaved: Number((rawObj && rawObj.lastSaved) || 0)
    });

    if (!root.state.cleanedDefault780Bug) {
      const firstDefault = root.state.tasks.find((t) => t.id === 'task_1700000000001');
      if (firstDefault && Number(firstDefault.trackedSeconds) >= 780) {
        firstDefault.trackedSeconds = Math.max(0, Number(firstDefault.trackedSeconds) - 780);
      }
      root.state.cleanedDefault780Bug = true;
    }

    if (!root.state.activeTaskId || !root.state.tasks.some((t) => t.id === root.state.activeTaskId)) {
      root.state.activeTaskId = root.state.tasks[0] ? root.state.tasks[0].id : null;
    }
  }

  function prehydrateFromLocalSync() {
    try {
      const localSnap = safeLocalGet(LOCAL_FALLBACK_KEY);
      const outboxSnap = safeLocalGet(OFFLINE_OUTBOX_KEY);
      const dirtyTs = getSavedDirtyTimestamp();
      const candidates = [localSnap, (dirtyTs > 0 && outboxSnap) ? outboxSnap : null].filter((x) => x && typeof x === 'object');
      if (candidates.length === 0) return false;
      candidates.sort((a, b) => Number(b.lastSaved || 0) - Number(a.lastSaved || 0));
      hydrateWorkspaceIntoState(candidates[0], E.buildDefaultData());
      return true;
    } catch (e) {
      return false;
    }
  }

  function persistLiveTimerCheckpoint(forceIdb, skipWorkspaceMirror) {
    const st = root.state;
    if (!st || !hasFinishedInitialLocalLoad || isInternalStateLoadOrRestore) return;

    const activeTask = Array.isArray(st.tasks)
      ? (st.tasks.find((t) => t.id === st.activeTaskId) || st.tasks[0])
      : null;

    const checkpoint = {
      activeTaskId: activeTask ? activeTask.id : st.activeTaskId,
      timerMode: st.timerMode || 'countdown',
      pomodoroPhase: st.pomodoroPhase || 'focus',
      pomodoroCycle: Number(st.pomodoroCycle || 1),
      countdownRemainingSec: Number(st.countdownRemainingSec ?? 2700),
      countdownTotalSec: Number(st.countdownTotalSec ?? 2700),
      trackedSeconds: activeTask ? Number(activeTask.trackedSeconds || 0) : 0,
      isTimerRunning: false
    };
    const cpKeyJson = JSON.stringify(checkpoint);
    if (cpKeyJson !== lastSavedCheckpointJson || forceIdb) {
      lastSavedCheckpointJson = cpKeyJson;
      checkpoint.savedAt = Date.now();
      safeLocalSet(LIVE_TIMER_SNAPSHOT_KEY, checkpoint);
    }

    if (skipWorkspaceMirror) return;

    try {
      const diskState = Object.assign({}, st, {
        id: 'primary_workspace',
        isTimerRunning: false
      });
      safeLocalSet(LOCAL_FALLBACK_KEY, diskState);
      const now = Date.now();
      if (forceIdb || now - lastCheckpointIdbMs >= 3000) {
        lastCheckpointIdbMs = now;
        idbPutRecord(JSON.parse(JSON.stringify(diskState))).catch(() => {});
      }
    } catch (e) {}
  }

  function enforcePausedTimerAtLastTimeOnStartup() {
    const st = root.state;
    if (!st) return;
    if (root.mainTimerInterval) {
      clearInterval(root.mainTimerInterval);
      root.mainTimerInterval = null;
    }
    st.isTimerRunning = false;

    const cp = safeLocalGet(LIVE_TIMER_SNAPSHOT_KEY) || safeLocalGet(LEGACY_TIMER_SNAPSHOT_KEY);
    if (cp && typeof cp === 'object') {
      const stateSavedAt = Number(st.lastSaved || 0);
      if (stateSavedAt === 0 || (cp.savedAt || 0) >= stateSavedAt - 5000) {
        if (typeof cp.countdownRemainingSec === 'number' && !Number.isNaN(cp.countdownRemainingSec)) {
          st.countdownRemainingSec = Math.max(0, Math.floor(cp.countdownRemainingSec));
        }
        if (typeof cp.countdownTotalSec === 'number' && cp.countdownTotalSec > 0) {
          st.countdownTotalSec = Math.floor(cp.countdownTotalSec);
        }
        if (['countdown', 'stopwatch', 'pomodoro'].includes(cp.timerMode)) {
          st.timerMode = cp.timerMode;
        }
        if (['focus', 'short_break', 'long_break'].includes(cp.pomodoroPhase)) {
          st.pomodoroPhase = cp.pomodoroPhase;
        }
        if (cp.pomodoroCycle) {
          st.pomodoroCycle = Math.max(1, Math.floor(Number(cp.pomodoroCycle)));
        }
        if (cp.activeTaskId && Array.isArray(st.tasks)) {
          const targetTask = st.tasks.find((t) => t.id === cp.activeTaskId);
          if (targetTask) {
            st.activeTaskId = targetTask.id;
            if (typeof cp.trackedSeconds === 'number' && cp.trackedSeconds > Number(targetTask.trackedSeconds || 0)) {
              targetTask.trackedSeconds = Math.floor(cp.trackedSeconds);
            }
          }
        }
      }
    }
  }

  /* ========================================================================
   * DISK AUTO-SYNC (File System Access API)
   * ======================================================================== */
  async function verifyDiskHandlePermission(handle, withPrompt) {
    if (!handle) return false;
    try {
      const opts = { mode: 'readwrite' };
      if ((await handle.queryPermission(opts)) === 'granted') return true;
      if (withPrompt && (await handle.requestPermission(opts)) === 'granted') return true;
    } catch (e) {}
    return false;
  }

  async function writeStateToLinkedDiskFile(showFeedback) {
    if (!root.diskFileHandle) return false;
    try {
      const hasPerm = await verifyDiskHandlePermission(root.diskFileHandle, showFeedback);
      if (!hasPerm) {
        updateSyncStatusBadge('disk_needs_permission');
        return false;
      }
      const writable = await root.diskFileHandle.createWritable();
      const payload = Object.assign({}, root.state, {
        id: 'primary_workspace',
        isTimerRunning: false,
        lastSaved: Number(root.state.lastSaved || Date.now())
      });
      await writable.write(JSON.stringify(payload, null, 2));
      await writable.close();
      updateSyncStatusBadge('synced_disk');
      if (showFeedback && typeof root.showToast === 'function') {
        root.showToast(
          root.state.lang === 'ar'
            ? '💾 تم ربط الملف على القرص! سيتم حفظ كل تعديل تلقائياً في هذا الملف.'
            : '💾 Disk file linked! Every change will auto-save directly to this file.',
          'success'
        );
      }
      return true;
    } catch (err) {
      root.diskFileHandle = null;
      updateSyncStatusBadge('saved_local');
      return false;
    }
  }

  async function linkLocalDiskAutoSyncFile() {
    if ('showSaveFilePicker' in window) {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: DRIVE_BACKUP_FILENAME,
          types: [{ description: 'Munjiz JSON Backup', accept: { 'application/json': ['.json'] } }]
        });
        root.diskFileHandle = handle;
        root.state.linkedDiskFileName = handle.name || DRIVE_BACKUP_FILENAME;
        await idbPutRecord({ id: 'disk_file_handle_record', handle, fileName: root.state.linkedDiskFileName });
        await writeStateToLinkedDiskFile(true);
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    if (typeof root.exportBackupJsonFile === 'function') root.exportBackupJsonFile();
  }

  async function openBackupFromDiskPicker() {
    if ('showOpenFilePicker' in window) {
      try {
        const [handle] = await window.showOpenFilePicker({
          types: [{ description: 'Munjiz JSON Backup', accept: { 'application/json': ['.json'] } }]
        });
        root.diskFileHandle = handle;
        root.state.linkedDiskFileName = handle.name || DRIVE_BACKUP_FILENAME;
        await idbPutRecord({ id: 'disk_file_handle_record', handle, fileName: root.state.linkedDiskFileName });
        const file = await handle.getFile();
        const text = await file.text();
        if (typeof root.applyImportedJsonString === 'function') {
          root.applyImportedJsonString(text, true);
        }
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    const fileInp = document.getElementById('inputImportJsonFile');
    if (fileInp) fileInp.click();
  }

  /* ========================================================================
   * GOOGLE OAUTH & DRIVE API v3 CLOUD SYNC
   * ======================================================================== */
  function isOAuthTokenValid() {
    return Boolean(
      root.oauthConfig &&
      root.oauthConfig.accessToken &&
      Date.now() < Number(root.oauthConfig.tokenExpiry || 0) - 30000
    );
  }

  function isTokenNearExpiry() {
    if (!root.oauthConfig || !root.oauthConfig.accessToken) return true;
    return Date.now() >= Number(root.oauthConfig.tokenExpiry || 0) - 10 * 60 * 1000;
  }

  async function fetchAndSaveGoogleUserProfile(accessToken) {
    const token = accessToken || (root.oauthConfig ? root.oauthConfig.accessToken : null);
    if (!token || !root.oauthConfig) return null;
    try {
      const res = await fetch(`https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress,photoLink)&_t=${Date.now()}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store'
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.user && data.user.emailAddress) {
          root.oauthConfig.userEmail = data.user.emailAddress;
          root.oauthConfig.userName = data.user.displayName || data.user.emailAddress.split('@')[0];
          root.oauthConfig.userPicture = data.user.photoLink || '';
          await saveOAuthConfig();
          renderGoogleAccountUI();
          return data.user;
        }
      }
    } catch (e) {}
    return null;
  }

  async function findAllDriveBackupFiles(accessToken) {
    const token = accessToken || (root.oauthConfig ? root.oauthConfig.accessToken : '');
    if (!token) return [];
    const nameConditions = LEGACY_BACKUP_FILENAMES.map((n) => `name = '${n}'`).join(' or ');
    const q = encodeURIComponent(`(${nameConditions}) and trashed = false`);
    const url = `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&orderBy=modifiedTime%20desc&pageSize=10&fields=files(id,name,modifiedTime,size)&_t=${Date.now()}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store'
    });
    if (!res.ok) throw new Error(`Drive search HTTP ${res.status}`);
    const data = await res.json();
    const files = (data && Array.isArray(data.files)) ? data.files : [];
    const canonical = files.find((f) => f.name === DRIVE_BACKUP_FILENAME);
    if (canonical && root.oauthConfig) {
      root.oauthConfig.driveFileId = canonical.id;
      await saveOAuthConfig();
    }
    return files;
  }

  async function findDriveBackupFileId(accessToken) {
    const files = await findAllDriveBackupFiles(accessToken);
    const canonical = files.find((f) => f.name === DRIVE_BACKUP_FILENAME);
    if (canonical) return canonical.id;
    if (files.length > 0) return files[0].id;
    return (root.oauthConfig && root.oauthConfig.driveFileId) ? root.oauthConfig.driveFileId : null;
  }

  async function ensureFreshDriveAccessToken(interactiveAllowed, forceRefresh) {
    if (!root.oauthConfig) return null;
    if (!forceRefresh && isOAuthTokenValid()) {
      if (!root.oauthConfig.userEmail) {
        fetchAndSaveGoogleUserProfile(root.oauthConfig.accessToken).catch(() => {});
      }
      return root.oauthConfig.accessToken;
    }

    const directInput = document.getElementById('inputDirectAccessToken');
    if (directInput && directInput.value && directInput.value.trim().startsWith('ya29.')) {
      const manualTok = directInput.value.trim();
      if (manualTok !== root.oauthConfig.accessToken) {
        root.oauthConfig.accessToken = manualTok;
        root.oauthConfig.tokenExpiry = Date.now() + 3500 * 1000;
        await saveOAuthConfig();
        fetchAndSaveGoogleUserProfile(manualTok).catch(() => {});
        return root.oauthConfig.accessToken;
      }
    }

    if (window.location.protocol === 'file:') return null;

    const clientId = getActiveClientId();
    root.oauthConfig.clientId = clientId;
    if (!clientId) return null;

    if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
      if (interactiveAllowed) return null;
      const gsiReady = await waitForGoogleGsi(3500);
      if (!gsiReady) return null;
    }

    if (!interactiveAllowed && !hasSavedGoogleConnection()) {
      return null;
    }

    if (silentRefreshPromise) return silentRefreshPromise;
    if (!interactiveAllowed) lastSilentRefreshAttemptAt = Date.now();

    silentRefreshPromise = new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          silentRefreshPromise = null;
          lastSyncError = 'Session refresh timed out — click Sync to renew';
          resolve(null);
        }
      }, interactiveAllowed ? 60000 : 3500);

      try {
        const userHint = root.oauthConfig.userEmail || undefined;
        const tokenClient = window.google.accounts.oauth2.initTokenClient({
          client_id: clientId,
          scope: 'https://www.googleapis.com/auth/drive.file',
          prompt: interactiveAllowed ? '' : 'none',
          hint: userHint,
          login_hint: userHint,
          use_fedcm_for_prompt: true,
          callback: async (resp) => {
            clearTimeout(timer);
            if (settled) return;
            settled = true;
            silentRefreshPromise = null;
            if (resp && resp.access_token) {
              root.oauthConfig.accessToken = resp.access_token;
              const expiresIn = Number(resp.expires_in || 3599);
              root.oauthConfig.tokenExpiry = Date.now() + expiresIn * 1000;
              root.oauthConfig.autoSync = true;
              lastSyncError = null;
              await saveOAuthConfig();
              fetchAndSaveGoogleUserProfile(resp.access_token).catch(() => {});
              renderGoogleAccountUI();
              resolve(resp.access_token);
            } else {
              if (resp && resp.error) lastSyncError = String(resp.error);
              resolve(null);
            }
          },
          error_callback: (err) => {
            clearTimeout(timer);
            if (!settled) {
              settled = true;
              silentRefreshPromise = null;
              lastSyncError = (err && (err.type || err.message)) ? String(err.type || err.message) : 'Auth required';
              resolve(null);
            }
          }
        });
        const reqOpts = { prompt: interactiveAllowed ? '' : 'none' };
        if (userHint) {
          reqOpts.hint = userHint;
          reqOpts.login_hint = userHint;
        }
        tokenClient.requestAccessToken(reqOpts);
      } catch (err) {
        clearTimeout(timer);
        settled = true;
        silentRefreshPromise = null;
        lastSyncError = err && err.message ? err.message : 'OAuth error';
        resolve(null);
      }
    });

    return silentRefreshPromise;
  }

  async function fetchLatestCloudBackupObject(token) {
    const files = await findAllDriveBackupFiles(token);
    if (!files || files.length === 0) {
      return { fileId: null, allFiles: [], cloudData: null, modifiedTimeMs: 0 };
    }
    let bestFileId = files[0].id;
    let bestFileName = files[0].name;
    let bestCloudData = null;
    let bestLastSaved = -1;
    let bestModifiedMs = new Date(files[0].modifiedTime || 0).getTime() || 0;

    for (let i = 0; i < Math.min(files.length, 4); i++) {
      const f = files[i];
      const fileModMs = new Date(f.modifiedTime || 0).getTime() || 0;
      try {
        const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}?alt=media&_t=${Date.now()}`, {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store'
        });
        if (res.ok) {
          const json = await res.json();
          const ts = Number((json && json.lastSaved) || fileModMs || 0);
          if (ts > bestLastSaved || (ts === bestLastSaved && f.name === DRIVE_BACKUP_FILENAME)) {
            bestLastSaved = ts;
            bestCloudData = json;
            bestFileId = f.id;
            bestFileName = f.name;
            bestModifiedMs = Math.max(fileModMs, ts);
          }
        }
      } catch (e) {}
    }

    if (bestModifiedMs > lastKnownCloudModifiedMs) {
      lastKnownCloudModifiedMs = bestModifiedMs;
    }

    if (root.oauthConfig && bestFileName === DRIVE_BACKUP_FILENAME && bestFileId) {
      root.oauthConfig.driveFileId = bestFileId;
      await saveOAuthConfig();
    }

    return { fileId: bestFileId, allFiles: files, cloudData: bestCloudData, modifiedTimeMs: bestModifiedMs };
  }

  async function applyCloudDataToLocalState(cloudData, showNotification, options) {
    if (!cloudData || typeof cloudData !== 'object') return false;
    const applyNavigation = Boolean(options && options.applyNavigation);
    const preserveRecentUiPrefs = !applyNavigation && (Date.now() - lastLocalUiMutationAt < 10000);
    const prevState = root.state || {};
    const preservedNav = !applyNavigation ? {
      currentView: prevState.currentView,
      splitSubLayout: prevState.splitSubLayout,
      selectedCategoryFilter: prevState.selectedCategoryFilter,
      selectedHorizonFilter: prevState.selectedHorizonFilter,
      selectedStatusFilter: prevState.selectedStatusFilter,
      selectedProjectFilter: prevState.selectedProjectFilter,
      selectedPriorityFilter: prevState.selectedPriorityFilter,
      selectedGtdTab: prevState.selectedGtdTab,
      selectedGtdContextFilter: prevState.selectedGtdContextFilter,
      selectedHabitTypeFilter: prevState.selectedHabitTypeFilter,
      habitWizardMode: prevState.habitWizardMode,
      weeklyPlannerOffset: prevState.weeklyPlannerOffset
    } : null;
    const preservedPrefs = preserveRecentUiPrefs ? {
      lang: prevState.lang,
      theme: prevState.theme,
      textAlignMode: prevState.textAlignMode,
      zenMode: Boolean(prevState.zenMode),
      ambientPreset: prevState.ambientPreset
    } : null;
    const prevVisualKey = `${prevState.lang}|${prevState.theme}|${prevState.textAlignMode}|${Boolean(prevState.zenMode)}|${prevState.currentView}|${prevState.splitSubLayout}`;

    isInternalStateLoadOrRestore = true;
    try {
      const defaults = E.buildDefaultData();
      hydrateWorkspaceIntoState(cloudData, defaults);
      if (preservedNav) {
        Object.keys(preservedNav).forEach((k) => {
          if (preservedNav[k] !== undefined) root.state[k] = preservedNav[k];
        });
      }
      if (preservedPrefs) {
        Object.assign(root.state, preservedPrefs);
      }
      if (!root.state.lastSaved) root.state.lastSaved = Date.now();
      enforcePausedTimerAtLastTimeOnStartup();
      clearDirtyEdit();
      hasRealUserEditsInCurrentSession = false;
      lastSavedDataSignature = E.computeCoreDataSignature(root.state);

      const cleanSnap = JSON.parse(JSON.stringify(Object.assign({}, root.state, {
        id: 'primary_workspace',
        isTimerRunning: false,
        pendingOfflineCloudSync: false
      })));

      safeLocalSet(LOCAL_FALLBACK_KEY, cleanSnap);
      await idbPutRecord(Object.assign({}, cleanSnap, { id: 'primary_workspace' }));
      await idbPutRecord(Object.assign({}, cleanSnap, { id: 'google_drive_cloud_mirror' }));

      if (root.oauthConfig) {
        root.oauthConfig.lastCloudSync = Number(root.state.lastSaved || Date.now());
        root.oauthConfig.autoSync = true;
        await saveOAuthConfig();
      }
      lastSyncError = null;

      const nextVisualKey = `${root.state.lang}|${root.state.theme}|${root.state.textAlignMode}|${Boolean(root.state.zenMode)}|${root.state.currentView}|${root.state.splitSubLayout}`;
      if (applyNavigation && typeof root.applyNavigationDomOnly === 'function') {
        root.applyNavigationDomOnly();
      }
      if ((applyNavigation || nextVisualKey !== prevVisualKey) && typeof root.applyThemeAndDir === 'function') {
        root.applyThemeAndDir();
      }
      if (typeof root.renderApp === 'function') root.renderApp();
      updateSyncStatusBadge((isAppsScriptConfigured() && !isOAuthTokenValid()) ? 'synced_perpetual' : 'synced_cloud');

      const statusEl = document.getElementById('driveModalStatusText');
      if (statusEl) {
        const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        statusEl.textContent = root.state.lang === 'ar'
          ? `☁️ تم استدعاء أحدث نسخة احتياطية من Google Cloud (${timeStr})`
          : `☁️ Pulled latest backup from Google Cloud (${timeStr})`;
      }

      if (showNotification && typeof root.showToast === 'function') {
        root.showToast(
          root.state.lang === 'ar'
            ? '☁️ تم استدعاء ومزامنة أحدث نسخة من حساب Google بنجاح!'
            : '☁️ Latest cloud backup restored & synced!',
          'success'
        );
      }
      return true;
    } finally {
      isInternalStateLoadOrRestore = false;
    }
  }

  async function syncToGoogleDriveNow(isManual, useKeepalive) {
    const st = root.state;
    if (!st) return false;

    const usePerpetual = isAppsScriptConfigured() && !isOAuthTokenValid();

    if (isManual && !usePerpetual && navigator.onLine && !isOAuthTokenValid() && window.location.protocol !== 'file:') {
      const directInput = document.getElementById('inputDirectAccessToken');
      const hasDirect = directInput && directInput.value && directInput.value.trim().startsWith('ya29.');
      if (!hasDirect && window.google && window.google.accounts && window.google.accounts.oauth2) {
        pendingPostAuthAction = 'upload';
        handleGoogleDriveConnect('upload');
        return false;
      }
    }

    if (!navigator.onLine) {
      if (hasRealUserEditsInCurrentSession || isManual) {
        markDirtyEdit(st.lastSaved || Date.now());
        st.pendingOfflineCloudSync = true;
        safeLocalSet(OFFLINE_OUTBOX_KEY, Object.assign({}, st, { id: 'primary_workspace', isTimerRunning: false }));
      }
      updateSyncStatusBadge(root.diskFileHandle ? 'synced_disk' : 'offline_queued');
      if (isManual && typeof root.showToast === 'function') {
        root.showToast(
          st.lang === 'ar'
            ? '📦 لا يوجد اتصال بالإنترنت حالياً – تم الحفظ محلياً وسيُرفع تلقائياً فور الاتصال'
            : '📦 Offline – saved locally & queued for auto-sync',
          'info'
        );
      }
      return false;
    }

    if (isCloudSyncInProgress && !useKeepalive) return false;
    isCloudSyncInProgress = true;
    updateSyncStatusBadge('syncing_cloud');
    const uploadStartEpoch = localMutationEpoch;

    try {
      let token = usePerpetual ? null : await ensureFreshDriveAccessToken(false);
      if (!token && isAppsScriptConfigured()) {
        const nowTs = Date.now();
        if (hasLocalDirtyEdits || hasRealUserEditsInCurrentSession || isManual) {
          st.lastSaved = Math.max(Number(st.lastSaved || 0), nowTs);
        }
        const payloadObj = JSON.parse(JSON.stringify(Object.assign({}, st, {
          id: 'primary_workspace',
          schemaVersion: E.SCHEMA_VERSION,
          isTimerRunning: false,
          pendingOfflineCloudSync: false,
          lastSaved: Number(st.lastSaved || nowTs),
          updatedAt: new Date(Number(st.lastSaved || nowTs)).toISOString()
        })));
        const perpRes = await callAppsScriptBridge('save', payloadObj, Boolean(useKeepalive));
        lastKnownCloudModifiedMs = Math.max(lastKnownCloudModifiedMs, Number(perpRes.modifiedTimeMs || payloadObj.lastSaved || Date.now()));
        root.oauthConfig.lastCloudSync = Number(payloadObj.lastSaved || Date.now());
        root.oauthConfig.autoSync = true;
        lastSyncError = null;
        if (uploadStartEpoch === localMutationEpoch) {
          clearDirtyEdit();
          hasRealUserEditsInCurrentSession = false;
          lastSavedDataSignature = E.computeCoreDataSignature(root.state);
        } else {
          scheduleExternalAutoSync(false);
        }
        await saveOAuthConfig();
        safeLocalSet(LOCAL_FALLBACK_KEY, payloadObj);
        await idbPutRecord(Object.assign({}, payloadObj, { id: 'primary_workspace' }));
        await idbPutRecord(Object.assign({}, payloadObj, { id: 'google_drive_cloud_mirror' }));
        updateSyncStatusBadge('synced_perpetual');
        const statusEl = document.getElementById('driveModalStatusText');
        if (statusEl) {
          const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
          statusEl.textContent = st.lang === 'ar'
            ? `♾️ تمت المزامنة الدائمة 24/7 مع Google Drive (${timeStr})`
            : `♾️ 24/7 Perpetual Drive Sync Complete (${timeStr})`;
        }
        if (isManual && typeof root.showToast === 'function') {
          root.showToast(
            st.lang === 'ar'
              ? '♾️ تمت المزامنة الدائمة مع Google Drive بنجاح!'
              : '♾️ Synced permanently with Google Drive!',
            'success'
          );
        }
        return true;
      }

      if (!token) {
        if (isManual) {
          pendingPostAuthAction = 'upload';
          isCloudSyncInProgress = false;
          handleGoogleDriveConnect('upload');
          return false;
        }
        if (hasRealUserEditsInCurrentSession || hasLocalDirtyEdits || getSavedDirtyTimestamp() > 0) {
          markDirtyEdit(st.lastSaved || Date.now());
          st.pendingOfflineCloudSync = true;
        }
        updateSyncStatusBadge(hasSavedGoogleConnection() ? 'resume_needed' : (root.diskFileHandle ? 'synced_disk' : 'offline_queued'));
        return false;
      }

      const nowTs = Date.now();
      if (hasLocalDirtyEdits || hasRealUserEditsInCurrentSession || isManual) {
        st.lastSaved = Math.max(Number(st.lastSaved || 0), nowTs);
      }

      const payloadObj = JSON.parse(JSON.stringify(Object.assign({}, st, {
        id: 'primary_workspace',
        schemaVersion: E.SCHEMA_VERSION,
        isTimerRunning: false,
        pendingOfflineCloudSync: false,
        lastSaved: Number(st.lastSaved || nowTs),
        updatedAt: new Date(Number(st.lastSaved || nowTs)).toISOString()
      })));
      const fileContent = JSON.stringify(payloadObj);

      const uploadToFileId = async (activeToken, targetFileId) => {
        const metadata = { name: DRIVE_BACKUP_FILENAME, mimeType: 'application/json' };
        const boundary = '-------MunjizSyncBoundaryV16';
        const delimiter = `\r\n--${boundary}\r\n`;
        const closeDelim = `\r\n--${boundary}--`;
        const multipartBody =
          delimiter +
          'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
          JSON.stringify(metadata) +
          delimiter +
          'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
          fileContent +
          closeDelim;

        const url = targetFileId
          ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(targetFileId)}?uploadType=multipart`
          : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';

        const fetchOpts = {
          method: targetFileId ? 'PATCH' : 'POST',
          headers: {
            Authorization: `Bearer ${activeToken}`,
            'Content-Type': `multipart/related; boundary=${boundary}`
          },
          body: multipartBody
        };
        if (useKeepalive && getUtf8ByteLength(multipartBody) < 62000) {
          fetchOpts.keepalive = true;
        }
        return fetch(url, fetchOpts);
      };

      let primaryFileId = root.oauthConfig.driveFileId || null;
      if (!primaryFileId && !useKeepalive) {
        try {
          const allFiles = await findAllDriveBackupFiles(token);
          const canonical = allFiles.find((f) => f.name === DRIVE_BACKUP_FILENAME);
          if (canonical) primaryFileId = canonical.id;
        } catch (e) {}
      }

      let res = await uploadToFileId(token, primaryFileId);

      if ((res.status === 404 || res.status === 403) && primaryFileId) {
        root.oauthConfig.driveFileId = null;
        primaryFileId = null;
        try {
          const allFiles = await findAllDriveBackupFiles(token);
          const canonical = allFiles.find((f) => f.name === DRIVE_BACKUP_FILENAME);
          if (canonical) primaryFileId = canonical.id;
        } catch (e) {}
        res = await uploadToFileId(token, primaryFileId);
      }

      if (res.status === 401) {
        root.oauthConfig.accessToken = null;
        root.oauthConfig.tokenExpiry = 0;
        token = await ensureFreshDriveAccessToken(false);
        if (token) {
          res = await uploadToFileId(token, primaryFileId);
        } else if (isManual) {
          pendingPostAuthAction = 'upload';
          isCloudSyncInProgress = false;
          handleGoogleDriveConnect('upload');
          return false;
        }
      }

      if (!res.ok) {
        throw new Error(`Drive upload HTTP ${res.status}`);
      }

      const uploadedMeta = await res.json().catch(() => ({}));
      if (uploadedMeta && uploadedMeta.id) {
        root.oauthConfig.driveFileId = uploadedMeta.id;
      }

      lastKnownCloudModifiedMs = Math.max(lastKnownCloudModifiedMs, Number(payloadObj.lastSaved || Date.now()));
      root.oauthConfig.lastCloudSync = Number(payloadObj.lastSaved || Date.now());
      root.oauthConfig.autoSync = true;
      lastSyncError = null;

      if (uploadStartEpoch === localMutationEpoch) {
        clearDirtyEdit();
        hasRealUserEditsInCurrentSession = false;
        lastSavedDataSignature = E.computeCoreDataSignature(root.state);
      } else {
        // A newer edit occurred while uploading — schedule immediate follow-up sync
        scheduleExternalAutoSync(false);
      }

      await saveOAuthConfig();

      safeLocalSet(LOCAL_FALLBACK_KEY, payloadObj);
      await idbPutRecord(Object.assign({}, payloadObj, { id: 'primary_workspace' }));
      await idbPutRecord(Object.assign({}, payloadObj, { id: 'google_drive_cloud_mirror' }));

      updateSyncStatusBadge('synced_cloud');

      const statusEl = document.getElementById('driveModalStatusText');
      if (statusEl) {
        const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        statusEl.textContent = st.lang === 'ar'
          ? `✓ تمت المزامنة الفورية مع Google Cloud (${timeStr})`
          : `✓ Synced latest edits to Google Cloud (${timeStr})`;
      }

      if (isManual && typeof root.showToast === 'function') {
        root.showToast(
          st.lang === 'ar'
            ? '☁️ تم حفظ جميع التغييرات على Google Cloud بنجاح!'
            : '☁️ All edits synced to Google Cloud successfully!',
          'success'
        );
      }
      return true;
    } catch (err) {
      lastSyncError = err && err.message ? err.message : 'Sync deferred';
      console.warn('[MunjizSync] Upload deferred:', err);
      if (hasRealUserEditsInCurrentSession || isManual) {
        markDirtyEdit(st.lastSaved || Date.now());
        st.pendingOfflineCloudSync = true;
        safeLocalSet(OFFLINE_OUTBOX_KEY, Object.assign({}, st, { id: 'primary_workspace', isTimerRunning: false }));
      }
      updateSyncStatusBadge(hasSavedGoogleConnection() && !isOAuthTokenValid() ? 'resume_needed' : 'offline_queued');
      return false;
    } finally {
      isCloudSyncInProgress = false;
    }
  }

  async function restoreFromGoogleDriveNow(arg) {
    const isInteractive = arg !== 'SILENT_BG';
    const usePerpetual = isAppsScriptConfigured() && !isOAuthTokenValid();
    if (isInteractive && !usePerpetual && navigator.onLine && !isOAuthTokenValid() && window.location.protocol !== 'file:') {
      const directInput = document.getElementById('inputDirectAccessToken');
      const hasDirect = directInput && directInput.value && directInput.value.trim().startsWith('ya29.');
      if (!hasDirect && window.google && window.google.accounts && window.google.accounts.oauth2) {
        pendingPostAuthAction = 'pull';
        handleGoogleDriveConnect('pull');
        return false;
      }
    }
    if (!navigator.onLine) {
      if (isInteractive && typeof root.showToast === 'function') {
        root.showToast(root.state.lang === 'ar' ? '⚠️ لا يوجد اتصال بالإنترنت حالياً' : '⚠️ Offline right now', 'warn');
      }
      return false;
    }

    updateSyncStatusBadge('syncing_cloud');
    try {
      let token = usePerpetual ? null : await ensureFreshDriveAccessToken(false);
      let fileId = null;
      let cloudData = null;

      if (!token && isAppsScriptConfigured()) {
        const perpLoad = await callAppsScriptBridge('load', null);
        cloudData = perpLoad.cloudData || null;
        fileId = cloudData ? 'apps_script_drive' : null;
      } else if (!token) {
        if (isInteractive) {
          pendingPostAuthAction = 'pull';
          handleGoogleDriveConnect('pull');
        } else {
          updateSyncStatusBadge(hasSavedGoogleConnection() ? 'resume_needed' : (root.diskFileHandle ? 'synced_disk' : 'saved_local'));
        }
        return false;
      } else {
        const fetched = await fetchLatestCloudBackupObject(token);
        fileId = fetched.fileId;
        cloudData = fetched.cloudData;
      }

      if (!fileId || !cloudData) {
        return await syncToGoogleDriveNow(isInteractive);
      }
      return await applyCloudDataToLocalState(cloudData, isInteractive, { applyNavigation: Boolean(isInteractive) });
    } catch (err) {
      lastSyncError = err && err.message ? err.message : 'Restore failed';
      console.warn('[MunjizSync] Restore error:', err);
      const fallbackBadge = root.diskFileHandle
        ? 'synced_disk'
        : ((hasLocalDirtyEdits || getSavedDirtyTimestamp() > 0) ? 'offline_queued' : 'saved_local');
      updateSyncStatusBadge(fallbackBadge);
      return false;
    }
  }

  async function smartReconcileWithGoogleCloud(isInteractive, options) {
    const isSignInFlow = Boolean(options && options.isSignInFlow);
    const usePerpetual = isAppsScriptConfigured() && !isOAuthTokenValid();
    if (isInteractive && !isSignInFlow && !usePerpetual && navigator.onLine && !isOAuthTokenValid() && window.location.protocol !== 'file:') {
      const directInput = document.getElementById('inputDirectAccessToken');
      const hasDirect = directInput && directInput.value && directInput.value.trim().startsWith('ya29.');
      if (!hasDirect && window.google && window.google.accounts && window.google.accounts.oauth2) {
        pendingPostAuthAction = 'smart';
        handleGoogleDriveConnect('smart');
        return false;
      }
    }
    if (!navigator.onLine && !isInteractive && !isSignInFlow) return false;
    let token = usePerpetual ? null : await ensureFreshDriveAccessToken(false);
    const usingPerp = !token && isAppsScriptConfigured();
    if (!token && !usingPerp) {
      if (isInteractive) {
        handleGoogleDriveConnect('smart');
      } else if (hasSavedGoogleConnection() && navigator.onLine) {
        updateSyncStatusBadge('resume_needed');
      }
      return false;
    }

    const startEpoch = localMutationEpoch;
    try {
      updateSyncStatusBadge('syncing_cloud');
      let fileId = null;
      let cloudData = null;
      if (usingPerp) {
        const perpLoad = await callAppsScriptBridge('load', null);
        cloudData = perpLoad.cloudData || null;
        fileId = cloudData ? 'apps_script_drive' : null;
      } else {
        const fetched = await fetchLatestCloudBackupObject(token);
        fileId = fetched.fileId;
        cloudData = fetched.cloudData;
      }
      if (!fileId || !cloudData) {
        return await syncToGoogleDriveNow(isInteractive);
      }

      const userMutatedDuringFetch = localMutationEpoch !== startEpoch;
      const cloudTs = Number(cloudData.lastSaved || 0);
      const dirtyTs = getSavedDirtyTimestamp();
      const localTs = Number(root.state.lastSaved || 0);
      const lastCloudSyncTs = Number((root.oauthConfig && root.oauthConfig.lastCloudSync) || 0);

      // Case 1: Only overwrite local with cloud if there are NO pending dirty local edits
      if (!userMutatedDuringFetch && !hasRealUserEditsInCurrentSession && !hasLocalDirtyEdits && !(dirtyTs > 0)) {
        if ((isSignInFlow && cloudTs >= localTs) || cloudTs > localTs || localTs === 0 || (lastCloudSyncTs > 0 && cloudTs > lastCloudSyncTs && cloudTs > localTs)) {
          const cloudSig = E.computeCoreDataSignature(cloudData);
          if (!isSignInFlow && localTs > 0 && lastSavedDataSignature && cloudSig === lastSavedDataSignature) {
            lastKnownCloudModifiedMs = Math.max(lastKnownCloudModifiedMs, cloudTs);
            updateSyncStatusBadge(usingPerp ? 'synced_perpetual' : 'synced_cloud');
            return true;
          }
          return await applyCloudDataToLocalState(
            cloudData,
            Boolean(isInteractive || isSignInFlow),
            { applyNavigation: Boolean(isSignInFlow && startEpoch === 0) }
          );
        }
      }

      // Case 2: Local edits exist AND cloud also updated -> Tombstone-aware smart merge!
      if (userMutatedDuringFetch || hasRealUserEditsInCurrentSession || hasLocalDirtyEdits || dirtyTs > 0) {
        if (cloudTs > 0 && (cloudTs > lastCloudSyncTs || !lastCloudSyncTs)) {
          const mergedState = E.mergeWorkspaces(cloudData, root.state);
          if (userMutatedDuringFetch) {
            mergedState.lang = root.state.lang;
            mergedState.theme = root.state.theme;
            mergedState.zenMode = Boolean(root.state.zenMode);
            mergedState.textAlignMode = root.state.textAlignMode;
          }
          await applyCloudDataToLocalState(mergedState, false, { applyNavigation: false });
          hasRealUserEditsInCurrentSession = true;
          markDirtyEdit(mergedState.lastSaved || Date.now());
          return await syncToGoogleDriveNow(isInteractive);
        }
        return await syncToGoogleDriveNow(isInteractive);
      }

      if (cloudTs > localTs || localTs === 0) {
        return await applyCloudDataToLocalState(cloudData, isInteractive, { applyNavigation: false });
      }
      if (localTs > cloudTs && lastSavedDataSignature && E.computeCoreDataSignature(cloudData) !== lastSavedDataSignature) {
        return await syncToGoogleDriveNow(isInteractive);
      }
      updateSyncStatusBadge(usingPerp ? 'synced_perpetual' : 'synced_cloud');
      return true;
    } catch (err) {
      lastSyncError = err && err.message ? err.message : 'Reconcile error';
      console.warn('[MunjizSync] Smart reconcile error:', err);
      const fallbackBadge = root.diskFileHandle
        ? 'synced_disk'
        : ((hasLocalDirtyEdits || getSavedDirtyTimestamp() > 0) ? 'offline_queued' : 'saved_local');
      updateSyncStatusBadge(fallbackBadge);
      return false;
    }
  }

  async function pollCloudForRemoteChanges() {
    if (!navigator.onLine || isCloudSyncInProgress || hasLocalDirtyEdits || hasRealUserEditsInCurrentSession) return;
    if (Date.now() - lastLocalUiMutationAt < 5000) return;
    if (!root.oauthConfig || !root.oauthConfig.autoSync) return;

    const startEpoch = localMutationEpoch;
    const usingPerp = isAppsScriptConfigured() && !isOAuthTokenValid();

    if (!usingPerp) {
      if (isTokenNearExpiry()) {
        await ensureFreshDriveAccessToken(false, true);
      }
      if (!isOAuthTokenValid() && !isAppsScriptConfigured()) return;
    }
    if (localMutationEpoch !== startEpoch || isCloudSyncInProgress || hasLocalDirtyEdits || hasRealUserEditsInCurrentSession) return;

    try {
      const localTs = Number((root.state && root.state.lastSaved) || 0);
      if (isAppsScriptConfigured() && !isOAuthTokenValid()) {
        const perpLoad = await callAppsScriptBridge('load', null);
        if (localMutationEpoch !== startEpoch || isCloudSyncInProgress || hasLocalDirtyEdits || hasRealUserEditsInCurrentSession) return;
        if (Date.now() - lastLocalUiMutationAt < 5000) return;
        const cloudData = perpLoad && perpLoad.cloudData;
        const cloudTs = Number((cloudData && cloudData.lastSaved) || 0);
        if (cloudData && cloudTs > localTs + 1500) {
          await applyCloudDataToLocalState(cloudData, true, { applyNavigation: false });
        }
        return;
      }

      const files = await findAllDriveBackupFiles(root.oauthConfig.accessToken);
      if (localMutationEpoch !== startEpoch || isCloudSyncInProgress || hasLocalDirtyEdits || hasRealUserEditsInCurrentSession) return;
      if (Date.now() - lastLocalUiMutationAt < 5000) return;
      if (!files || files.length === 0) return;
      const newestModMs = new Date(files[0].modifiedTime || 0).getTime() || 0;

      if (newestModMs > lastKnownCloudModifiedMs + 1500 && newestModMs > localTs + 1500) {
        const { cloudData } = await fetchLatestCloudBackupObject(root.oauthConfig.accessToken);
        if (localMutationEpoch !== startEpoch || isCloudSyncInProgress || hasLocalDirtyEdits || hasRealUserEditsInCurrentSession) return;
        if (Date.now() - lastLocalUiMutationAt < 5000) return;
        const cloudTs = Number((cloudData && cloudData.lastSaved) || 0);
        if (cloudData && cloudTs > localTs + 1500) {
          await applyCloudDataToLocalState(cloudData, true, { applyNavigation: false });
        }
      }
    } catch (e) {}
  }

  function handleGoogleDriveConnect(forcedMode) {
    if (typeof root.handleOAuthConfigChange === 'function') {
      try { root.handleOAuthConfigChange(); } catch (e) {}
    }

    if (window.location.protocol === 'file:') {
      if (typeof root.openDriveModal === 'function') root.openDriveModal();
      if (typeof root.showToast === 'function') {
        root.showToast(
          root.state.lang === 'ar'
            ? '💡 عند الفتح من ملف محلي (file://)، استخدم "ربط ملف على القرص" أو أدخل رمز الوصول المباشر'
            : '💡 On file://, use "Link Disk Auto-Sync File" or paste a Direct Access Token',
          'info'
        );
      }
      return;
    }

    const clientId = getActiveClientId();
    root.oauthConfig.clientId = clientId;
    root.oauthConfig.autoSync = true;

    const explicitMode = (typeof forcedMode === 'string' && ['upload', 'pull', 'smart'].includes(forcedMode)) ? forcedMode : null;
    const mode = explicitMode || pendingPostAuthAction || 'smart';
    pendingPostAuthAction = null;

    if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
      if (typeof root.showToast === 'function') {
        root.showToast(root.state.lang === 'ar' ? 'جاري تحميل مكتبة Google Sign-In...' : 'Loading Google Sign-In...', 'info');
      }
      return;
    }

    const userHint = root.oauthConfig.userEmail || undefined;
    const tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: 'https://www.googleapis.com/auth/drive.file',
      hint: userHint,
      login_hint: userHint,
      use_fedcm_for_prompt: true,
      callback: async (resp) => {
        if (!resp || !resp.access_token) {
          if (resp && resp.error) lastSyncError = String(resp.error);
          updateSyncStatusBadge(hasSavedGoogleConnection() ? 'resume_needed' : (root.diskFileHandle ? 'synced_disk' : 'saved_local'));
          return;
        }
        root.oauthConfig.accessToken = resp.access_token;
        const expiresInSec = Number(resp.expires_in || 3599);
        root.oauthConfig.tokenExpiry = Date.now() + expiresInSec * 1000;
        root.oauthConfig.autoSync = true;
        lastSyncError = null;
        await saveOAuthConfig();
        await fetchAndSaveGoogleUserProfile(resp.access_token);

        if (mode === 'upload') {
          await syncToGoogleDriveNow(true);
        } else if (mode === 'pull') {
          await restoreFromGoogleDriveNow(true);
        } else {
          await smartReconcileWithGoogleCloud(true, { isSignInFlow: true });
        }
        renderGoogleAccountUI();
      },
      error_callback: (err) => {
        lastSyncError = (err && (err.type || err.message)) ? String(err.type || err.message) : 'Popup cancelled';
        updateSyncStatusBadge(hasSavedGoogleConnection() ? 'resume_needed' : (root.diskFileHandle ? 'synced_disk' : 'saved_local'));
      }
    });

    const reqOpts = { prompt: '' };
    if (userHint) {
      reqOpts.hint = userHint;
      reqOpts.login_hint = userHint;
    }
    tokenClient.requestAccessToken(reqOpts);
  }

  async function quickGoogleSignInOrSync() {
    if (isOAuthTokenValid() || isAppsScriptConfigured()) {
      await smartReconcileWithGoogleCloud(true, { isSignInFlow: false });
      return;
    }
    if (window.location.protocol !== 'file:' && window.google && window.google.accounts && window.google.accounts.oauth2) {
      handleGoogleDriveConnect('smart');
      return;
    }
    const silentToken = await ensureFreshDriveAccessToken(false);
    if (silentToken) {
      await smartReconcileWithGoogleCloud(true, { isSignInFlow: true });
      return;
    }
    handleGoogleDriveConnect('smart');
  }

  async function disconnectGoogleDrive() {
    if (root.oauthConfig) {
      const tok = root.oauthConfig.accessToken;
      if (tok && window.google && window.google.accounts && window.google.accounts.oauth2 && typeof window.google.accounts.oauth2.revoke === 'function') {
        try { window.google.accounts.oauth2.revoke(tok, () => {}); } catch (e) {}
      }
      root.oauthConfig.accessToken = null;
      root.oauthConfig.tokenExpiry = 0;
      root.oauthConfig.driveFileId = null;
      root.oauthConfig.userEmail = '';
      root.oauthConfig.userName = '';
      root.oauthConfig.userPicture = '';
      await saveOAuthConfig();
    }
    updateSyncStatusBadge(root.diskFileHandle ? 'synced_disk' : 'saved_local');
    renderGoogleAccountUI();
    if (typeof root.showToast === 'function') {
      root.showToast(root.state.lang === 'ar' ? 'تم فصل حساب Google Cloud' : 'Google Drive disconnected', 'info');
    }
  }

  async function saveAndSyncDirectToken() {
    const directInput = document.getElementById('inputDirectAccessToken');
    const tok = directInput ? directInput.value.trim() : '';
    if (!tok) {
      if (typeof root.showToast === 'function') {
        root.showToast(root.state.lang === 'ar' ? 'أدخل رمز الوصول أولاً' : 'Enter an Access Token first', 'warn');
      }
      return;
    }
    root.oauthConfig.accessToken = tok;
    root.oauthConfig.tokenExpiry = Date.now() + 3500 * 1000;
    root.oauthConfig.autoSync = true;
    await saveOAuthConfig();
    await fetchAndSaveGoogleUserProfile(tok);
    await smartReconcileWithGoogleCloud(true, { isSignInFlow: true });
    renderGoogleAccountUI();
  }

  function renderGoogleAccountUI() {
    const isAr = !(root.state && root.state.lang === 'en');
    const valid = isOAuthTokenValid();
    const perp = isAppsScriptConfigured();
    const email = (root.oauthConfig && root.oauthConfig.userEmail) ? root.oauthConfig.userEmail : '';
    const titleEl = document.getElementById('munjizModalAccountTitle');
    const subEl = document.getElementById('munjizModalAccountSub');
    const btnLbl = document.getElementById('lblModalGoogleSignInBtn');
    const perpBadge = document.getElementById('badgePerpetualState');

    if (perpBadge) {
      if (perp) {
        perpBadge.className = 'px-2.5 py-0.5 rounded-full text-xs font-extrabold bg-emerald-600 text-white';
        perpBadge.textContent = isAr ? 'مفعل 24/7 ✓' : 'Active 24/7 ✓';
      } else {
        perpBadge.className = 'px-2.5 py-0.5 rounded-full text-xs font-bold bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300';
        perpBadge.textContent = isAr ? 'اختياري' : 'Optional';
      }
    }

    if (titleEl && subEl && btnLbl) {
      if (perp && !valid) {
        titleEl.textContent = isAr
          ? '♾️ المزامنة السحابية الدائمة 24/7 مفعلة (Google Drive)'
          : '♾️ 24/7 Perpetual Google Drive Sync Active';
        subEl.textContent = isAr
          ? 'المزامنة تعمل تلقائياً في الخلفية دائماً بدون انتهاء بعد 60 دقيقة'
          : 'Continuous automatic background sync active with zero 60-minute expiration';
        btnLbl.textContent = isAr ? 'مزامنة وتحديث الآن ♾️' : 'Sync Now ♾️';
      } else if (valid) {
        titleEl.textContent = isAr
          ? `✅ متصل بحساب Google${email ? ` (${email})` : ''}`
          : `✅ Signed in with Google${email ? ` (${email})` : ''}`;
        subEl.textContent = isAr
          ? 'المزامنة التلقائية الفورية مفعلة — يتم حفظ واستدعاء أحدث نسخة تلقائياً'
          : 'Instant auto-sync active — latest backup synced automatically';
        btnLbl.textContent = isAr ? 'مزامنة وتحديث الآن 🔄' : 'Sync Now 🔄';
      } else if (email) {
        titleEl.textContent = isAr ? `حساب Google المرتبط: ${email}` : `Linked Google Account: ${email}`;
        subEl.textContent = isAr
          ? 'انقر لاستئناف الجلسة واستدعاء أحدث نسخة احتياطية بضغطة واحدة'
          : 'Click to resume session & pull latest backup in 1 click';
        btnLbl.textContent = isAr ? 'استئناف المزامنة السحابية 🔄' : 'Resume Cloud Sync 🔄';
      } else {
        titleEl.textContent = isAr ? 'الدخول بحساب Google والمزامنة الفورية' : 'Sign in with Google & Instant Sync';
        subEl.textContent = isAr
          ? 'يستدعي أحدث نسخة احتياطية تلقائياً عند الفتح ويحفظ أي تعديل فوراً'
          : 'Automatically pulls latest backup on open and syncs every edit instantly';
        btnLbl.textContent = isAr ? 'تسجيل الدخول بحساب Google' : 'Sign in with Google';
      }
    }

    const diagEl = document.getElementById('syncDiagnosticsGrid');
    if (diagEl && root.state) {
      const lastLocal = root.state.lastSaved
        ? new Date(Number(root.state.lastSaved)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        : '—';
      const lastCloud = (root.oauthConfig && root.oauthConfig.lastCloudSync)
        ? new Date(Number(root.oauthConfig.lastCloudSync)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        : '—';
      const dirtyCount = (hasLocalDirtyEdits || hasRealUserEditsInCurrentSession) ? (isAr ? 'تعديلات بانتظار الرفع' : 'Pending upload') : (isAr ? 'متطابق ✓' : 'Clean ✓');
      diagEl.innerHTML = `
        <div class="p-3 rounded-xl bg-white dark:bg-[#070b14] border border-slate-200/70 dark:border-[#1e293b]">
          <div class="text-xs text-slate-400">${E.escapeHtml(isAr ? 'آخر حفظ محلي' : 'Last Local Save')}</div>
          <div class="text-sm font-mono font-bold text-slate-800 dark:text-slate-100 mt-0.5">${E.escapeHtml(lastLocal)}</div>
        </div>
        <div class="p-3 rounded-xl bg-white dark:bg-[#070b14] border border-slate-200/70 dark:border-[#1e293b]">
          <div class="text-xs text-slate-400">${E.escapeHtml(isAr ? 'آخر مزامنة سحابية' : 'Last Cloud Sync')}</div>
          <div class="text-sm font-mono font-bold text-slate-800 dark:text-slate-100 mt-0.5">${E.escapeHtml(lastCloud)}</div>
        </div>
        <div class="p-3 rounded-xl bg-white dark:bg-[#070b14] border border-slate-200/70 dark:border-[#1e293b]">
          <div class="text-xs text-slate-400">${E.escapeHtml(isAr ? 'حالة التغييرات' : 'Sync Queue')}</div>
          <div class="text-sm font-bold text-blue-600 dark:text-blue-400 mt-0.5">${E.escapeHtml(dirtyCount)}</div>
        </div>
        <div class="p-3 rounded-xl bg-white dark:bg-[#070b14] border border-slate-200/70 dark:border-[#1e293b]">
          <div class="text-xs text-slate-400">${E.escapeHtml(isAr ? 'عناصر النسخة' : 'Workspace Items')}</div>
          <div class="text-sm font-mono font-bold text-slate-800 dark:text-slate-100 mt-0.5">${isAr ? `${root.state.tasks.length} م • ${(root.state.projects || []).length} ش • ${(root.state.goals || []).length} هـ` : `${root.state.tasks.length}T • ${(root.state.projects || []).length}P • ${(root.state.goals || []).length}G`}</div>
        </div>
      `;
    }
  }

  function updateSyncStatusBadge(statusType) {
    if (statusType) lastSyncBadgeStatus = statusType;
    const activeStatus = statusType || lastSyncBadgeStatus;
    const lbl = document.getElementById('lblOfflineStatus');
    const dot = document.getElementById('dotSyncIndicator');
    const modalStatus = document.getElementById('driveModalStatusText');
    const isAr = !(root.state && root.state.lang === 'en');
    const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const email = (root.oauthConfig && root.oauthConfig.userEmail) ? root.oauthConfig.userEmail : '';
    const shortName = email ? email.split('@')[0] : '';
    const perp = isAppsScriptConfigured();

    if (lbl && dot) {
      if (activeStatus === 'syncing_cloud') {
        dot.className = 'w-2 h-2 rounded-full bg-blue-500';
        lbl.textContent = isAr ? '☁️ جاري المزامنة...' : '☁️ Syncing...';
      } else if (activeStatus === 'synced_perpetual' || ((activeStatus === 'synced_cloud' || activeStatus === 'saved_local') && perp && !isOAuthTokenValid())) {
        dot.className = 'w-2 h-2 rounded-full bg-emerald-500';
        lbl.textContent = isAr ? '♾️ متزامن تلقائياً (دائم) ✓' : '♾️ 24/7 Auto-Synced ✓';
      } else if (activeStatus === 'synced_cloud') {
        dot.className = 'w-2 h-2 rounded-full bg-emerald-500';
        lbl.textContent = isAr
          ? `☁️ متزامن${shortName ? ` (${shortName})` : ''} ✓`
          : `☁️ Synced${shortName ? ` (${shortName})` : ''} ✓`;
      } else if (activeStatus === 'synced_disk') {
        dot.className = 'w-2 h-2 rounded-full bg-emerald-500';
        lbl.textContent = isAr ? `💾 محفوظ بالقرص ✓` : `💾 Disk Synced ✓`;
      } else if (activeStatus === 'disk_needs_permission') {
        dot.className = 'w-2 h-2 rounded-full bg-amber-400';
        lbl.textContent = isAr ? '💾 اضغط لتأكيد إذن ملف القرص' : '💾 Confirm Disk File Access';
      } else if (activeStatus === 'resume_needed' || (!perp && !isOAuthTokenValid() && navigator.onLine && hasSavedGoogleConnection() && (activeStatus === 'offline_queued' || activeStatus === 'saved_local'))) {
        dot.className = 'w-2 h-2 rounded-full bg-amber-400';
        const hasQ = hasLocalDirtyEdits || getSavedDirtyTimestamp() > 0 || hasRealUserEditsInCurrentSession;
        lbl.textContent = hasQ
          ? (isAr ? `🔄 اضغط لتجديد المزامنة (${shortName || 'Google'})` : `🔄 Click to Re-Sync (${shortName || 'Google'})`)
          : (isAr ? `🔄 تجديد جلسة (${shortName || 'Google'})` : `🔄 Reconnect (${shortName || 'Google'})`);
      } else if (activeStatus === 'offline_queued') {
        dot.className = 'w-2 h-2 rounded-full bg-amber-400';
        lbl.textContent = isAr ? '📦 محفوظ محلياً (بانتظار الرفع)' : '📦 Saved Locally (Queued)';
      } else if (!isOAuthTokenValid() && email) {
        dot.className = 'w-2 h-2 rounded-full bg-blue-500';
        lbl.textContent = isAr ? `🔄 استئناف (${shortName})` : `🔄 Resume (${shortName})`;
      } else {
        dot.className = 'w-2 h-2 rounded-full bg-blue-500';
        lbl.textContent = isAr ? '🔐 المزامنة السحابية' : '🔐 Cloud Sync';
      }
    }

    if (modalStatus) {
      if (activeStatus === 'synced_disk') {
        modalStatus.textContent = isAr
          ? `💾 المزامنة المباشرة مع ملف القرص نشطة ✓ (آخر كتابة: ${timeStr})`
          : `💾 Live Disk File Auto-Sync Active ✓ (Last write: ${timeStr})`;
      } else if (activeStatus === 'disk_needs_permission') {
        modalStatus.textContent = isAr
          ? '💾 ملف القرص المرتبط يحتاج إعادة تأكيد صلاحية الكتابة — اضغط "🔗 ربط ملف قرص".'
          : '💾 Linked disk file needs write permission — click "🔗 Link Disk File".';
      } else if (activeStatus === 'syncing_cloud') {
        modalStatus.textContent = isAr
          ? '☁️ جاري المزامنة السحابية مع Google Drive...'
          : '☁️ Syncing workspace with Google Drive...';
      } else if (activeStatus === 'synced_perpetual' || (perp && !isOAuthTokenValid() && activeStatus !== 'offline_queued')) {
        modalStatus.textContent = isAr
          ? `♾️ المزامنة الدائمة 24/7 نشطة ومتصلة بحساب Google ✓ (${timeStr})`
          : `♾️ 24/7 Perpetual Google Drive Sync Active ✓ (${timeStr})`;
      } else if (activeStatus === 'synced_cloud') {
        modalStatus.textContent = isAr
          ? `☁️ متزامن مع Google Drive${email ? ` (${email})` : ''} ✓ (${timeStr})`
          : `☁️ Synced with Google Drive${email ? ` (${email})` : ''} ✓ (${timeStr})`;
      } else if (!perp && (activeStatus === 'resume_needed' || (!isOAuthTokenValid() && navigator.onLine && hasSavedGoogleConnection() && activeStatus === 'offline_queued'))) {
        modalStatus.textContent = isAr
          ? '🔄 انتهت صلاحية جلسة Google بعد مرور ساعة (سياسة أمان Google) — لتجنب التجديد كل ساعة فعّل "♾️ المزامنة الدائمة 24/7" بالأسفل أو اضغط "🔄 مزامنة ذكية الآن" للتجديد الفوري.'
          : '🔄 Google 1-hour session expired (Google OAuth policy) — enable "♾️ 24/7 Sync" below for zero re-auth forever, or click "Smart Sync Now".';
      } else if (activeStatus === 'offline_queued') {
        modalStatus.textContent = isAr
          ? `📴 التعديلات محفوظة بأمان محلياً (${timeStr}) وسيتم رفعها تلقائياً فور اتصال الإنترنت وتسجيل الدخول.`
          : `📴 Changes saved locally (${timeStr}) and queued for automatic cloud sync.`;
      } else {
        modalStatus.textContent = isAr
          ? `✅ الحالة: الحفظ التلقائي المحلي نشط (${timeStr})`
          : `✅ Status: Local Auto-Save Active (${timeStr})`;
      }
    }

    renderGoogleAccountUI();
  }

  /* ========================================================================
   * CORE SAVE / LOAD / SCHEDULE / FLUSH / CROSS-TAB SYNC
   * ======================================================================== */
  async function saveState(triggerExternalAutoSync) {
    if (deferredSaveTimerId) {
      clearTimeout(deferredSaveTimerId);
      deferredSaveTimerId = null;
    }

    const st = root.state;
    if (!st) return;

    const isExplicitUiNavOnly =
      triggerExternalAutoSync === 'INTERNAL_NO_SYNC' ||
      triggerExternalAutoSync === false ||
      isInternalStateLoadOrRestore ||
      isBootstrappingApp ||
      !hasFinishedInitialLocalLoad ||
      isUiNavigationOnly;

    if (isExplicitUiNavOnly) {
      if (hasFinishedInitialLocalLoad && !isInternalStateLoadOrRestore && !isBootstrappingApp) {
        const lightSnapJson = JSON.stringify(Object.assign({}, st, {
          id: 'primary_workspace',
          isTimerRunning: false
        }));
        safeLocalSetRaw(LOCAL_FALLBACK_KEY, lightSnapJson);
      }
      return;
    }

    localMutationEpoch += 1;
    lastLocalUiMutationAt = Date.now();

    const currentSig = E.computeCoreDataSignature(st);
    const didCoreDataChange = lastSavedDataSignature !== null && currentSig !== lastSavedDataSignature;
    const isInternalOrUiOnly = !didCoreDataChange;

    if (!isInternalOrUiOnly) {
      const now = Date.now();
      st.lastSaved = now;
      lastSavedDataSignature = currentSig;
      hasRealUserEditsInCurrentSession = true;
      markDirtyEdit(now);
      st.pendingOfflineCloudSync = true;
    }

    const snapshotJson = JSON.stringify(Object.assign({}, st, {
      id: 'primary_workspace',
      isTimerRunning: false
    }));

    if (hasFinishedInitialLocalLoad) {
      safeLocalSetRaw(LOCAL_FALLBACK_KEY, snapshotJson);
      persistLiveTimerCheckpoint(false, true);
    }

    if (!isInternalOrUiOnly) {
      safeLocalSetRaw(OFFLINE_OUTBOX_KEY, snapshotJson);
      if (!navigator.onLine) {
        updateSyncStatusBadge(root.diskFileHandle ? 'synced_disk' : 'offline_queued');
      }
    }

    const cleanSnapshot = JSON.parse(snapshotJson);
    if (hasFinishedInitialLocalLoad) {
      await idbPutRecord(cleanSnapshot);
    }

    if (!isInternalOrUiOnly && syncChannel) {
      try {
        syncChannel.postMessage({
          type: 'STATE_UPDATED',
          senderId: TAB_INSTANCE_ID,
          timestamp: st.lastSaved,
          payload: cleanSnapshot
        });
      } catch (e) {}
    }

    if (!isInternalOrUiOnly) {
      scheduleExternalAutoSync(false);
    }
  }

  function scheduleSaveAfterPaint(triggerExternalAutoSync) {
    if (deferredSaveTimerId) clearTimeout(deferredSaveTimerId);
    const isUiOnlyNav = triggerExternalAutoSync === false;
    deferredSaveTimerId = setTimeout(() => {
      deferredSaveTimerId = null;
      if (isUiOnlyNav) {
        runWithoutDirtyTracking(() => saveState(false));
      } else {
        saveState(triggerExternalAutoSync);
      }
    }, isUiOnlyNav ? 140 : 20);
  }

  function scheduleExternalAutoSync(immediate) {
    if (autoSyncDebounceTimer) {
      clearTimeout(autoSyncDebounceTimer);
      autoSyncDebounceTimer = null;
    }

    const runSync = async () => {
      if (root.diskFileHandle) {
        await writeStateToLinkedDiskFile(false);
      }

      if (!navigator.onLine) {
        root.state.pendingOfflineCloudSync = true;
        const snap = JSON.parse(JSON.stringify(Object.assign({}, root.state, { id: 'primary_workspace', isTimerRunning: false })));
        safeLocalSet(OFFLINE_OUTBOX_KEY, snap);
        updateSyncStatusBadge(root.diskFileHandle ? 'synced_disk' : 'offline_queued');
        if ('serviceWorker' in navigator && navigator.serviceWorker.ready) {
          navigator.serviceWorker.ready.then((reg) => {
            if ('sync' in reg) reg.sync.register('munjiz-offline-sync').catch(() => {});
          }).catch(() => {});
        }
        return;
      }

      if (root.oauthConfig && root.oauthConfig.autoSync !== false) {
        await syncToGoogleDriveNow(false, false);
      }
    };

    if (immediate) {
      runSync();
    } else {
      autoSyncDebounceTimer = setTimeout(runSync, 250);
    }
  }

  async function flushOfflineSyncQueue() {
    if (root.diskFileHandle) {
      await writeStateToLinkedDiskFile(false);
    }
    if (!navigator.onLine) return false;
    const outbox = safeLocalGet(OFFLINE_OUTBOX_KEY);
    const dirtyTs = getSavedDirtyTimestamp();

    if (outbox && (hasRealUserEditsInCurrentSession || hasLocalDirtyEdits) && dirtyTs > 0) {
      if (Number(outbox.lastSaved || 0) >= Number(root.state.lastSaved || 0)) {
        const wasRunning = Boolean(root.state.isTimerRunning);
        hydrateWorkspaceIntoState(outbox, E.buildDefaultData());
        root.state.isTimerRunning = wasRunning;
      }
      const ok = await syncToGoogleDriveNow(false, false);
      if (ok && typeof root.showToast === 'function') {
        root.showToast(
          root.state.lang === 'ar'
            ? '🌐 عاد الاتصال: تم رفع جميع التعديلات المعلقة إلى السحابة!'
            : '🌐 Back online: All pending edits synced to Cloud!',
          'success'
        );
      }
      return ok;
    }
    return await smartReconcileWithGoogleCloud(false);
  }

  if (syncChannel) {
    syncChannel.onmessage = (ev) => {
      if (!ev.data || ev.data.type !== 'STATE_UPDATED' || !ev.data.payload) return;
      if (ev.data.senderId === TAB_INSTANCE_ID) return;
      if (Date.now() - lastLocalUiMutationAt < 1500) return;
      const incoming = ev.data.payload;
      if (Number(incoming.lastSaved || 0) <= Number((root.state && root.state.lastSaved) || 0)) return;

      isInternalStateLoadOrRestore = true;
      try {
        const curState = root.state || {};
        const wasRunning = Boolean(curState.isTimerRunning);
        const curActiveId = curState.activeTaskId || null;
        const curRem = curState.countdownRemainingSec ?? 2700;
        const curTot = curState.countdownTotalSec ?? 2700;
        const curMode = curState.timerMode || 'countdown';
        const preservedNav = {
          currentView: curState.currentView,
          splitSubLayout: curState.splitSubLayout,
          selectedCategoryFilter: curState.selectedCategoryFilter,
          selectedHorizonFilter: curState.selectedHorizonFilter,
          selectedStatusFilter: curState.selectedStatusFilter,
          selectedProjectFilter: curState.selectedProjectFilter,
          selectedPriorityFilter: curState.selectedPriorityFilter,
          selectedGtdTab: curState.selectedGtdTab,
          selectedGtdContextFilter: curState.selectedGtdContextFilter,
          selectedHabitTypeFilter: curState.selectedHabitTypeFilter,
          habitWizardMode: curState.habitWizardMode,
          weeklyPlannerOffset: curState.weeklyPlannerOffset,
          zenMode: Boolean(curState.zenMode)
        };
        const prevVisualKey = `${curState.lang}|${curState.theme}|${curState.textAlignMode}`;

        const resolvedPayload = (hasLocalDirtyEdits || hasRealUserEditsInCurrentSession)
          ? E.mergeWorkspaces(incoming, curState)
          : incoming;
        hydrateWorkspaceIntoState(resolvedPayload, E.buildDefaultData());
        Object.keys(preservedNav).forEach((k) => {
          if (preservedNav[k] !== undefined) root.state[k] = preservedNav[k];
        });
        if (wasRunning) {
          root.state.isTimerRunning = true;
          if (curActiveId && root.state.tasks.some((t) => t.id === curActiveId)) {
            root.state.activeTaskId = curActiveId;
            root.state.countdownRemainingSec = curRem;
            root.state.countdownTotalSec = curTot;
            root.state.timerMode = curMode;
          }
        }
        lastSavedDataSignature = E.computeCoreDataSignature(root.state);
        const nextVisualKey = `${root.state.lang}|${root.state.theme}|${root.state.textAlignMode}`;
        if (nextVisualKey !== prevVisualKey && typeof root.applyThemeAndDir === 'function') {
          root.applyThemeAndDir();
        }
        if (typeof root.renderApp === 'function') root.renderApp();
      } finally {
        isInternalStateLoadOrRestore = false;
      }
    };
  }

  async function loadState() {
    isInternalStateLoadOrRestore = true;
    isBootstrappingApp = true;
    hasRealUserEditsInCurrentSession = false;

    try {
      let loadedOAuth = await idbGetRecord('oauth_config');
      if (!loadedOAuth) {
        loadedOAuth = safeLocalGet(OAUTH_STORAGE_KEY) || safeLocalGet(LEGACY_OAUTH_KEY);
      }
      if (root.oauthConfig) {
        if (loadedOAuth && typeof loadedOAuth === 'object') {
          root.oauthConfig = Object.assign({}, root.oauthConfig, loadedOAuth, {
            id: 'oauth_config',
            clientId: (loadedOAuth.clientId || root.oauthConfig.clientId || DEFAULT_GOOGLE_CLIENT_ID).trim(),
            autoSync: loadedOAuth.autoSync !== false
          });
        } else {
          root.oauthConfig.clientId = DEFAULT_GOOGLE_CLIENT_ID;
          root.oauthConfig.autoSync = true;
        }
      }

      const idbPrimary = await idbGetRecord('primary_workspace');
      const idbMirror = await idbGetRecord('google_drive_cloud_mirror');
      const localSnap = safeLocalGet(LOCAL_FALLBACK_KEY);
      const outboxSnap = safeLocalGet(OFFLINE_OUTBOX_KEY);
      const dirtyTs = getSavedDirtyTimestamp();

      const candidates = [idbPrimary, idbMirror, localSnap, outboxSnap].filter((x) => x && typeof x === 'object');
      const defs = E.buildDefaultData();

      if (candidates.length === 0) {
        hydrateWorkspaceIntoState(null, defs);
        root.state.lastSaved = 0;
        hasLocalDirtyEdits = false;
      } else {
        candidates.sort((a, b) => Number(b.lastSaved || 0) - Number(a.lastSaved || 0));
        const newest = candidates[0];
        hydrateWorkspaceIntoState(newest, defs);
        hasLocalDirtyEdits = Boolean(dirtyTs > 0 && outboxSnap);
      }

      hasFinishedInitialLocalLoad = true;
      enforcePausedTimerAtLastTimeOnStartup();
      lastSavedDataSignature = E.computeCoreDataSignature(root.state);

      try {
        const savedHandleRec = await idbGetRecord('disk_file_handle_record');
        if (savedHandleRec && savedHandleRec.handle) {
          root.diskFileHandle = savedHandleRec.handle;
          root.state.linkedDiskFileName = savedHandleRec.fileName || root.diskFileHandle.name || DRIVE_BACKUP_FILENAME;
          const granted = await verifyDiskHandlePermission(root.diskFileHandle, false);
          updateSyncStatusBadge(granted ? 'synced_disk' : 'disk_needs_permission');
        } else {
          updateSyncStatusBadge(hasLocalDirtyEdits ? 'offline_queued' : 'saved_local');
        }
      } catch (e) {}
    } finally {
      isInternalStateLoadOrRestore = false;
      isBootstrappingApp = false;
      if (root.state) {
        lastSavedDataSignature = E.computeCoreDataSignature(root.state);
      }
    }

    renderGoogleAccountUI();

    setTimeout(() => {
      if (navigator.onLine) {
        smartReconcileWithGoogleCloud(false);
      }
    }, 300);
  }

  /* ========================================================================
   * DRIFT-FREE FOCUS TIMER, POMODORO CYCLES & FOCUS SESSION LOGGING
   * ======================================================================== */
  function commitSessionSecondsToLog() {
    if (!root.state || activeSessionAccumSec < 10) {
      activeSessionAccumSec = 0;
      return;
    }
    const task = root.state.tasks.find((t) => t.id === (activeSessionTaskId || root.state.activeTaskId));
    if (!Array.isArray(root.state.focusSessions)) root.state.focusSessions = [];
    root.state.focusSessions.unshift({
      id: E.uid('fs'),
      taskId: task ? task.id : null,
      projectId: task ? (task.projectId || null) : null,
      durationSec: Math.round(activeSessionAccumSec),
      mode: root.state.timerMode || 'countdown',
      endedAt: Date.now()
    });
    if (root.state.focusSessions.length > 500) {
      root.state.focusSessions = root.state.focusSessions.slice(0, 500);
    }
    activeSessionAccumSec = 0;
    activeSessionTaskId = null;
  }

  function updateTimerTickDOMOnly(activeTask) {
    const st = root.state;
    if (!st) return;
    const formattedClock = E.formatMMSS(st.countdownRemainingSec);

    const getEl = typeof root.getEl === 'function' ? root.getEl : (id) => document.getElementById(id);
    const disp = getEl('timerDigitalDisplay');
    if (disp) disp.textContent = formattedClock;

    const miniHeaderClock = document.getElementById('lblHeaderMiniTimer');
    if (miniHeaderClock) miniHeaderClock.textContent = formattedClock;

    const dockClock = getEl('dockDigitalClock');
    if (dockClock) dockClock.textContent = formattedClock;

    if (activeTask) {
      const formattedHMS = E.formatHMS(Number(activeTask.trackedSeconds) || 0);
      document.querySelectorAll(`[data-task-tracked-id="${activeTask.id}"]`).forEach((el) => {
        el.textContent = formattedHMS;
      });
      const actualTaskTimeEl = getEl('valWidgetActualTaskTime');
      if (actualTaskTimeEl && st.activeTaskId === activeTask.id) {
        actualTaskTimeEl.textContent = formattedHMS;
      }
    }

    const totalTrackedSec = st.tasks.reduce((acc, t) => acc + (Number(t.trackedSeconds) || 0), 0);
    const kpiTracked = document.getElementById('valKpiTracked');
    if (kpiTracked) kpiTracked.textContent = E.formatHMS(totalTrackedSec);

    const progressBar = getEl('timerProgressFill');
    if (progressBar) {
      const total = Math.max(1, Number(st.countdownTotalSec) || 2700);
      const pct = st.timerMode === 'stopwatch'
        ? ((st.countdownRemainingSec % 60) / 60) * 100
        : Math.max(0, Math.min(100, ((total - st.countdownRemainingSec) / total) * 100));
      progressBar.style.width = `${pct.toFixed(1)}%`;
    }

    if (st.isTimerRunning && activeTask) {
      document.title = `⏱️ ${formattedClock} — Munjiz`;
    } else {
      document.title = 'Munjiz';
    }

    if (document.pictureInPictureElement && typeof root.drawCompactBarOnCanvas === 'function') {
      root.drawCompactBarOnCanvas();
    }
  }

  function stopAndFlushActiveTaskTimer() {
    if (root.mainTimerInterval) {
      clearInterval(root.mainTimerInterval);
      root.mainTimerInterval = null;
    }
    const st = root.state;
    if (!st) return null;
    const prevTask = st.tasks.find((t) => t.id === st.activeTaskId) || st.tasks[0] || null;
    if (st.isTimerRunning && prevTask && lastTickWallClock) {
      const extraSec = Math.floor((Date.now() - lastTickWallClock) / 1000);
      if (extraSec > 0 && extraSec < 14400) {
        prevTask.trackedSeconds = (Number(prevTask.trackedSeconds) || 0) + extraSec;
        prevTask.updatedAt = Date.now();
        activeSessionAccumSec += extraSec;
      }
    }
    commitSessionSecondsToLog();
    lastTickWallClock = 0;
    st.isTimerRunning = false;
    persistLiveTimerCheckpoint(true);
    return prevTask;
  }

  function advancePomodoroPhase(st) {
    const cfg = st.pomodoroSettings || { focusMins: 25, shortBreakMins: 5, longBreakMins: 15, cyclesBeforeLong: 4 };
    if (st.pomodoroPhase === 'focus') {
      const cyclesLimit = Number(cfg.cyclesBeforeLong) || 4;
      if ((st.pomodoroCycle || 1) >= cyclesLimit) {
        st.pomodoroPhase = 'long_break';
        st.countdownTotalSec = (Number(cfg.longBreakMins) || 15) * 60;
        st.countdownRemainingSec = st.countdownTotalSec;
      } else {
        st.pomodoroPhase = 'short_break';
        st.countdownTotalSec = (Number(cfg.shortBreakMins) || 5) * 60;
        st.countdownRemainingSec = st.countdownTotalSec;
      }
    } else {
      if (st.pomodoroPhase === 'long_break') {
        st.pomodoroCycle = 1;
      } else {
        st.pomodoroCycle = (Number(st.pomodoroCycle) || 1) + 1;
      }
      st.pomodoroPhase = 'focus';
      st.countdownTotalSec = (Number(cfg.focusMins) || 25) * 60;
      st.countdownRemainingSec = st.countdownTotalSec;
    }
  }

  function toggleTimerStartPause() {
    const st = root.state;
    if (!st) return;

    if (st.isTimerRunning) {
      stopAndFlushActiveTaskTimer();
      if (typeof root.renderFocusTimerWidget === 'function') root.renderFocusTimerWidget();
      saveState(true);
      return;
    }

    if (!st.activeTaskId && st.tasks.length > 0) {
      st.activeTaskId = st.tasks[0].id;
    }

    st.isTimerRunning = true;
    if (st.timerMode !== 'stopwatch' && (!st.countdownRemainingSec || st.countdownRemainingSec <= 0)) {
      st.countdownRemainingSec = Number(st.countdownTotalSec) || 2700;
    }

    activeSessionTaskId = st.activeTaskId;
    lastTickWallClock = Date.now();
    persistLiveTimerCheckpoint(true);

    if (root.mainTimerInterval) {
      clearInterval(root.mainTimerInterval);
      root.mainTimerInterval = null;
    }

    let timerTickCounter = 0;
    root.mainTimerInterval = setInterval(() => {
      if (!st.isTimerRunning) {
        clearInterval(root.mainTimerInterval);
        root.mainTimerInterval = null;
        return;
      }

      timerTickCounter += 1;
      const now = Date.now();
      const rawDelta = Math.round((now - (lastTickWallClock || now - 1000)) / 1000);
      const deltaSec = Math.max(1, Math.min(3600, rawDelta));
      lastTickWallClock = now;

      const activeTask = Array.isArray(st.tasks)
        ? (st.tasks.find((t) => t.id === st.activeTaskId) || st.tasks[0])
        : null;

      const isBreakPhase = st.timerMode === 'pomodoro' && st.pomodoroPhase !== 'focus';
      if (activeTask && !isBreakPhase) {
        st.activeTaskId = activeTask.id;
        activeTask.trackedSeconds = (Number(activeTask.trackedSeconds) || 0) + deltaSec;
        activeTask.updatedAt = now;
        activeSessionAccumSec += deltaSec;
      }

      if (st.timerMode === 'stopwatch') {
        st.countdownRemainingSec = (Number(st.countdownRemainingSec) || 0) + deltaSec;
      } else {
        const nextRem = (Number(st.countdownRemainingSec) || 0) - deltaSec;
        if (nextRem > 0) {
          st.countdownRemainingSec = nextRem;
        } else {
          st.countdownRemainingSec = 0;
          st.isTimerRunning = false;
          clearInterval(root.mainTimerInterval);
          root.mainTimerInterval = null;
          lastTickWallClock = 0;

          if (!isBreakPhase) commitSessionSecondsToLog();
          if (st.timerMode === 'pomodoro') {
            const finishedFocus = st.pomodoroPhase === 'focus';
            advancePomodoroPhase(st);
            if (typeof root.playChime === 'function') root.playChime('complete');
            if (typeof root.showToast === 'function') {
              root.showToast(
                finishedFocus
                  ? (st.lang === 'ar' ? '🍅 انتهى شوط البومودورو! حان وقت الاستراحة القصيرة.' : '🍅 Pomodoro complete! Time for a well-earned break.')
                  : (st.lang === 'ar' ? '⚡ انتهت الاستراحة! استعد لشوط التركيز التالي.' : '⚡ Break complete! Ready for the next focus cycle.'),
                'success'
              );
            }
          } else {
            if (typeof root.playChime === 'function') root.playChime('complete');
            if (typeof root.showToast === 'function') {
              root.showToast(st.lang === 'ar' ? '🎉 اكتملت الجلسة! عمل رائع.' : '🎉 Session complete! Great focus.', 'success');
            }
          }

          persistLiveTimerCheckpoint(true);
          if (typeof root.renderFocusTimerWidget === 'function') root.renderFocusTimerWidget();
          if (typeof root.renderKpis === 'function') root.renderKpis();
          saveState(true);
          return;
        }
      }

      // Only write the tiny ~180-byte live timer checkpoint each tick; mirror full workspace every 30s (or on pause/stop/unload)
      persistLiveTimerCheckpoint(false, (timerTickCounter % 30) !== 0);
      updateTimerTickDOMOnly(activeTask);
    }, 1000);

    if (typeof root.renderFocusTimerWidget === 'function') root.renderFocusTimerWidget();
    saveState(true);
  }

  /* ========================================================================
   * LIFECYCLE EVENT LISTENERS & BACKGROUND HEARTBEATS
   * ======================================================================== */
  let lastUnloadSyncTriggeredAt = 0;

  function handleAppCloseOrHide(isUnload) {
    const st = root.state;
    if (!st) return;
    if (autoSyncDebounceTimer) {
      clearTimeout(autoSyncDebounceTimer);
      autoSyncDebounceTimer = null;
    }
    if (deferredSaveTimerId) {
      clearTimeout(deferredSaveTimerId);
      deferredSaveTimerId = null;
      if (st && hasFinishedInitialLocalLoad && !isInternalStateLoadOrRestore) {
        const snapRaw = JSON.stringify(Object.assign({}, st, { id: 'primary_workspace', isTimerRunning: false }));
        safeLocalSetRaw(LOCAL_FALLBACK_KEY, snapRaw);
      }
    }
    const wasRunning = Boolean(st.isTimerRunning);
    if (isUnload && wasRunning) {
      stopAndFlushActiveTaskTimer();
    }
    if (wasRunning && hasFinishedInitialLocalLoad) {
      const now = Date.now();
      st.lastSaved = now;
      hasRealUserEditsInCurrentSession = true;
      markDirtyEdit(now);
    }
    persistLiveTimerCheckpoint(true);
    const hasPending = hasRealUserEditsInCurrentSession || hasLocalDirtyEdits || getSavedDirtyTimestamp() > 0;
    if (hasPending && hasFinishedInitialLocalLoad) {
      const outboxSnap = JSON.parse(JSON.stringify(Object.assign({}, st, {
        id: 'primary_workspace',
        isTimerRunning: false,
        pendingOfflineCloudSync: true
      })));
      safeLocalSet(OFFLINE_OUTBOX_KEY, outboxSnap);
      safeLocalSet(LOCAL_FALLBACK_KEY, outboxSnap);
      if (!getSavedDirtyTimestamp()) markDirtyEdit(st.lastSaved || Date.now());
    }
    const nowMs = Date.now();
    if (hasPending && navigator.onLine && (isOAuthTokenValid() || isAppsScriptConfigured()) && (nowMs - lastUnloadSyncTriggeredAt > 400)) {
      lastUnloadSyncTriggeredAt = nowMs;
      syncToGoogleDriveNow(false, true);
    }
  }

  window.addEventListener('pagehide', () => handleAppCloseOrHide(true));
  window.addEventListener('beforeunload', () => handleAppCloseOrHide(true));

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      handleAppCloseOrHide(false);
    } else if (document.visibilityState === 'visible' && navigator.onLine) {
      smartReconcileWithGoogleCloud(false);
    }
  });

  window.addEventListener('focus', () => {
    if (navigator.onLine) pollCloudForRemoteChanges();
  });

  window.addEventListener('online', () => {
    if (typeof root.showToast === 'function' && root.state) {
      root.showToast(
        root.state.lang === 'ar'
          ? '🌐 عاد الاتصال بالإنترنت — جاري مزامنة التعديلات...'
          : '🌐 Back online — syncing queued changes...',
        'info'
      );
    }
    flushOfflineSyncQueue();
  });

  window.addEventListener('offline', () => {
    updateSyncStatusBadge(root.diskFileHandle ? 'synced_disk' : 'offline_queued');
    if (typeof root.showToast === 'function' && root.state) {
      root.showToast(
        root.state.lang === 'ar'
          ? '📴 وضع عدم الاتصال: الحفظ التلقائي المحلي نشط 100%'
          : '📴 Working offline — Local & Disk auto-save active 100%',
        'info'
      );
    }
  });

  if (!periodicSyncHeartbeat) {
    periodicSyncHeartbeat = setInterval(() => {
      const hasPending = hasLocalDirtyEdits || getSavedDirtyTimestamp() > 0 || hasRealUserEditsInCurrentSession;
      if (!navigator.onLine || !hasPending || !root.oauthConfig || root.oauthConfig.autoSync === false) return;
      if (isOAuthTokenValid() || isAppsScriptConfigured()) {
        syncToGoogleDriveNow(false, false);
      } else if (hasSavedGoogleConnection() && (Date.now() - lastSilentRefreshAttemptAt > 120000)) {
        lastSilentRefreshAttemptAt = Date.now();
        ensureFreshDriveAccessToken(false, true).then((tok) => {
          if (tok) syncToGoogleDriveNow(false, false);
          else updateSyncStatusBadge('resume_needed');
        }).catch(() => {});
      }
    }, 8000);
  }

  if (!remotePollInterval) {
    remotePollInterval = setInterval(() => {
      if (navigator.onLine && document.visibilityState === 'visible') {
        pollCloudForRemoteChanges();
      }
    }, 20000);
  }

  if (!proactiveTokenTimer) {
    proactiveTokenTimer = setInterval(() => {
      if (navigator.onLine && isTokenNearExpiry() && hasSavedGoogleConnection() && !isAppsScriptConfigured()) {
        ensureFreshDriveAccessToken(false, true).catch(() => {});
      }
    }, 60000);
  }

  root.MunjizSync = {
    DEFAULT_GOOGLE_CLIENT_ID,
    DRIVE_BACKUP_FILENAME,
    saveState,
    scheduleSaveAfterPaint,
    loadState,
    saveOAuthConfig,
    scheduleExternalAutoSync,
    flushOfflineSyncQueue,
    linkLocalDiskAutoSyncFile,
    openBackupFromDiskPicker,
    writeStateToLinkedDiskFile,
    verifyDiskHandlePermission,
    isOAuthTokenValid,
    isAppsScriptConfigured,
    configureAppsScriptSync,
    generateRandomSyncSecret,
    generateAppsScriptCode,
    handleGoogleDriveConnect,
    quickGoogleSignInOrSync,
    syncToGoogleDriveNow,
    restoreFromGoogleDriveNow,
    smartReconcileWithGoogleCloud,
    saveAndSyncDirectToken,
    disconnectGoogleDrive,
    updateSyncStatusBadge,
    renderGoogleAccountUI,
    toggleTimerStartPause,
    stopAndFlushActiveTaskTimer,
    persistLiveTimerCheckpoint,
    updateTimerTickDOMOnly,
    runWithoutDirtyTracking,
    prehydrateFromLocalSync,
    hydrateWorkspaceIntoState,
    getSyncDiagnostics: () => ({
      hasLocalDirtyEdits,
      hasRealUserEditsInCurrentSession,
      isCloudSyncInProgress,
      localMutationEpoch,
      lastLocalUiMutationAt,
      lastKnownCloudModifiedMs,
      lastSyncError,
      isTokenValid: isOAuthTokenValid(),
      appsScriptEnabled: isAppsScriptConfigured()
    })
  };
}(typeof globalThis !== 'undefined' ? globalThis : window));
