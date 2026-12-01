// ===== Cross-Device Google Sign-In & Google Drive AppData Live Sync =====
// Client-side OAuth 2.0 via Google Identity Services + Drive API v3 (spaces=appDataFolder)
// Zero backend required: every user's progress & audio playback state syncs into their own private Google Drive.

(function () {
  'use strict';

  const cfg = window.HUB_SYNC_CONFIG;
  if (!cfg) return;

  const PREFIX = cfg.storagePrefix;
  const AUTH_KEY = `${PREFIX}-google-auth`;
  const META_KEY = `${PREFIX}-sync-meta`;
  const FILE_ID_KEY = `${PREFIX}-drive-file-id`;
  const SHARED_CLIENT_ID_KEY = 'hub-google-oauth-client-id';
  const APP_CLIENT_ID_KEY = `${PREFIX}-google-client-id`;
  const LAST_SYNC_KEY = `${PREFIX}-last-sync-at`;
  const DRIVE_SCOPES = [
    'https://www.googleapis.com/auth/drive.appdata',
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/userinfo.email'
  ].join(' ');

  let gisLoadPromise = null;
  let tokenClient = null;
  let tokenClientIdUsed = null;
  let syncTimer = null;
  let periodicTimer = null;
  let syncInFlight = false;
  let pendingResync = false;
  let pendingKeepalive = false;
  let lastPullAt = 0;
  let lastAudioSyncPing = 0;
  let uiStatus = 'idle'; // 'idle' | 'syncing' | 'synced' | 'reconnect' | 'error'
  let uiMessage = '';
  let modalEl = null;

  function safeJsonParse(raw, fallback) {
    try {
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch {
      return fallback;
    }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeAvatarUrl(url) {
    return /^https:\/\//i.test(url || '') ? escapeHtml(url) : '';
  }

  function readStorage(key, fallback = null) {
    try {
      return localStorage.getItem(key) ?? fallback;
    } catch {
      return fallback;
    }
  }

  function writeStorage(key, val) {
    try {
      localStorage.setItem(key, val);
    } catch {
      // Ignore storage quota / private mode errors
    }
  }

  function removeStorage(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore
    }
  }

  function getClientId() {
    const custom = (readStorage(APP_CLIENT_ID_KEY, '') || readStorage(SHARED_CLIENT_ID_KEY, '') || '').trim();
    if (custom) return custom;
    return (cfg.googleClientId || '').trim();
  }

  function saveCustomClientId(id) {
    const clean = (id || '').trim();
    if (clean) {
      writeStorage(SHARED_CLIENT_ID_KEY, clean);
      writeStorage(APP_CLIENT_ID_KEY, clean);
    } else {
      removeStorage(SHARED_CLIENT_ID_KEY);
      removeStorage(APP_CLIENT_ID_KEY);
    }
    tokenClient = null;
    tokenClientIdUsed = null;
  }

  function getAuth() {
    return safeJsonParse(readStorage(AUTH_KEY, ''), null);
  }

  function setAuth(auth) {
    if (auth) {
      writeStorage(AUTH_KEY, JSON.stringify(auth));
    } else {
      removeStorage(AUTH_KEY);
    }
  }

  function hasValidToken() {
    const auth = getAuth();
    return !!(auth && auth.accessToken && auth.expiresAt && auth.expiresAt > Date.now() + 20000);
  }

  function isSignedInSession() {
    const auth = getAuth();
    return !!(auth && (auth.email || auth.accessToken));
  }

  function getMeta() {
    const meta = safeJsonParse(readStorage(META_KEY, ''), {});
    if (!meta.clientId) {
      meta.clientId = 'dev_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      writeStorage(META_KEY, JSON.stringify(meta));
    }
    if (!meta.progress || typeof meta.progress !== 'object') meta.progress = {};
    if (!meta.audioPositions || typeof meta.audioPositions !== 'object') meta.audioPositions = {};
    return meta;
  }

  function saveMeta(meta) {
    writeStorage(META_KEY, JSON.stringify(meta));
  }

  // ===== Snapshot Build & Conflict-Free LWW Merge =====
  function buildLocalSnapshot() {
    const meta = getMeta();
    let metaDirty = false;
    const nowFallback = Date.now() - 1000;

    const rawProgress = safeJsonParse(readStorage(cfg.progressKey, '{}'), {});
    const rawPositions = safeJsonParse(readStorage(cfg.positionsKey, '{}'), {});
    const savedTheme = readStorage(cfg.themeKey, '') === 'light' ? 'light' : 'dark';
    const savedSpeed = parseFloat(readStorage(cfg.speedKey, '1') || '1');
    const savedAutoNextRaw = readStorage(cfg.autoNextKey, '');
    const savedAutoNext = savedAutoNextRaw === '' ? true : savedAutoNextRaw !== 'false';
    const savedLastSlug = readStorage(cfg.lastSlugKey, '');

    // Seed metadata timestamps for pre-existing local keys on first sync use
    const progressOut = {};
    for (const [slug, rec] of Object.entries(meta.progress)) {
      if (rec && typeof rec.updatedAt === 'number') {
        progressOut[slug] = { done: Boolean(rec.done), updatedAt: rec.updatedAt };
      }
    }
    for (const [slug, val] of Object.entries(rawProgress)) {
      if (val && !progressOut[slug]) {
        progressOut[slug] = { done: true, updatedAt: nowFallback };
        meta.progress[slug] = progressOut[slug];
        metaDirty = true;
      }
    }

    const positionsOut = {};
    for (const [slug, rec] of Object.entries(meta.audioPositions)) {
      if (rec && typeof rec.updatedAt === 'number') {
        positionsOut[slug] = {
          time: Number(rec.time) || 0,
          duration: Number(rec.duration) || 0,
          cleared: Boolean(rec.cleared),
          updatedAt: rec.updatedAt
        };
      }
    }
    for (const [slug, pos] of Object.entries(rawPositions)) {
      if (!pos || typeof pos !== 'object') continue;
      const ts = Number(pos.updatedAt) || nowFallback;
      if (!positionsOut[slug] || ts > positionsOut[slug].updatedAt) {
        positionsOut[slug] = {
          time: Number(pos.time) || 0,
          duration: Number(pos.duration) || 0,
          cleared: false,
          updatedAt: ts
        };
        meta.audioPositions[slug] = positionsOut[slug];
        metaDirty = true;
      }
    }

    if (metaDirty) saveMeta(meta);

    return {
      schemaVersion: 1,
      appId: cfg.appId,
      updatedAt: Math.max(
        meta.themeUpdatedAt || 0,
        meta.speedUpdatedAt || 0,
        meta.autoNextUpdatedAt || 0,
        meta.lastPlayedUpdatedAt || 0,
        ...Object.values(progressOut).map((x) => x.updatedAt || 0),
        ...Object.values(positionsOut).map((x) => x.updatedAt || 0),
        0
      ),
      theme: { value: savedTheme, updatedAt: meta.themeUpdatedAt || 0 },
      speed: { value: Number.isFinite(savedSpeed) ? savedSpeed : 1.0, updatedAt: meta.speedUpdatedAt || 0 },
      autoNext: { value: savedAutoNext, updatedAt: meta.autoNextUpdatedAt || 0 },
      lastPlayed: { slug: savedLastSlug, updatedAt: meta.lastPlayedUpdatedAt || 0 },
      progress: progressOut,
      audioPositions: positionsOut
    };
  }

  function pickNewerField(localField, remoteField, defaultVal) {
    const lTs = localField?.updatedAt || 0;
    const rTs = remoteField?.updatedAt || 0;
    if (rTs > lTs && remoteField) {
      return { val: { ...remoteField }, fromRemote: true };
    }
    return { val: localField ? { ...localField } : { ...defaultVal, updatedAt: 0 }, fromRemote: false };
  }

  function mergeSnapshots(local, remote) {
    if (!remote || typeof remote !== 'object') {
      return { merged: local, changedLocal: false, changedRemote: true };
    }

    let changedLocal = false;
    let changedRemote = false;

    const themePick = pickNewerField(local.theme, remote.theme, { value: 'dark' });
    if (themePick.fromRemote) changedLocal = true;
    else if ((local.theme?.updatedAt || 0) > (remote.theme?.updatedAt || 0)) changedRemote = true;

    const speedPick = pickNewerField(local.speed, remote.speed, { value: 1.0 });
    if (speedPick.fromRemote) changedLocal = true;
    else if ((local.speed?.updatedAt || 0) > (remote.speed?.updatedAt || 0)) changedRemote = true;

    const autoPick = pickNewerField(local.autoNext, remote.autoNext, { value: true });
    if (autoPick.fromRemote) changedLocal = true;
    else if ((local.autoNext?.updatedAt || 0) > (remote.autoNext?.updatedAt || 0)) changedRemote = true;

    const lastPick = pickNewerField(local.lastPlayed, remote.lastPlayed, { slug: '' });
    if (lastPick.fromRemote) changedLocal = true;
    else if ((local.lastPlayed?.updatedAt || 0) > (remote.lastPlayed?.updatedAt || 0)) changedRemote = true;

    const progress = {};
    const allProgSlugs = new Set([
      ...Object.keys(local.progress || {}),
      ...Object.keys(remote.progress || {})
    ]);
    for (const slug of allProgSlugs) {
      const l = local.progress?.[slug];
      const r = remote.progress?.[slug];
      const lTs = l?.updatedAt || 0;
      const rTs = r?.updatedAt || 0;
      if (r && (!l || rTs > lTs)) {
        progress[slug] = { done: Boolean(r.done), updatedAt: rTs };
        if (!l || Boolean(l.done) !== Boolean(r.done) || lTs !== rTs) changedLocal = true;
      } else if (l) {
        progress[slug] = { done: Boolean(l.done), updatedAt: lTs };
        if (!r || lTs > rTs || Boolean(l.done) !== Boolean(r.done)) changedRemote = true;
      }
    }

    const audioPositions = {};
    const allPosSlugs = new Set([
      ...Object.keys(local.audioPositions || {}),
      ...Object.keys(remote.audioPositions || {})
    ]);
    for (const slug of allPosSlugs) {
      const l = local.audioPositions?.[slug];
      const r = remote.audioPositions?.[slug];
      const lTs = l?.updatedAt || 0;
      const rTs = r?.updatedAt || 0;
      if (r && (!l || rTs > lTs)) {
        audioPositions[slug] = {
          time: Number(r.time) || 0,
          duration: Number(r.duration) || 0,
          cleared: Boolean(r.cleared),
          updatedAt: rTs
        };
        if (!l || l.time !== audioPositions[slug].time || Boolean(l.cleared) !== audioPositions[slug].cleared || lTs !== rTs) {
          changedLocal = true;
        }
      } else if (l) {
        audioPositions[slug] = {
          time: Number(l.time) || 0,
          duration: Number(l.duration) || 0,
          cleared: Boolean(l.cleared),
          updatedAt: lTs
        };
        if (!r || lTs > rTs) changedRemote = true;
      }
    }

    const merged = {
      schemaVersion: 1,
      appId: cfg.appId,
      updatedAt: Date.now(),
      theme: themePick.val,
      speed: speedPick.val,
      autoNext: autoPick.val,
      lastPlayed: lastPick.val,
      progress,
      audioPositions
    };

    return { merged, changedLocal, changedRemote };
  }

  function applySnapshotToLocal(snapshot) {
    const meta = getMeta();
    const nextProgress = {};
    const nextMetaProgress = {};

    for (const [slug, rec] of Object.entries(snapshot.progress || {})) {
      if (rec.done) nextProgress[slug] = true;
      nextMetaProgress[slug] = { done: Boolean(rec.done), updatedAt: rec.updatedAt || Date.now() };
    }
    writeStorage(cfg.progressKey, JSON.stringify(nextProgress));
    meta.progress = nextMetaProgress;

    const nextPositions = {};
    const nextMetaPositions = {};
    for (const [slug, rec] of Object.entries(snapshot.audioPositions || {})) {
      const cleanRec = {
        time: Number(rec.time) || 0,
        duration: Number(rec.duration) || 0,
        cleared: Boolean(rec.cleared),
        updatedAt: rec.updatedAt || Date.now()
      };
      nextMetaPositions[slug] = cleanRec;
      if (!cleanRec.cleared && cleanRec.time > 0) {
        nextPositions[slug] = {
          time: cleanRec.time,
          duration: cleanRec.duration,
          updatedAt: cleanRec.updatedAt
        };
      }
    }
    writeStorage(cfg.positionsKey, JSON.stringify(nextPositions));
    meta.audioPositions = nextMetaPositions;

    if (snapshot.theme && (snapshot.theme.updatedAt || 0) > (meta.themeUpdatedAt || 0)) {
      const nextTheme = snapshot.theme.value === 'light' ? 'light' : 'dark';
      writeStorage(cfg.themeKey, nextTheme);
      meta.themeUpdatedAt = snapshot.theme.updatedAt;
      window.dispatchEvent(new CustomEvent(cfg.themeEvent, { detail: { theme: nextTheme } }));
    }

    if (snapshot.speed && (snapshot.speed.updatedAt || 0) > (meta.speedUpdatedAt || 0)) {
      writeStorage(cfg.speedKey, String(snapshot.speed.value || 1.0));
      meta.speedUpdatedAt = snapshot.speed.updatedAt;
    }

    if (snapshot.autoNext && (snapshot.autoNext.updatedAt || 0) > (meta.autoNextUpdatedAt || 0)) {
      writeStorage(cfg.autoNextKey, String(snapshot.autoNext.value !== false));
      meta.autoNextUpdatedAt = snapshot.autoNext.updatedAt;
    }

    if (snapshot.lastPlayed && (snapshot.lastPlayed.updatedAt || 0) > (meta.lastPlayedUpdatedAt || 0)) {
      if (snapshot.lastPlayed.slug) {
        writeStorage(cfg.lastSlugKey, snapshot.lastPlayed.slug);
      } else {
        removeStorage(cfg.lastSlugKey);
      }
      meta.lastPlayedUpdatedAt = snapshot.lastPlayed.updatedAt;
    }

    saveMeta(meta);
    window.dispatchEvent(new CustomEvent(cfg.progressEvent, { detail: { source: 'cloud-sync' } }));
    window.dispatchEvent(new CustomEvent(cfg.syncEvent, { detail: { snapshot } }));
  }

  // ===== Recording Local Mutations (Called by app.js & audio-player.js) =====
  function recordProgress(slug, isDone) {
    if (!slug) return;
    const meta = getMeta();
    meta.progress[slug] = { done: Boolean(isDone), updatedAt: Date.now() };
    saveMeta(meta);
    schedulePush(1400);
  }

  function recordAudioPosition(slug, time, duration, immediate = false) {
    if (!slug || !Number.isFinite(time)) return;
    const meta = getMeta();
    const now = Date.now();
    meta.audioPositions[slug] = {
      time: Math.floor(time),
      duration: Number.isFinite(duration) ? Math.floor(duration) : 0,
      cleared: false,
      updatedAt: now
    };
    meta.lastPlayedUpdatedAt = now;
    saveMeta(meta);

    if (immediate) {
      schedulePush(250);
    } else if (now - lastAudioSyncPing > 12000) {
      lastAudioSyncPing = now;
      schedulePush(1000);
    }
  }

  function recordAudioCleared(slug) {
    if (!slug) return;
    const meta = getMeta();
    meta.audioPositions[slug] = {
      time: 0,
      duration: 0,
      cleared: true,
      updatedAt: Date.now()
    };
    saveMeta(meta);
    schedulePush(600);
  }

  function recordTheme(theme) {
    const meta = getMeta();
    meta.themeUpdatedAt = Date.now();
    saveMeta(meta);
    schedulePush(1000);
  }

  function recordSpeed(rate) {
    const meta = getMeta();
    meta.speedUpdatedAt = Date.now();
    saveMeta(meta);
    schedulePush(1200);
  }

  function recordAutoNext(val) {
    const meta = getMeta();
    meta.autoNextUpdatedAt = Date.now();
    saveMeta(meta);
    schedulePush(1200);
  }

  // ===== Google Identity Services & Google Drive appDataFolder REST API =====
  function loadGisScript() {
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    if (!window.location.protocol.startsWith('http')) {
      return Promise.reject(new Error('Google Sign-In requires http(s) origin (localhost or Netlify).'));
    }
    if (gisLoadPromise) return gisLoadPromise;

    gisLoadPromise = new Promise((resolve, reject) => {
      const existing = document.querySelector('script[src^="https://accounts.google.com/gsi/client"]');
      if (existing) {
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error('Failed to load Google Sign-In script')), { once: true });
        return;
      }
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.defer = true;
      s.onload = () => resolve();
      s.onerror = () => {
        gisLoadPromise = null;
        reject(new Error('Could not reach accounts.google.com. Check your internet connection.'));
      };
      document.head.appendChild(s);
    });
    return gisLoadPromise;
  }

  async function fetchUserProfile(token) {
    try {
      const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!res.ok) return {};
      const data = await res.json();
      return {
        email: data.email || '',
        name: data.name || data.given_name || 'Google User',
        picture: data.picture || ''
      };
    } catch {
      return {};
    }
  }

  async function signIn(options = {}) {
    const clientId = getClientId();
    if (!clientId) {
      openSyncModal(true);
      setUiStatus('idle', 'Add your Google OAuth Client ID below to connect.');
      return false;
    }
    if (!window.location.protocol.startsWith('http')) {
      openSyncModal(false);
      setUiStatus('error', 'Google Sign-In works on localhost or HTTPS websites (not file://).');
      return false;
    }

    setUiStatus('syncing', 'Connecting to Google...');
    try {
      await loadGisScript();
    } catch (err) {
      setUiStatus('error', err.message || 'Offline — cannot load Google Sign-In.');
      return false;
    }

    return new Promise((resolve) => {
      if (!tokenClient || tokenClientIdUsed !== clientId) {
        tokenClientIdUsed = clientId;
        tokenClient = window.google.accounts.oauth2.initTokenClient({
          client_id: clientId,
          scope: DRIVE_SCOPES,
          callback: async (resp) => {
            if (resp.error || !resp.access_token) {
              setUiStatus('error', resp.error_description || resp.error || 'Google sign-in was cancelled.');
              resolve(false);
              return;
            }
            const expiresIn = Number(resp.expires_in) || 3500;
            const prevAuth = getAuth() || {};
            const profile = await fetchUserProfile(resp.access_token);
            setAuth({
              accessToken: resp.access_token,
              expiresAt: Date.now() + expiresIn * 1000,
              clientId,
              email: profile.email || prevAuth.email || '',
              name: profile.name || prevAuth.name || 'Google Account',
              picture: profile.picture || prevAuth.picture || ''
            });
            await syncNow({ reason: 'signin' });
            renderSyncUI();
            resolve(true);
          },
          error_callback: (err) => {
            setUiStatus('error', err?.message || 'Google sign-in popup blocked or closed.');
            resolve(false);
          }
        });
      }

      const prevEmail = getAuth()?.email;
      const prompt = options.prompt ?? (prevEmail ? '' : 'select_account');
      tokenClient.requestAccessToken({ prompt, hint: prevEmail || undefined });
    });
  }

  function signOut() {
    const auth = getAuth();
    if (auth?.accessToken && window.google?.accounts?.oauth2?.revoke) {
      try {
        window.google.accounts.oauth2.revoke(auth.accessToken, () => {});
      } catch {
        // Ignore
      }
    }
    setAuth(null);
    removeStorage(FILE_ID_KEY);
    removeStorage(LAST_SYNC_KEY);
    setUiStatus('idle', 'Signed out. Local progress remains on this device.');
  }

  async function driveRequest(url, options = {}) {
    const auth = getAuth();
    if (!auth?.accessToken) throw new Error('UNAUTHENTICATED');

    const res = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        ...(options.headers || {})
      }
    });

    if (res.status === 401) {
      const preserved = { ...auth, accessToken: '', expiresAt: 0 };
      setAuth(preserved);
      throw new Error('TOKEN_EXPIRED');
    }
    return res;
  }

  async function findOrReadRemoteFile() {
    let cachedId = readStorage(FILE_ID_KEY, '');
    if (cachedId) {
      const mediaRes = await driveRequest(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cachedId)}?alt=media`
      );
      if (mediaRes.ok) {
        const text = await mediaRes.text();
        return { fileId: cachedId, data: safeJsonParse(text, null) };
      }
      if (mediaRes.status === 404) {
        removeStorage(FILE_ID_KEY);
        cachedId = '';
      } else {
        throw new Error(`Drive read error (${mediaRes.status})`);
      }
    }

    const q = encodeURIComponent(`name='${cfg.driveFileName}' and trashed=false`);
    const listRes = await driveRequest(
      `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&orderBy=modifiedTime desc&fields=files(id,name,modifiedTime)&pageSize=5`
    );
    if (!listRes.ok) {
      throw new Error(`Drive search error (${listRes.status})`);
    }
    const listJson = await listRes.json();
    const files = listJson.files || [];
    if (!files.length) {
      return { fileId: null, data: null };
    }

    const fileId = files[0].id;
    writeStorage(FILE_ID_KEY, fileId);
    const mediaRes = await driveRequest(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`
    );
    if (!mediaRes.ok) {
      throw new Error(`Drive download error (${mediaRes.status})`);
    }
    const text = await mediaRes.text();
    return { fileId, data: safeJsonParse(text, null) };
  }

  async function writeRemoteFile(fileId, payload, keepalive = false) {
    const bodyJson = JSON.stringify(payload);
    if (fileId) {
      const res = await driveRequest(
        `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json; charset=UTF-8' },
          body: bodyJson,
          keepalive
        }
      );
      if (res.status === 404) {
        removeStorage(FILE_ID_KEY);
        return writeRemoteFile(null, payload, keepalive);
      }
      if (!res.ok) throw new Error(`Drive update error (${res.status})`);
      return fileId;
    }

    const boundary = 'jsbhub_' + Math.random().toString(36).slice(2);
    const multipartBody =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify({ name: cfg.driveFileName, parents: ['appDataFolder'] }) +
      `\r\n--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      bodyJson +
      `\r\n--${boundary}--`;

    const createRes = await driveRequest(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: multipartBody,
        keepalive
      }
    );
    if (!createRes.ok) throw new Error(`Drive create error (${createRes.status})`);
    const created = await createRes.json();
    if (created.id) writeStorage(FILE_ID_KEY, created.id);
    return created.id;
  }

  async function syncNow(options = {}) {
    if (!isSignedInSession()) {
      setUiStatus('idle', '');
      return false;
    }
    if (!hasValidToken()) {
      setUiStatus('reconnect', 'Session expired — tap Reconnect to resume Google Drive sync.');
      return false;
    }
    if (!navigator.onLine) {
      setUiStatus('idle', 'Offline — saved locally; will sync automatically when online.');
      return false;
    }

    if (syncInFlight) {
      pendingResync = true;
      if (options.keepalive) pendingKeepalive = true;
      return false;
    }

    syncInFlight = true;
    const keepalive = Boolean(options.keepalive);
    setUiStatus('syncing', 'Syncing with Google Drive...');

    try {
      const local = buildLocalSnapshot();
      const { fileId, data: remote } = await findOrReadRemoteFile();
      const { merged, changedLocal, changedRemote } = mergeSnapshots(local, remote);

      if (changedLocal) {
        applySnapshotToLocal(merged);
      }

      if (!fileId || changedRemote || !remote) {
        await writeRemoteFile(fileId, merged, keepalive);
      }

      lastPullAt = Date.now();
      writeStorage(LAST_SYNC_KEY, String(lastPullAt));
      setUiStatus('synced', `Live synced just now`);
      return true;
    } catch (err) {
      if (err.message === 'TOKEN_EXPIRED' || err.message === 'UNAUTHENTICATED') {
        setUiStatus('reconnect', 'Google authorization expired — tap Reconnect.');
      } else {
        setUiStatus('error', err.message || 'Sync failed — saved locally.');
      }
      return false;
    } finally {
      syncInFlight = false;
      if (pendingResync) {
        const ka = pendingKeepalive;
        pendingResync = false;
        pendingKeepalive = false;
        syncNow({ reason: 'queued', keepalive: ka });
      }
    }
  }

  function schedulePush(delayMs = 1400) {
    if (!hasValidToken()) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncNow({ reason: 'mutation' });
    }, delayMs);
  }

  // ===== Manual JSON Export & Import (Works Offline & on file:// Too) =====
  function exportBackupJson() {
    const payload = buildLocalSnapshot();
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = cfg.driveFileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setUiStatus(hasValidToken() ? 'synced' : 'idle', 'Downloaded portable backup JSON.');
  }

  function importBackupFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const imported = safeJsonParse(reader.result, null);
      if (!imported || typeof imported !== 'object' || !imported.progress) {
        setUiStatus('error', 'Invalid sync backup file.');
        return;
      }
      const local = buildLocalSnapshot();
      const { merged } = mergeSnapshots(local, imported);
      applySnapshotToLocal(merged);
      setUiStatus(hasValidToken() ? 'syncing' : 'idle', 'Merged backup into this device.');
      if (hasValidToken()) syncNow({ reason: 'import' });
      else renderSyncUI();
    };
    reader.readAsText(file);
  }

  // ===== UI Helpers: Navbar Button + Sync Modal =====
  function formatLastSync() {
    const ts = parseInt(readStorage(LAST_SYNC_KEY, '0') || '0', 10);
    if (!ts) return 'Not synced yet';
    const sec = Math.floor((Date.now() - ts) / 1000);
    if (sec < 10) return 'Just now';
    if (sec < 60) return `${sec}s ago`;
    const mins = Math.floor(sec / 60);
    if (mins < 60) return `${mins}m ago`;
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function setUiStatus(status, msg) {
    uiStatus = status;
    if (msg !== undefined) uiMessage = msg;
    renderSyncUI();
  }

  function renderNavButton() {
    const actions = document.querySelector('.nav-actions');
    if (!actions) return null;

    let btn = document.getElementById('sync-nav-btn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'sync-nav-btn';
      btn.className = 'sync-nav-btn';
      btn.setAttribute('aria-label', 'Google Drive Sync');
      btn.title = 'Cross-Device Google Drive Sync';
      btn.addEventListener('click', () => openSyncModal());
      const themeBtn = document.getElementById('theme-toggle');
      if (themeBtn) {
        actions.insertBefore(btn, themeBtn);
      } else {
        actions.appendChild(btn);
      }
    }

    const auth = getAuth();
    const signedIn = isSignedInSession();
    const valid = hasValidToken();

    let dotClass = 'idle';
    let label = 'Sync';
    if (uiStatus === 'syncing') {
      dotClass = 'syncing';
      label = 'Syncing';
    } else if (signedIn && !valid) {
      dotClass = 'warn';
      label = 'Reconnect';
    } else if (signedIn && valid) {
      dotClass = uiStatus === 'error' ? 'warn' : 'live';
      label = 'Synced';
    }

    const avatarSrc = signedIn ? safeAvatarUrl(auth?.picture) : '';
    const avatarHtml = avatarSrc
      ? `<img src="${avatarSrc}" alt="" class="sync-avatar" referrerpolicy="no-referrer">`
      : `<svg class="sync-cloud-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>`;

    btn.innerHTML = `${avatarHtml}<span class="sync-dot ${dotClass}"></span><span class="sync-btn-label">${escapeHtml(label)}</span>`;
    return btn;
  }

  function injectProgressSyncTrigger() {
    const hint = document.querySelector('.progress-section .progress-hint');
    const progSec = document.querySelector('.progress-section');
    if (!progSec || progSec.querySelector('.progress-sync-row')) return;

    const row = document.createElement('div');
    row.className = 'progress-sync-row';
    row.innerHTML = `
      <span class="progress-sync-summary"></span>
      <button type="button" class="progress-sync-trigger">☁️ Manage Sync</button>
    `;
    row.querySelector('.progress-sync-trigger').addEventListener('click', () => openSyncModal());
    if (hint) {
      progSec.insertBefore(row, hint.nextSibling);
    } else {
      progSec.appendChild(row);
    }
  }

  function updateProgressSyncSummary() {
    const el = document.querySelector('.progress-sync-summary');
    if (!el) return;
    const auth = getAuth();
    if (hasValidToken() && auth) {
      el.textContent = `Drive Sync ON (${auth.email || auth.name}) · ${formatLastSync()}`;
      el.classList.add('active');
    } else if (isSignedInSession()) {
      el.textContent = 'Google Drive session paused — tap Reconnect';
      el.classList.remove('active');
    } else {
      el.textContent = 'Sync across phone & laptop via Google Drive';
      el.classList.remove('active');
    }
  }

  function createModalIfNeeded() {
    if (modalEl) return modalEl;

    modalEl = document.createElement('div');
    modalEl.className = 'sync-modal-backdrop';
    modalEl.id = 'sync-modal-backdrop';
    modalEl.setAttribute('aria-hidden', 'true');
    modalEl.innerHTML = `
      <div class="sync-modal" role="dialog" aria-modal="true" aria-labelledby="sync-modal-title">
        <div class="sync-modal-header">
          <div>
            <div class="sync-modal-eyebrow">Cross-Device Live Sync</div>
            <h3 id="sync-modal-title">${cfg.appName} Sync</h3>
          </div>
          <button type="button" class="sync-modal-close" aria-label="Close sync dialog">✕</button>
        </div>
        <div class="sync-modal-body"></div>
      </div>
    `;

    modalEl.querySelector('.sync-modal-close').addEventListener('click', closeSyncModal);
    modalEl.addEventListener('click', (e) => {
      if (e.target === modalEl) closeSyncModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modalEl.classList.contains('open')) closeSyncModal();
    });

    document.body.appendChild(modalEl);
    return modalEl;
  }

  function openSyncModal(focusSetup = false) {
    createModalIfNeeded();
    modalEl.classList.add('open');
    modalEl.setAttribute('aria-hidden', 'false');
    renderModalBody(focusSetup);
  }

  function closeSyncModal() {
    if (!modalEl) return;
    modalEl.classList.remove('open');
    modalEl.setAttribute('aria-hidden', 'true');
  }

  function renderModalBody(expandSetup = false) {
    if (!modalEl || !modalEl.classList.contains('open')) return;
    const body = modalEl.querySelector('.sync-modal-body');
    if (!body) return;

    const auth = getAuth();
    const signedIn = isSignedInSession();
    const valid = hasValidToken();
    const clientId = getClientId();
    const isHttp = window.location.protocol.startsWith('http');
    const snap = buildLocalSnapshot();
    const completedCount = Object.values(snap.progress).filter((x) => x.done).length;
    const audioCount = Object.values(snap.audioPositions).filter((x) => !x.cleared && x.time > 0).length;

    const googleLogoSvg = `<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M23.5 12.27c0-.85-.08-1.68-.22-2.48H12v4.69h6.46a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.83z"/><path fill="#34A853" d="M12 24c3.24 0 5.95-1.07 7.94-2.9l-3.87-3c-1.07.72-2.45 1.15-4.07 1.15-3.13 0-5.78-2.11-6.73-4.96H1.27v3.11A12 12 0 0 0 12 24z"/><path fill="#FBBC05" d="M5.27 14.29A7.19 7.19 0 0 1 4.9 12c0-.79.14-1.57.37-2.29V6.6H1.27A12 12 0 0 0 0 12c0 1.94.46 3.77 1.27 5.4l4-3.11z"/><path fill="#EA4335" d="M12 4.75c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.27 6.6l4 3.11C6.22 6.86 8.87 4.75 12 4.75z"/></svg>`;

    const statusBanner = uiMessage
      ? `<div class="sync-status-banner ${escapeHtml(uiStatus)}">${escapeHtml(uiMessage)}</div>`
      : '';

    let accountSection = '';
    if (signedIn && auth) {
      const pic = safeAvatarUrl(auth.picture);
      const dispName = escapeHtml(auth.name || 'Google User');
      const dispEmail = escapeHtml(auth.email || 'Connected to Drive AppData');
      const initial = escapeHtml((auth.name || 'G')[0]);
      accountSection = `
        <div class="sync-account-card">
          <div class="sync-account-info">
            ${pic ? `<img src="${pic}" alt="" class="sync-account-pic" referrerpolicy="no-referrer">` : `<div class="sync-account-fallback">${initial}</div>`}
            <div>
              <div class="sync-account-name">${dispName}</div>
              <div class="sync-account-email">${dispEmail}</div>
              <div class="sync-account-time">Drive file: <code>${escapeHtml(cfg.driveFileName)}</code> · Last sync: ${escapeHtml(formatLastSync())}</div>
            </div>
          </div>
          <div class="sync-account-actions">
            ${valid
              ? `<button type="button" class="walk-primary-btn" id="sync-now-btn">${uiStatus === 'syncing' ? 'Syncing...' : '↻ Sync Now'}</button>`
              : `<button type="button" class="walk-primary-btn" id="sync-reconnect-btn">${googleLogoSvg}<span>Reconnect Google Drive</span></button>`
            }
            <button type="button" class="walk-secondary-btn" id="sync-switch-btn">Switch Account</button>
            <button type="button" class="walk-secondary-btn" id="sync-signout-btn">Sign Out</button>
          </div>
        </div>
      `;
    } else {
      accountSection = `
        <div class="sync-signin-card">
          <p class="sync-desc">Sign in with any Google account to sync completed modules, exact audio timestamps, playback speed, and theme live via your hidden Google Drive <code>appDataFolder</code> across all phones and laptops.</p>
          <button type="button" class="google-signin-btn" id="sync-google-btn">
            ${googleLogoSvg}
            <span>Continue with Google</span>
          </button>
          ${!isHttp ? `<p class="sync-origin-note">Currently opened via <code>file://</code>. Google OAuth popups require serving over <code>localhost</code> or an <code>https://</code> host like Netlify.</p>` : ''}
        </div>
      `;
    }

    const ownerConfigured = Boolean((cfg.googleClientId || '').trim());
    const setupOpen = expandSetup || !clientId;
    const ownerSetupHtml = ownerConfigured ? '' : `
      <details class="sync-setup-details" ${setupOpen ? 'open' : ''}>
        <summary>⚙️ Owner Setup: OAuth Client ID ${clientId ? '(Saved in browser · Bake into js/sync-config.js before deploy)' : '(1-Time Setup Before Deploy)'}</summary>
        <div class="sync-setup-content">
          <ol>
            <li>Create an OAuth 2.0 <strong>Web application</strong> Client ID in Google Cloud Console with <strong>Google Drive API</strong> enabled.</li>
            <li>Add Authorized JavaScript Origin: <code>${isHttp ? escapeHtml(window.location.origin) : 'https://your-site.netlify.app'}</code></li>
            <li>Paste the Client ID below to test locally, or paste it once into <code>js/sync-config.js</code> on both sites—once set there, this setup box is automatically hidden from all users.</li>
          </ol>
          <div class="sync-client-row">
            <input type="text" id="sync-client-id-input" placeholder="123456789-xxxx.apps.googleusercontent.com" value="${escapeHtml(clientId)}">
            <button type="button" class="walk-secondary-btn" id="sync-save-client-btn">Save</button>
          </div>
        </div>
      </details>
    `;

    body.innerHTML = `
      ${statusBanner}
      ${accountSection}

      <div class="sync-stats-row">
        <div class="sync-stat-box"><strong>${completedCount}</strong><span>Completed Modules</span></div>
        <div class="sync-stat-box"><strong>${audioCount}</strong><span>Audio Positions</span></div>
        <div class="sync-stat-box"><strong>${snap.theme.value === 'light' ? 'Light' : 'Dark'}</strong><span>Saved Theme</span></div>
      </div>

      ${ownerSetupHtml}

      <div class="sync-transfer-row">
        <button type="button" class="walk-secondary-btn" id="sync-export-btn">⬇ Export JSON Backup</button>
        <label class="walk-secondary-btn" style="cursor:pointer;">
          ⬆ Import &amp; Merge JSON
          <input type="file" id="sync-import-input" accept="application/json,.json" hidden>
        </label>
      </div>
    `;

    body.querySelector('#sync-google-btn')?.addEventListener('click', () => signIn({ prompt: 'select_account' }));
    body.querySelector('#sync-reconnect-btn')?.addEventListener('click', () => signIn({ prompt: '' }));
    body.querySelector('#sync-switch-btn')?.addEventListener('click', () => signIn({ prompt: 'select_account' }));
    body.querySelector('#sync-signout-btn')?.addEventListener('click', signOut);
    body.querySelector('#sync-now-btn')?.addEventListener('click', () => syncNow({ reason: 'manual' }));
    body.querySelector('#sync-save-client-btn')?.addEventListener('click', () => {
      const val = body.querySelector('#sync-client-id-input')?.value || '';
      saveCustomClientId(val);
      setUiStatus('idle', val.trim() ? 'Saved OAuth Client ID. Click Continue with Google!' : 'Cleared custom Client ID.');
    });
    body.querySelector('#sync-export-btn')?.addEventListener('click', exportBackupJson);
    body.querySelector('#sync-import-input')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) importBackupFile(file);
    });
  }

  function renderSyncUI() {
    renderNavButton();
    updateProgressSyncSummary();
    renderModalBody(false);
  }

  function init() {
    renderNavButton();
    injectProgressSyncTrigger();
    updateProgressSyncSummary();

    if (isSignedInSession()) {
      syncNow({ reason: 'startup' });
    }

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (isSignedInSession() && Date.now() - lastPullAt > 4000) {
          syncNow({ reason: 'visible' });
        }
      } else if (document.visibilityState === 'hidden' && hasValidToken()) {
        syncNow({ reason: 'hidden', keepalive: true });
      }
    });

    window.addEventListener('focus', () => {
      if (isSignedInSession() && Date.now() - lastPullAt > 6000) {
        syncNow({ reason: 'focus' });
      }
    });

    window.addEventListener('online', () => {
      if (isSignedInSession()) syncNow({ reason: 'online' });
    });

    window.addEventListener('pagehide', () => {
      if (hasValidToken()) syncNow({ reason: 'pagehide', keepalive: true });
    });

    clearInterval(periodicTimer);
    periodicTimer = setInterval(() => {
      if (document.visibilityState === 'visible' && hasValidToken()) {
        syncNow({ reason: 'interval' });
      }
    }, 30000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.HubCloudSync = {
    signIn,
    signOut,
    syncNow,
    openModal: openSyncModal,
    closeModal: closeSyncModal,
    recordProgress,
    recordAudioPosition,
    recordAudioCleared,
    recordTheme,
    recordSpeed,
    recordAutoNext,
    buildLocalSnapshot,
    mergeSnapshots,
    applySnapshotToLocal,
    saveCustomClientId
  };
})();
