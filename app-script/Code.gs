
/**
 * Fleetline · Apps Script backend (v20 — Password Auth + Live PH Holidays + ASEAN NCR)
 */

const CONFIG_SHEET = 'Config';
const VEHICLES_SHEET = 'Vehicles';
const USERS_SHEET = 'Users';
const HISTORY_SHEET = 'History';
const SERVICE_LOG_SHEET = 'ServiceLog';
const AUDIT_LOG_SHEET = 'AuditLog';
const HISTORY_MAX_DAYS = 90;
const NUMERIC_FIELDS = ['odometer', 'threshold', 'actualOdo'];
const PMS_NEAR_DUE_DAYS = 15;
const PMS_NEAR_DUE_KM = 200;

const PRIMARY_ADMIN_EMAIL = 'jguardian@nrdev.ph';
const GOOGLE_OAUTH_CLIENT_ID = '954871908507-5c8bsu3utp8hi3kr15lr8hk9spgdjp3f.apps.googleusercontent.com';
const ALLOWED_ROLES = ['Admin', 'Fleet manager', 'Service coordinator', 'Viewer'];

const VIN_LENGTH = 17;
const PLATE_LENGTH = 6;
const VIN_REGEX = /^[A-Z0-9]{17}$/;
const PLATE_REGEX = /^[A-Z0-9]{6}$/;

const CACHE_MAX_TTL_SECONDS = 6 * 60 * 60;
const SESSION_TTL_SECONDS = Math.min(12 * 60 * 60, CACHE_MAX_TTL_SECONDS);

const PRIMARY_ADMIN_SEED_PROP = 'PRIMARY_ADMIN_SEED_PASSWORD';

function normalizeVin(v) { return String(v == null ? '' : v).trim().toUpperCase(); }
function normalizePlate(v) { return String(v == null ? '' : v).trim().toUpperCase(); }

function validateVin(vin) {
  const v = normalizeVin(vin);
  if (!v) return 'VIN is required.';
  if (v.length !== VIN_LENGTH) return 'VIN must be exactly ' + VIN_LENGTH + ' letters and numbers.';
  if (!VIN_REGEX.test(v)) return 'VIN can only contain letters and numbers.';
  return null;
}

function validatePlate(plate) {
  const p = normalizePlate(plate);
  if (!p) return null;
  if (p.length !== PLATE_LENGTH) return 'Plate must be exactly ' + PLATE_LENGTH + ' letters and numbers.';
  if (!PLATE_REGEX.test(p)) return 'Plate can only contain letters and numbers.';
  return null;
}

/* ============================================================
   PASSWORD HASHING & LOGIN
   ============================================================ */
function hashPassword(pw) {
  const salt = Utilities.getUuid();
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + String(pw), Utilities.Charset.UTF_8);
  const hex = digest.map(function (b) { return ('0' + (b & 0xFF).toString(16)).slice(-2); }).join('');
  return 'sha256$' + salt + '$' + hex;
}

function verifyPassword(pw, stored) {
  if (!stored || String(stored).indexOf('sha256$') !== 0) return false;
  const parts = String(stored).split('$');
  if (parts.length !== 3) return false;
  const salt = parts[1];
  const expectedHex = parts[2];
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + String(pw), Utilities.Charset.UTF_8);
  const computedHex = digest.map(function (b) { return ('0' + (b & 0xFF).toString(16)).slice(-2); }).join('');
  if (computedHex.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < computedHex.length; i++) diff |= computedHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  return diff === 0;
}

function verifyGoogleIdToken(idToken) {
  if (!idToken) return { ok: false, error: 'Missing Google credential.' };
  try {
    const url = 'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(String(idToken));
    const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (response.getResponseCode() !== 200) return { ok: false, error: 'Google sign-in could not be verified. Please try again.' };
    const claims = JSON.parse(response.getContentText() || '{}');
    const issuer = String(claims.iss || '');
    const expiresAt = Number(claims.exp || 0);
    const verified = String(claims.email_verified || '').toLowerCase() === 'true';
    if (claims.aud !== GOOGLE_OAUTH_CLIENT_ID ||
        (issuer !== 'accounts.google.com' && issuer !== 'https://accounts.google.com') ||
        !verified || !claims.email || !claims.sub || expiresAt <= Math.floor(Date.now() / 1000)) {
      return { ok: false, error: 'Google account verification failed. Please sign in again.' };
    }
    return { ok: true, email: String(claims.email).trim().toLowerCase(), name: String(claims.name || ''), picture: String(claims.picture || '') };
  } catch (err) {
    console.error('Google token verification failed: ' + String(err));
    return { ok: false, error: 'Unable to verify your Google account right now.' };
  }
}

function loginWithGoogle(idToken) {
  const verified = verifyGoogleIdToken(idToken);
  if (!verified.ok) return verified;
  ensurePrimaryAdmin();
  const account = readUsersInternal().find(function (u) {
    return String(u.email || '').trim().toLowerCase() === verified.email;
  });
  if (!account) return { ok: false, error: 'This Google account is not approved for Fleet PMS. Contact an administrator.' };

  const sessionToken = createSession(account.email);
  const fallbackName = verified.email.split('@')[0].replace(/[._]/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  logAudit(account.email, 'login', account.email, 'Signed in with Google');
  return {
    ok: true,
    sessionToken: sessionToken,
    user: { email: account.email, name: verified.name || fallbackName, picture: verified.picture || '', role: account.role || 'Viewer', isPrimary: String(account.isPrimary).toUpperCase() === 'TRUE' }
  };
}

function loginUser(email, password) {
  if (!email || !password) return { ok: false, error: 'Missing email or password' };
  const needle = String(email).trim().toLowerCase();

  ensurePrimaryAdmin();
  const account = readUsersInternal().find(function (u) {
    return String(u.email || '').toLowerCase() === needle;
  });

  if (!account) return { ok: false, error: 'No account found for this email.' };
  if (!account.password) {
    return { ok: false, error: 'This account has not been activated yet. Ask an admin to set your password.' };
  }

  let passwordOk = false;
  if (String(account.password).indexOf('sha256$') === 0) {
    passwordOk = verifyPassword(password, account.password);
  } else {
    if (String(account.password) === String(password)) {
      passwordOk = true;
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
      const headers = getUserHeaders();
      const passCol = headers.indexOf('password') + 1;
      const row = findUserRow(account.email);
      if (row > 0 && passCol > 0) sheet.getRange(row, passCol).setValue(hashPassword(password));
    }
  }

  if (!passwordOk) return { ok: false, error: 'Incorrect password.' };

  const sessionToken = createSession(account.email);
  const name = needle.split('@')[0].replace(/[._]/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });

  logAudit(account.email, 'login', account.email, 'Signed in with password');

  return {
    ok: true,
    sessionToken: sessionToken,
    user: { email: account.email, name: name, role: account.role || 'Viewer', isPrimary: String(account.isPrimary).toUpperCase() === 'TRUE' }
  };
}

/* ============================================================
   SESSION TOKENS
   ============================================================ */
function generateSessionToken() {
  return Utilities.getUuid() + '-' + Utilities.getUuid();
}

function createSession(email) {
  const cache = CacheService.getScriptCache();
  const token = generateSessionToken();
  const payload = JSON.stringify({ email: String(email).toLowerCase(), createdAt: Date.now() });
  cache.put('sess_' + token, payload, SESSION_TTL_SECONDS);
  return token;
}

function validateSession(token) {
  if (!token) return null;
  const raw = CacheService.getScriptCache().get('sess_' + token);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    if (!data.email || !isKnownUser(data.email)) {
      destroySession(token);
      return null;
    }
    return data.email;
  } catch (e) {
    return null;
  }
}

function destroySession(token) {
  if (!token) return;
  CacheService.getScriptCache().remove('sess_' + token);
}

/* ============================================================
   PMS STATUS
   ============================================================ */
function isAllComplete(nextMilestone) {
  return String(nextMilestone == null ? '' : nextMilestone).trim().toLowerCase() === 'all complete';
}

function computePmStatus(vehicle) {
  const threshold = Number(vehicle.threshold) || 0;
  const odometer = Number(vehicle.odometer) || 0;
  const nextMilestone = vehicle.nextMilestone;

  if (isAllComplete(nextMilestone) || threshold === 0) return 'Complete';

  const km = threshold - odometer;
  if (km < 0) return 'Overdue';

  let days = null;
  if (vehicle.dueDate) {
    const m = String(vehicle.dueDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) {
      const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      days = Math.round((due - today) / 86400000);
      if (days < 0) return 'Overdue';
    }
  }

  if ((days !== null && days >= 0 && days <= PMS_NEAR_DUE_DAYS) || km <= PMS_NEAR_DUE_KM) {
    return 'Due Soon';
  }
  return 'On Track';
}

function computeServiceBucketForPms(v) {
  const threshold = Number(v.threshold) || 0;
  const odometer = Number(v.odometer) || 0;
  const nextMilestone = v.nextMilestone;
  const fleetStatus = String(v.fleetStatus || '');

  if (fleetStatus === 'Retired') return 'retired';
  if (isAllComplete(nextMilestone) || threshold === 0) return 'complete';

  const km = threshold - odometer;
  if (km < 0) return 'overdue';

  let days = null;
  if (v.dueDate) {
    const m = String(v.dueDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) {
      const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      days = Math.round((due - today) / 86400000);
      if (days < 0) return 'overdue';
    }
  }

  if ((days !== null && days >= 0 && days <= PMS_NEAR_DUE_DAYS) || km <= PMS_NEAR_DUE_KM) {
    return 'due-soon';
  }
  return 'on-track';
}

/* ============================================================
   HEADER CACHE
   ============================================================ */
let _headersCache = null;
function getHeaders() {
  if (_headersCache) return _headersCache;
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const lastCol = sheet.getLastColumn();
  if (lastCol === 0) { _headersCache = []; return []; }
  _headersCache = sheet.getRange(2, 1, 1, lastCol).getValues()[0].map(String);
  return _headersCache;
}

let _userHeadersCache = null;
function getUserHeaders() {
  if (_userHeadersCache) return _userHeadersCache;
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
  if (!sheet) { _userHeadersCache = []; return []; }
  const lastCol = sheet.getLastColumn();
  if (lastCol === 0) { _userHeadersCache = []; return []; }
  _userHeadersCache = sheet.getRange(2, 1, 1, lastCol).getValues()[0].map(String);
  return _userHeadersCache;
}

function requirePmsColumn(headers, where) {
  const idx = headers.indexOf('currentPmsTicket');
  if (idx < 0) throw new Error('currentPmsTicket column missing from Vehicles sheet (called from ' + where + ').');
  return idx;
}

/* ============================================================
   PMS TICKET SYSTEM
   ============================================================ */
function getHighestPmsNumber() {
  let max = 0;
  const check = function (raw) {
    const s = String(raw || '').trim();
    const m = s.match(/^NRD-(\d+)$/);
    if (m) {
      const n = Number(m[1]);
      if (!isNaN(n) && n > max) max = n;
    }
  };

  const vSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  if (vSheet) {
    const vLastRow = vSheet.getLastRow();
    if (vLastRow >= 3) {
      const vHeaders = getHeaders();
      const pmsCol = requirePmsColumn(vHeaders, 'getHighestPmsNumber');
      const values = vSheet.getRange(3, pmsCol + 1, vLastRow - 2, 1).getValues();
      values.forEach(function (r) { check(r[0]); });
    }
  }

  const sSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SERVICE_LOG_SHEET);
  if (sSheet) {
    const sLastRow = sSheet.getLastRow();
    if (sLastRow >= 3) {
      const sHeaders = sSheet.getRange(2, 1, 1, sSheet.getLastColumn()).getValues()[0].map(String);
      const sPmsCol = sHeaders.indexOf('PMS Number');
      if (sPmsCol >= 0) {
        const values = sSheet.getRange(3, sPmsCol + 1, sLastRow - 2, 1).getValues();
        values.forEach(function (r) { check(r[0]); });
      }
    }
  }

  return max;
}

function getNextPms() {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(5000);
  } catch (e) {
    return { ok: false, error: 'Could not acquire lock to generate PMS number.' };
  }
  try {
    const next = getHighestPmsNumber() + 1;
    const pms = 'NRD-' + String(next).padStart(4, '0');
    return { ok: true, nextPms: pms };
  } catch (err) {
    return { ok: false, error: String(err) };
  } finally {
    lock.releaseLock();
  }
}

function assignMissingPmsNumbers() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return 0;

  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
    if (!sheet) return 0;

    const lastRow = sheet.getLastRow();
    if (lastRow < 3) return 0;

    const headers = getHeaders();
    const idCol = headers.indexOf('id');
    const pmsCol = requirePmsColumn(headers, 'assignMissingPmsNumbers');
    const deletedCol = headers.indexOf('deletedAt');
    if (idCol < 0) return 0;

    const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
    const pending = [];

    rows.forEach(function (row, i) {
      const rowIndex = i + 3;
      const deleted = deletedCol >= 0 ? String(row[deletedCol] || '').trim() : '';
      if (deleted) return;

      const obj = {};
      headers.forEach(function (h, j) { obj[h] = row[j]; });

      const bucket = computeServiceBucketForPms(obj);
      if (bucket !== 'due-soon' && bucket !== 'overdue') return;

      const existingPms = String(row[pmsCol] || '').trim();
      if (existingPms) return;

      pending.push(rowIndex);
    });

    if (pending.length === 0) return 0;

    let next = getHighestPmsNumber() + 1;
    const writes = [];
    pending.forEach(function (rowIndex) {
      const pms = 'NRD-' + String(next).padStart(4, '0');
      writes.push({ rowIndex: rowIndex, pms: pms });
      next++;
    });

    writes.forEach(function (w) {
      const cell = sheet.getRange(w.rowIndex, pmsCol + 1);
      cell.setNumberFormat('@');
      cell.setValue(w.pms);
    });

    return writes.length;
  } catch (err) {
    Logger.log('assignMissingPmsNumbers failed: ' + err);
    return 0;
  } finally {
    lock.releaseLock();
  }
}

function clearPmsIfOutOfService(rowIndex, vehicleObj, headers, sheet) {
  const pmsCol = requirePmsColumn(headers, 'clearPmsIfOutOfService');
  const bucket = computeServiceBucketForPms(vehicleObj);
  const inService = (bucket === 'due-soon' || bucket === 'overdue');
  if (inService) return;

  const cell = sheet.getRange(rowIndex, pmsCol + 1);
  cell.setNumberFormat('@');
  cell.clearContent();
}

/* ============================================================
   ROUTES
   ============================================================ */
function getWorkerActor_(payload) {
  try {
    const props = PropertiesService.getScriptProperties();
    const expected = String(props.getProperty("WORKER_SHARED_SECRET") || "");
    const supplied = String(payload && payload.workerKey || "");
    const email = String(payload && payload.actorEmail || "").trim().toLowerCase();
    if (!expected || !supplied || supplied !== expected) return null;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
    return email;
  } catch (err) {
    console.error("Worker authentication check failed: " + String(err));
    return null;
  }
}

function doGet(e) {
  try {
    const params = e.parameter || {};
    const workerActor = getWorkerActor_(params);
    const sessionEmail = workerActor || validateSession(params.sessionToken);
    if (!sessionEmail) {
      return jsonResponse({ ok: false, error: 'Session expired. Please sign in again.', code: 'SESSION_EXPIRED' });
    }

    const action = params.action;

    if (action === 'getNextPms') {
      return jsonResponse(getNextPms());
    }
    if (action === 'holidays') {
      return jsonResponse(getPhilippineHolidays(params.year));
    }

    const adminOnly = { users: 1, auditLog: 1, deletedVehicles: 1 };
    if (adminOnly[action] && !isAdminEmail(sessionEmail)) {
      return jsonResponse({ ok: false, error: 'Admin role required.' });
    }

    if (action === 'vehicles') return jsonResponse({ ok: true, vehicles: readVehicles() });
    if (action === 'users') return jsonResponse({ ok: true, users: readUsers() });
    if (action === 'history') return jsonResponse({ ok: true, history: readHistory() });
    if (action === 'serviceLog') return jsonResponse({ ok: true, entries: readServiceLog() });
    if (action === 'deletedVehicles') return jsonResponse({ ok: true, vehicles: readDeletedVehicles() });
    if (action === 'auditLog') return jsonResponse({ ok: true, entries: readAuditLog(200) });

    if (action === 'partsList') {
      try {
        const ss = SpreadsheetApp.getActiveSpreadsheet();
        const sheet = ss.getSheetByName('PartsList');
        if (!sheet) throw new Error('PartsList sheet not found.');
        const data = sheet.getDataRange().getValues();
        const parts = data.slice(1).map(function (row) {
          return { itemCode: String(row[0]).trim(), description: String(row[1]).trim() };
        }).filter(function (p) { return p.itemCode !== ''; });
        return jsonResponse({ ok: true, parts: parts });
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message });
      }
    }

    return jsonResponse({ ok: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}

function doPost(e) {
  try {
    const body = JSON.parse((e.postData && e.postData.contents) || '{}');

    // One-time account export is available only to the authenticated Cloudflare Worker.
    if (body.action === 'workerExportUsers') {
      const workerActor = getWorkerActor_(body);
      if (workerActor !== PRIMARY_ADMIN_EMAIL) {
        return jsonResponse({ ok: false, error: 'Primary administrator authorization required.' });
      }
      const users = readUsersInternal().map(function (user) {
        const stored = String(user.password || '');
        const passwordHash = !stored ? '' :
          (stored.indexOf('sha256
      return jsonResponse(loginWithGoogle(body.credential));
    }
    if (body.action === 'login') {
      return jsonResponse(loginUser(body.email, body.password));
    }
    if (body.action === 'logout') {
      destroySession(body.sessionToken);
      return jsonResponse({ ok: true });
    }

    const workerActor = getWorkerActor_(body);
    const sessionEmail = workerActor || validateSession(body.sessionToken);
    if (!sessionEmail) {
      return jsonResponse({ ok: false, error: 'Session expired. Please sign in again.', code: 'SESSION_EXPIRED' });
    }
    const actorEmail = sessionEmail;

    // Worker-authenticated reads are forwarded as POST so the shared key stays out of URLs.
    if (workerActor) {
      const readAction = body.action;
      const adminOnly = { users: 1, auditLog: 1, deletedVehicles: 1 };
      if (adminOnly[readAction] && !isAdminEmail(actorEmail)) return jsonResponse({ ok: false, error: 'Admin role required.' });
      if (readAction === 'vehicles') return jsonResponse({ ok: true, vehicles: readVehicles() });
      if (readAction === 'users') return jsonResponse({ ok: true, users: readUsers() });
      if (readAction === 'history') return jsonResponse({ ok: true, history: readHistory() });
      if (readAction === 'serviceLog') return jsonResponse({ ok: true, entries: readServiceLog() });
      if (readAction === 'deletedVehicles') return jsonResponse({ ok: true, vehicles: readDeletedVehicles() });
      if (readAction === 'auditLog') return jsonResponse({ ok: true, entries: readAuditLog(200) });
      if (readAction === 'partsList') {
        const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('PartsList');
        if (!sheet) return jsonResponse({ ok: false, error: 'PartsList sheet not found.' });
        const data = sheet.getDataRange().getValues();
        const parts = data.slice(1).map(function (row) {
          return { itemCode: String(row[0]).trim(), description: String(row[1]).trim() };
        }).filter(function (part) { return part.itemCode !== ''; });
        return jsonResponse({ ok: true, parts: parts });
      }
      if (readAction === 'getNextPms') return jsonResponse(getNextPms());
      if (readAction === 'holidays') return jsonResponse(getPhilippineHolidays(body.year));
    }

    switch (body.action) {
      case 'add':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        if (body.vehicle) body.vehicle._actorEmail = actorEmail;
        return jsonResponse(addVehicle(body.vehicle));

      case 'update':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        if (body.vehicle) body.vehicle._actorEmail = actorEmail;
        return jsonResponse(updateVehicle(body.vehicle));

      case 'delete':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        return jsonResponse(deleteVehicle(body.id, actorEmail));

      case 'restore':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        return jsonResponse(restoreVehicle(body.id, actorEmail));

      case 'addUser':
        if (!isAdminEmail(actorEmail)) return jsonResponse({ ok: false, error: 'Admin role required.' });
        if (body.user) body.user._actorEmail = actorEmail;
        return jsonResponse(addUser(body.user));

      case 'removeUser':
        if (!isAdminEmail(actorEmail)) return jsonResponse({ ok: false, error: 'Admin role required.' });
        return jsonResponse(removeUser(body.email, actorEmail));

      case 'resetPassword':
        if (String(actorEmail).toLowerCase() !== String(body.email || '').trim().toLowerCase() && !isAdminEmail(actorEmail)) {
          return jsonResponse({ ok: false, error: 'Not allowed.' });
        }
        return jsonResponse(resetPassword(body.email, body.password, actorEmail));

      case 'addServiceLog':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        return jsonResponse(handleAddServiceLog(body, actorEmail));

      default:
        return jsonResponse({ ok: false, error: 'Unknown action: ' + body.action });
    }
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}


/* ============================================================
   GITHUB USER REGISTRY
   GitHub stores account metadata only. Password hashes remain in
   the protected Google Sheets Users sheet.
   ============================================================ */
const GITHUB_USERS_PATH = 'data/users.json';

function githubRegistryRequest_(method, payload) {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('GITHUB_TOKEN');
  const owner = props.getProperty('GITHUB_REPO_OWNER');
  const repo = props.getProperty('GITHUB_REPO_NAME');
  if (!token || !owner || !repo) throw new Error('GitHub registry is not configured. Check Script Properties.');

  const url = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' +
    encodeURIComponent(repo) + '/contents/' + GITHUB_USERS_PATH;
  const options = {
    method: method,
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    muteHttpExceptions: true
  };
  if (payload) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(payload);
  }
  const response = UrlFetchApp.fetch(url, options);
  const code = response.getResponseCode();
  const body = response.getContentText() || '{}';
  if (code < 200 || code >= 300) {
    console.error('GitHub registry request failed. HTTP ' + code + '.');
    throw new Error('Could not access the GitHub user registry (HTTP ' + code + ').');
  }
  return JSON.parse(body);
}

function getGitHubUserRegistry_() {
  const file = githubRegistryRequest_('get');
  if (!file.content || !file.sha) throw new Error('GitHub users.json is empty or unavailable.');
  const encoded = String(file.content).replace(/\s/g, '');
  const decoded = Utilities.newBlob(Utilities.base64Decode(encoded)).getDataAsString('UTF-8');
  const parsed = JSON.parse(decoded);
  if (!parsed || !Array.isArray(parsed.users)) throw new Error('GitHub users.json must contain a users array.');
  const users = parsed.users.map(function (u) {
    const email = String(u.email || '').trim().toLowerCase();
    const role = String(u.role || 'Viewer').trim();
    return {
      email: email,
      name: String(u.name || ''),
      role: ALLOWED_ROLES.indexOf(role) !== -1 ? role : 'Viewer',
      active: u.active === true,
      isPrimary: u.isPrimary === true,
      addedAt: String(u.addedAt || u.createdAt || '')
    };
  }).filter(function (u) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u.email); });
  return { users: users, sha: file.sha };
}

function saveGitHubUserRegistry_(users, sha) {
  const props = PropertiesService.getScriptProperties();
  const owner = props.getProperty('GITHUB_REPO_OWNER');
  const repo = props.getProperty('GITHUB_REPO_NAME');
  const token = props.getProperty('GITHUB_TOKEN');
  if (!token || !owner || !repo || !sha) throw new Error('GitHub registry is not configured correctly.');

  const content = JSON.stringify({ users: users }, null, 2) + '\n';
  const encoded = Utilities.base64Encode(Utilities.newBlob(content, 'application/json').getBytes());
  const url = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' +
    encodeURIComponent(repo) + '/contents/' + GITHUB_USERS_PATH;
  const response = UrlFetchApp.fetch(url, {
    method: 'put',
    contentType: 'application/json',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    payload: JSON.stringify({
      message: 'Manage Fleet PMS user access',
      content: encoded,
      sha: sha,
      branch: 'main'
    }),
    muteHttpExceptions: true
  });
  const code = response.getResponseCode();
  if (code < 200 || code >= 300) {
    console.error('GitHub registry update failed. HTTP ' + code + '.');
    throw new Error('Could not save the GitHub user registry (HTTP ' + code + ').');
  }
  return JSON.parse(response.getContentText() || '{}');
}

function getActiveGitHubUser_(email) {
  const needle = String(email || '').trim().toLowerCase();
  const registry = getGitHubUserRegistry_();
  return registry.users.find(function (u) { return u.email === needle && u.active; }) || null;
}


/* ============================================================
   USER HELPERS
   ============================================================ */
function isKnownUser(email) {
  if (!email) return false;
  const needle = String(email).trim().toLowerCase();
  if (needle === PRIMARY_ADMIN_EMAIL) return true;

  const cacheKey = 'known_' + needle;
  const cache = CacheService.getScriptCache();
  const cached = cache.get(cacheKey);
  if (cached !== null) return cached === '1';

  let found = false;
  try {
    const registry = getGitHubUserRegistry_();
    const record = registry.users.find(function (u) { return u.email === needle; });
    // An explicit inactive GitHub record overrides any legacy Sheets entry.
    found = record ? record.active === true : findUserRow(needle) !== -1;
  } catch (err) {
    console.error('GitHub access check failed: ' + String(err));
    // Keep existing approved Sheets users working if GitHub is temporarily unavailable.
    found = findUserRow(needle) !== -1;
  }
  cache.put(cacheKey, found ? '1' : '0', 30);
  return found;
}

function isAdminEmail(email) {
  if (!email) return false;
  const needle = String(email).trim().toLowerCase();
  if (needle === PRIMARY_ADMIN_EMAIL) return true;

  const cacheKey = 'admin_' + needle;
  const cache = CacheService.getScriptCache();
  const cached = cache.get(cacheKey);
  if (cached !== null) return cached === '1';

  let admin = false;
  try {
    const registry = getGitHubUserRegistry_();
    const record = registry.users.find(function (u) { return u.email === needle; });
    if (record) admin = record.active === true && record.role === 'Admin';
    else {
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
      const row = findUserRow(needle);
      if (sheet && row !== -1) {
        const headers = getUserHeaders();
        const roleCol = headers.indexOf('role') + 1;
        admin = roleCol > 0 && String(sheet.getRange(row, roleCol).getValue()).trim() === 'Admin';
      }
    }
  } catch (err) {
    console.error('GitHub role check failed: ' + String(err));
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
    const row = findUserRow(needle);
    if (sheet && row !== -1) {
      const headers = getUserHeaders();
      const roleCol = headers.indexOf('role') + 1;
      admin = roleCol > 0 && String(sheet.getRange(row, roleCol).getValue()).trim() === 'Admin';
    }
  }
  cache.put(cacheKey, admin ? '1' : '0', 30);
  return admin;
}

function invalidateUserCaches(email) {
  try {
    const needle = String(email || '').trim().toLowerCase();
    if (!needle) return;
    const cache = CacheService.getScriptCache();
    cache.remove('known_' + needle);
    cache.remove('admin_' + needle);
  } catch (e) { /* ignore */ }
}

/* ============================================================
   USERS
   ============================================================ */
const USER_SAFE_FIELDS = ['email', 'role', 'isPrimary', 'addedAt'];

function readUsers() {
  return readUsersInternal().map(function (u) {
    return {
      email: u.email,
      role: u.role || 'Viewer',
      isPrimary: u.isPrimary === true || String(u.isPrimary).toUpperCase() === 'TRUE',
      addedAt: u.addedAt || ''
    };
  });
}

function readUsersInternal() {
  ensureUsersSheet();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
  const headers = getUserHeaders();
  const lastRow = sheet.getLastRow();
  const sheetUsers = {};
  if (lastRow >= 3) {
    const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
    rows.forEach(function (row) {
      const email = String(row[headers.indexOf('email')] || '').trim().toLowerCase();
      if (!email) return;
      const obj = {};
      headers.forEach(function (h, i) { obj[h] = String(row[i] == null ? '' : row[i]); });
      sheetUsers[email] = obj;
    });
  }

  // If GitHub is temporarily unavailable, keep existing Sheets-based accounts usable.
  // An empty registry is used only for this read; it does not change GitHub access data.
  let registry;
  try {
    registry = getGitHubUserRegistry_();
  } catch (err) {
    console.error('GitHub user registry unavailable; using legacy Sheets accounts: ' + String(err));
    registry = { users: [], sha: null };
  }
  const registryByEmail = {};
  registry.users.forEach(function (u) { registryByEmail[u.email] = u; });
  const merged = registry.users.filter(function (u) { return u.active; }).map(function (u) {
    const sheetUser = sheetUsers[u.email] || {};
    return {
      email: u.email,
      name: u.name || '',
      password: sheetUser.password || '',
      role: u.role,
      isPrimary: u.isPrimary ? 'TRUE' : 'FALSE',
      addedAt: u.addedAt || sheetUser.addedAt || ''
    };
  });

  // Preserve existing Sheets accounts during the transition without publishing their details.
  Object.keys(sheetUsers).forEach(function (email) {
    if (registryByEmail[email]) return; // An inactive registry entry must remain disabled.
    const legacy = sheetUsers[email];
    merged.push({
      email: email,
      name: '',
      password: legacy.password || '',
      role: legacy.role || 'Viewer',
      isPrimary: String(legacy.isPrimary).toUpperCase() === 'TRUE' ? 'TRUE' : 'FALSE',
      addedAt: legacy.addedAt || ''
    });
  });

  if (!merged.some(function (u) { return u.email === PRIMARY_ADMIN_EMAIL; })) {
    const primary = sheetUsers[PRIMARY_ADMIN_EMAIL] || {};
    merged.unshift({
      email: PRIMARY_ADMIN_EMAIL,
      name: 'Primary Admin',
      password: primary.password || '',
      role: 'Admin',
      isPrimary: 'TRUE',
      addedAt: primary.addedAt || ''
    });
  }
  return merged;
}

function findUserRow(email) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
  if (!sheet) return -1;
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return -1;
  const emails = sheet.getRange(3, 1, lastRow - 2, 1).getValues().map(function (r) { return String(r[0]).trim().toLowerCase(); });
  const idx = emails.indexOf(String(email || '').trim().toLowerCase());
  return idx === -1 ? -1 : idx + 3;
}

function ensureUsersSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(USERS_SHEET);
  if (sheet) return sheet;
  sheet = ss.insertSheet(USERS_SHEET);
  const headers = ['email', 'password', 'role', 'isPrimary', 'addedAt'];
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  sheet.getRange(1, 1, 1, headers.length)
    .setBackground('#0f141e').setFontColor('#ffffff').setFontWeight('bold').setFontSize(10);
  sheet.setColumnWidth(1, 240);
  sheet.setColumnWidth(2, 180);
  sheet.setColumnWidth(3, 160);
  sheet.setColumnWidth(4, 90);
  sheet.setColumnWidth(5, 120);
  sheet.setFrozenRows(1);
  return sheet;
}

function ensurePrimaryAdmin() {
  const sheet = ensureUsersSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const row = findUserRow(PRIMARY_ADMIN_EMAIL);
    if (row !== -1) return;
  }
  const today = new Date();
  const seed = PropertiesService.getScriptProperties().getProperty(PRIMARY_ADMIN_SEED_PROP);
  const passwordCell = seed && String(seed).length >= 6 ? hashPassword(seed) : '';
  sheet.appendRow([
    PRIMARY_ADMIN_EMAIL,
    passwordCell,
    'Admin',
    'TRUE',
    Utilities.formatDate(today, Session.getScriptTimeZone(), 'MMM d, yyyy')
  ]);
  Logger.log('Primary admin created. Password seeded: ' + (passwordCell ? 'yes' : 'no (must be set by admin)'));
}

function addUser(user) {
  if (!user || !user.email) return { ok: false, error: 'Missing user email.' };
  if (!user.password || String(user.password).length < 6) return { ok: false, error: 'Password must be at least 6 characters.' };

  const email = String(user.email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: 'Invalid email address.' };
  const role = user.role || 'Viewer';
  if (ALLOWED_ROLES.indexOf(role) === -1) return { ok: false, error: 'Invalid role: ' + role };
  if (email === PRIMARY_ADMIN_EMAIL) return { ok: false, error: 'The primary admin already exists.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    ensurePrimaryAdmin();
    const registry = getGitHubUserRegistry_();
    if (registry.users.some(function (u) { return u.email === email; }) || findUserRow(email) !== -1) {
      return { ok: false, error: 'This email is already on the access list.' };
    }

    const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'MMM d, yyyy');
    const nextUsers = registry.users.concat([{
      email: email,
      name: String(user.name || ''),
      role: role,
      active: true,
      isPrimary: false,
      addedAt: today,
      updatedAt: new Date().toISOString()
    }]);
    saveGitHubUserRegistry_(nextUsers, registry.sha);

    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
    sheet.appendRow([email, hashPassword(user.password), role, 'FALSE', today]);
    invalidateUserCaches(email);
    logAudit(user._actorEmail || '', 'addUser', email, 'Role: ' + role);
    return { ok: true };
  } catch (err) {
    console.error('addUser failed: ' + String(err));
    return { ok: false, error: String(err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

function removeUser(email, actorEmail) {
  if (!email) return { ok: false, error: 'Missing email' };
  const needle = String(email).trim().toLowerCase();
  if (needle === PRIMARY_ADMIN_EMAIL) return { ok: false, error: 'The primary admin cannot be removed.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const registry = getGitHubUserRegistry_();
    const exists = registry.users.some(function (u) { return u.email === needle; });
    const row = findUserRow(needle);
    if (!exists && row === -1) return { ok: false, error: 'User not found.' };
    if (exists) {
      const nextUsers = registry.users.filter(function (u) { return u.email !== needle; });
      saveGitHubUserRegistry_(nextUsers, registry.sha);
    }

    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
    if (row !== -1) sheet.deleteRow(row);
    invalidateUserCaches(needle);
    logAudit(actorEmail || '', 'removeUser', needle, 'User removed from GitHub access registry');
    return { ok: true };
  } catch (err) {
    console.error('removeUser failed: ' + String(err));
    return { ok: false, error: String(err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

function resetPassword(email, password, actorEmail) {
  if (!email || !password) return { ok: false, error: 'Missing email or password' };
  if (String(password).length < 6) return { ok: false, error: 'Password must be at least 6 characters' };

  const needle = String(email).trim().toLowerCase();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
  const row = findUserRow(needle);
  if (row === -1) return { ok: false, error: 'User not found.' };

  const headers = getUserHeaders();
  const passCol = headers.indexOf('password') + 1;
  if (passCol < 1) return { ok: false, error: 'password column missing' };

  sheet.getRange(row, passCol).setValue(hashPassword(password));

  invalidateUserCaches(needle);
  logAudit(actorEmail || '', 'resetPassword', needle, 'Password changed');
  return { ok: true };
}

/* ============================================================
   VEHICLES
   ============================================================ */
function readVehicles() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = getHeaders();
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  const deletedCol = headers.indexOf('deletedAt');
  return rows.filter(function (row) {
    if (!row[0]) return false;
    if (deletedCol >= 0 && String(row[deletedCol] || '').trim()) return false;
    return true;
  }).map(function (row) {
    const obj = {};
    headers.forEach(function (h, i) { obj[h] = normalizeValue(row[i], h); });
    return obj;
  });
}

function readDeletedVehicles() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = getHeaders();
  const deletedCol = headers.indexOf('deletedAt');
  if (deletedCol < 0) return [];
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  return rows.filter(function (row) {
    return row[0] && String(row[deletedCol] || '').trim();
  }).map(function (row) {
    const obj = {};
    headers.forEach(function (h, i) {
      if (i === deletedCol) obj[h] = String(row[i] || '');
      else obj[h] = normalizeValue(row[i], h);
    });
    return obj;
  });
}

function normalizeValue(v, fieldName) {
  if (v === null || v === undefined) return '';
  if (fieldName === 'currentPmsTicket' || fieldName === 'PMS Number') {
    if (v instanceof Date) return '';
    return String(v).trim();
  }
  if (fieldName && NUMERIC_FIELDS.indexOf(fieldName) !== -1) {
    if (typeof v === 'number') return isNaN(v) ? '' : v;
    const str = String(v).trim();
    if (str === '') return '';
    const cleaned = str.replace(/[^\d.-]/g, '');
    if (cleaned === '' || cleaned === '-' || cleaned === '.' || cleaned === '-.') return '';
    if ((cleaned.match(/\./g) || []).length > 1) return '';
    if ((cleaned.match(/-/g) || []).length > 1) return '';
    if (cleaned.indexOf('-') > 0) return '';
    const num = Number(cleaned);
    if (isNaN(num)) return '';
    return num;
  }
  if (v === '') return '';
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const str = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  if (/[-/]/.test(str)) {
    const parsed = new Date(str);
    if (!isNaN(parsed.getTime())) return Utilities.formatDate(parsed, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return str;
}

function findVehicleRow(id) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return -1;
  const ids = sheet.getRange(3, 1, lastRow - 2, 1).getValues().map(function (r) { return String(r[0]).trim(); });
  const idx = ids.indexOf(String(id).trim());
  return idx === -1 ? -1 : idx + 3;
}

function vehicleToRow(vehicle, headers) {
  vehicle.pmStatus = computePmStatus(vehicle);
  return headers.map(function (h) {
    const v = vehicle[h];
    if (h === 'deletedAt') return v || '';
    if (h === 'currentPmsTicket') return String(v || '').trim();
    if (v === undefined || v === null) return '';
    if (NUMERIC_FIELDS.indexOf(h) !== -1) {
      if (v === '') return '';
      const num = Number(String(v).replace(/[^\d.-]/g, ''));
      return isNaN(num) ? '' : num;
    }
    if (h === 'vin') return normalizeVin(v);
    if (h === 'plate') return normalizePlate(v);
    return v;
  });
}

function findConflict(vehicle, excludeRowIndex) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return null;
  const headers = getHeaders();
  const vinCol = headers.indexOf('vin') + 1;
  const plateCol = headers.indexOf('plate') + 1;
  const idCol = headers.indexOf('id') + 1;
  if (vinCol < 1) return null;

  const numRows = lastRow - 2;
  const vinValues = vinCol > 0 ? sheet.getRange(3, vinCol, numRows, 1).getValues() : [];
  const plateValues = plateCol > 0 ? sheet.getRange(3, plateCol, numRows, 1).getValues() : [];
  const idValues = idCol > 0 ? sheet.getRange(3, idCol, numRows, 1).getValues() : [];

  const targetVin = normalizeVin(vehicle.vin);
  const targetPlate = normalizePlate(vehicle.plate);

  for (let i = 0; i < numRows; i++) {
    const rowIndex = i + 3;
    if (excludeRowIndex && rowIndex === excludeRowIndex) continue;

    const rowVin = normalizeVin(vinValues[i] ? vinValues[i][0] : '');
    const rowPlate = normalizePlate(plateValues[i] ? plateValues[i][0] : '');
    const rowId = String(idValues[i] ? idValues[i][0] : '').trim();

    if (targetVin && rowVin && rowVin === targetVin) {
      return { field: 'vin', conflictId: rowId, conflictPlate: rowPlate };
    }
    if (targetPlate && rowPlate && rowPlate === targetPlate) {
      return { field: 'plate', conflictId: rowId, conflictPlate: rowPlate };
    }
  }
  return null;
}

function addVehicle(vehicle) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!vehicle) return { ok: false, error: 'Missing vehicle' };

    const vinErr = validateVin(vehicle.vin);
    if (vinErr) return { ok: false, error: vinErr, field: 'vin' };
    const plateErr = validatePlate(vehicle.plate);
    if (plateErr) return { ok: false, error: plateErr, field: 'plate' };

    vehicle.vin = normalizeVin(vehicle.vin);
    vehicle.plate = normalizePlate(vehicle.plate);

    if (!vehicle.id) {
      vehicle.id = vehicle.plate ? vehicle.plate : ('veh-' + Utilities.getUuid());
    }

    const conflict = findConflict(vehicle, null);
    if (conflict) {
      const label = conflict.conflictPlate ? ' (' + conflict.conflictPlate + ')' : '';
      if (conflict.field === 'vin') {
        return { ok: false, error: 'This VIN is already used by another vehicle' + label + '.', field: 'vin' };
      }
      return { ok: false, error: 'This plate is already used by another vehicle' + label + '.', field: 'plate' };
    }

    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
    const headers = getHeaders();

    if (findVehicleRow(vehicle.id) !== -1) return updateVehicle(vehicle);

    vehicle.currentPmsTicket = '';
    const newRow = sheet.getLastRow() + 1;
    sheet.appendRow(vehicleToRow(vehicle, headers));

    const pmsIdx = requirePmsColumn(headers, 'addVehicle');
    sheet.getRange(newRow, pmsIdx + 1).setNumberFormat('@');

    logAudit(
      vehicle._actorEmail || '',
      'add',
      (vehicle.model || '') + (vehicle.plate ? ' · ' + vehicle.plate : ''),
      'VIN ' + (vehicle.vin || '')
    );
    return { ok: true, mode: 'added', id: vehicle.id };
  } finally {
    lock.releaseLock();
  }
}

function updateVehicle(vehicle) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!vehicle) return { ok: false, error: 'Missing vehicle' };
    if (!vehicle.id) return { ok: false, error: 'Missing vehicle.id' };

    const vinErr = validateVin(vehicle.vin);
    if (vinErr) return { ok: false, error: vinErr, field: 'vin' };
    const plateErr = validatePlate(vehicle.plate);
    if (plateErr) return { ok: false, error: plateErr, field: 'plate' };

    vehicle.vin = normalizeVin(vehicle.vin);
    vehicle.plate = normalizePlate(vehicle.plate);

    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
    const headers = getHeaders();
    const row = findVehicleRow(vehicle.id);
    if (row === -1) return { ok: false, error: 'Vehicle not found: ' + vehicle.id };

    const conflict = findConflict(vehicle, row);
    if (conflict) {
      const label = conflict.conflictPlate ? ' (' + conflict.conflictPlate + ')' : '';
      if (conflict.field === 'vin') {
        return { ok: false, error: 'This VIN is already used by another vehicle' + label + '.', field: 'vin' };
      }
      return { ok: false, error: 'This plate is already used by another vehicle' + label + '.', field: 'plate' };
    }

    const pmsIdx = requirePmsColumn(headers, 'updateVehicle');
    sheet.getRange(row, pmsIdx + 1).setNumberFormat('@');

    const oldRow = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
    const before = {};
    headers.forEach(function (h, i) { before[h] = oldRow[i]; });

    if (!vehicle.currentPmsTicket && before.currentPmsTicket) {
      vehicle.currentPmsTicket = String(before.currentPmsTicket).trim();
    }

    sheet.getRange(row, 1, 1, headers.length).setValues([vehicleToRow(vehicle, headers)]);
    clearPmsIfOutOfService(row, vehicle, headers, sheet);

    logAudit(
      vehicle._actorEmail || '',
      'update',
      (vehicle.model || '') + (vehicle.plate ? ' · ' + vehicle.plate : ''),
      diffVehicles(before, vehicle)
    );
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function deleteVehicle(id, actorEmail) {
  if (!id) return { ok: false, error: 'Missing id' };
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const headers = getHeaders();
  const deletedCol = headers.indexOf('deletedAt');
  if (deletedCol < 0) return { ok: false, error: 'deletedAt column missing from Vehicles sheet.' };
  const row = findVehicleRow(id);
  if (row === -1) return { ok: false, error: 'Vehicle not found: ' + id };

  const rowData = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  const vObj = {};
  headers.forEach(function (h, i) { vObj[h] = rowData[i]; });

  const cell = sheet.getRange(row, deletedCol + 1);
  cell.setNumberFormat('@');
  cell.setValue(formatFriendlyDateTime(new Date()));

  logAudit(
    actorEmail || '',
    'delete',
    (vObj.model || '') + (vObj.plate ? ' · ' + vObj.plate : ''),
    'Moved to Trash · VIN ' + (vObj.vin || '')
  );
  return { ok: true };
}

function restoreVehicle(id, actorEmail) {
  if (!id) return { ok: false, error: 'Missing id' };
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const headers = getHeaders();
  const deletedCol = headers.indexOf('deletedAt');
  if (deletedCol < 0) return { ok: false, error: 'deletedAt column missing.' };
  const row = findVehicleRow(id);
  if (row === -1) return { ok: false, error: 'Vehicle not found: ' + id };

  const rowData = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  const vObj = {};
  headers.forEach(function (h, i) { vObj[h] = rowData[i]; });

  const cell = sheet.getRange(row, deletedCol + 1);
  cell.setNumberFormat('@');
  cell.clearContent();

  logAudit(
    actorEmail || '',
    'restore',
    (vObj.model || '') + (vObj.plate ? ' · ' + vObj.plate : ''),
    'Restored from Trash'
  );
  return { ok: true };
}

/* ============================================================
   SERVICE LOG
   ============================================================ */
const SERVICE_LOG_HEADERS = [
  'Date', 'PMS Number', 'Vehicle ID', 'VIN', 'Plate', 'Model', 'Customer',
  'Milestone', 'Odometer', 'Completed By','Mechanic','Notes',
  'Front & Rear Brakes', 'Tire Pressure', 'Tire wear & tear', 'All lights',
  'Control Cables', 'Front & Rear Wheel bearing', 'Battery', 'Front Fork Play',
  'Nuts & bolts', 'Battery charger', 'Battery swapping', 'Front & Rear Suspension',
  'Check for cut & burning wire harness', 'Change oil of side motor',
  'Check movements of Throttle', 'Check all electrical switches',
  'Check speedometer function'
];
const SERVICE_LOG_TASK_ORDER = SERVICE_LOG_HEADERS.slice(11);

function actionCodeToLabel(code) {
  return {
    'I': 'Inspect', 'C': 'Clean', 'R': 'Replace', 'A': 'Adjust',
    'L': 'Lubricate', 'T': 'Tighten', 'CC': 'Check Charge & Connections',
    'I/R': 'Inspect & Replace if Needed'
  }[code] || code;
}

function ensureServiceLogSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SERVICE_LOG_SHEET);
  if (!sheet) sheet = ss.insertSheet(SERVICE_LOG_SHEET);

  const lastCol = sheet.getLastColumn();
  const firstRow = lastCol > 0 ? sheet.getRange(1, 1, 1, lastCol).getValues()[0] : [];
  const hasHeaders = firstRow.some(function (cell) { return String(cell).trim() !== ''; });

  if (!hasHeaders) {
    sheet.getRange(1, 1, 1, SERVICE_LOG_HEADERS.length).setValues([SERVICE_LOG_HEADERS]);
    sheet.getRange(1, 1, 1, SERVICE_LOG_HEADERS.length)
      .setBackground('#0f141e').setFontColor('#ffffff')
      .setFontWeight('bold').setFontSize(10)
      .setHorizontalAlignment('center');
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(1, 160);
    sheet.setColumnWidth(2, 110);
    sheet.setColumnWidth(3, 140);
    sheet.setColumnWidth(4, 180);
    sheet.setColumnWidth(5, 90);
    sheet.setColumnWidth(6, 100);
    sheet.setColumnWidth(7, 180);
    sheet.setColumnWidth(8, 130);
    sheet.setColumnWidth(9, 100);
    sheet.setColumnWidth(10, 200);
    sheet.setColumnWidth(11, 260);
    for (let c = 12; c <= SERVICE_LOG_HEADERS.length; c++) sheet.setColumnWidth(c, 160);
    sheet.getRange(3, 2, sheet.getMaxRows() - 2, 1).setNumberFormat('@');
  }
  return sheet;
}

function buildTaskCellValues(tasksCompleted, taskNotes, checklistActionMap) {
  const taskSet = new Set(Array.isArray(tasksCompleted) ? tasksCompleted : []);
  const notes = (taskNotes && typeof taskNotes === 'object') ? taskNotes : {};
  const actions = (checklistActionMap && typeof checklistActionMap === 'object') ? checklistActionMap : {};

  return SERVICE_LOG_TASK_ORDER.map(function (taskName) {
    const actionCode = actions[taskName] || null;
    const isDone = taskSet.has(taskName);
    const hasAction = !!actionCode;
    const note = notes[taskName];
    if (!hasAction && !isDone && !note) return '';

    const label = actionCode ? actionCodeToLabel(actionCode) : '';
    const mark = isDone ? '✓' : (hasAction ? '✗' : '');
    let cell = [mark, label].filter(Boolean).join(' ').trim();
    if (note) cell = cell ? cell + ' — ' + note : note;
    return cell;
  });
}

function validateMilestoneForVehicle(vehicleId, milestone) {
  if (!vehicleId || !milestone) return 'Missing vehicleId or milestone.';
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  if (!sheet) return 'Vehicles sheet not found.';
  const headers = getHeaders();
  const idCol = headers.indexOf('id');
  const nextCol = headers.indexOf('nextMilestone');
  const lastCol = headers.indexOf('lastService');
  if (idCol < 0 || nextCol < 0) return 'Required columns missing.';
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return 'Vehicle not found.';
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  const needle = String(vehicleId).trim();
  const norm = s => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][idCol] || '').trim() === needle) {
      const currentNext = String(rows[i][nextCol] || '').trim();
      const currentLast = lastCol >= 0 ? String(rows[i][lastCol] || '').trim() : '';
      if (norm(currentNext) && norm(currentNext) !== norm(milestone) && norm(currentLast) !== norm(milestone)) {
        return 'Milestone "' + milestone + '" does not match the vehicle\'s current next milestone ("' + currentNext + '").';
      }
      return null;
    }
  }
  return 'Vehicle not found: ' + vehicleId;
}

function handleAddServiceLog(body, actorEmail) {
  const entry = body.entry || {};
  if (!entry.vehicleId) return { ok: false, error: 'Missing entry.vehicleId' };
  if (!entry.milestone) return { ok: false, error: 'Missing entry.milestone' };

  const validationErr = validateMilestoneForVehicle(entry.vehicleId, entry.milestone);
  if (validationErr) {
    Logger.log('addServiceLog rejected: ' + validationErr);
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = ensureServiceLogSheet();
    const checklistActionMap = entry.checklistActions || {};
    const taskCells = buildTaskCellValues(entry.tasksCompleted, entry.taskNotes, checklistActionMap);

    let pmsNumber = String(entry.pmsNumber || '').trim();
    if (!pmsNumber) pmsNumber = lookupPmsNumberForVehicle(entry.vehicleId) || '';

    const row = [
      entry.completedAt ? new Date(entry.completedAt) : new Date(),
      pmsNumber,
      entry.vehicleId || '',
      normalizeVin(entry.vin),
      normalizePlate(entry.plate),
      entry.model || '',
      entry.customer || '',
      entry.milestone || '',
      (function () { const n = Number(entry.odometer); return isNaN(n) ? '' : n; })(),
      entry.completedBy || '',
      entry.mechanic || '',
      entry.notes || ''
    ].concat(taskCells);

    sheet.appendRow(row);

    const vSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
    const vHeaders = getHeaders();
    const vRow = findVehicleRow(entry.vehicleId);
    if (vRow !== -1) {
      const dateCol = vHeaders.indexOf('lastServiceDate') + 1;
      if (dateCol > 0) {
        const cell = vSheet.getRange(vRow, dateCol);
        cell.setNumberFormat('@');
        cell.setValue(formatFriendlyDateTime(entry.completedAt || new Date()));
      }
    }

    const lastRow = sheet.getLastRow();
    sheet.getRange(lastRow, 1).setNumberFormat('yyyy-mm-dd hh:mm');
    sheet.getRange(lastRow, 2).setNumberFormat('@');
    sheet.getRange(lastRow, 9).setNumberFormat('#,##0');

    logAudit(
      actorEmail || '',
      'complete',
      (pmsNumber || entry.vehicleId || '') + ' · ' + (entry.model || ''),
      (entry.milestone || '') + ' completed at ' + (Number(entry.odometer) || 0) + ' km'
    );

    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function lookupPmsNumberForVehicle(vehicleId) {
  if (!vehicleId) return '';
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  if (!sheet) return '';
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return '';
  const headers = getHeaders();
  const idCol = headers.indexOf('id');
  const pmsCol = requirePmsColumn(headers, 'lookupPmsNumberForVehicle');
  if (idCol < 0) return '';

  const data = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  const needle = String(vehicleId).trim();
  for (let i = 0; i < data.length; i++) {
    const rowId = String(data[i][idCol] || '').trim();
    if (rowId === needle) return String(data[i][pmsCol] || '').trim();
  }
  return '';
}

function readServiceLog() {
  const sheet = ensureServiceLogSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = sheet.getRange(2, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();

  const dateIdx = headers.indexOf('Date');
  const odometerIdx = headers.indexOf('Odometer');
  const pmsIdx = headers.indexOf('PMS Number');

  return rows.filter(function (r) { return r[0]; }).map(function (r) {
    const entry = {
      pmsNumber: pmsIdx >= 0 ? String(r[pmsIdx] == null ? '' : r[pmsIdx]).trim() : '',
      vehicleId: String(r[headers.indexOf('Vehicle ID')] == null ? '' : r[headers.indexOf('Vehicle ID')]),
      vin: String(r[headers.indexOf('VIN')] == null ? '' : r[headers.indexOf('VIN')]),
      plate: String(r[headers.indexOf('Plate')] == null ? '' : r[headers.indexOf('Plate')]),
      model: String(r[headers.indexOf('Model')] == null ? '' : r[headers.indexOf('Model')]),
      customer: String(r[headers.indexOf('Customer')] == null ? '' : r[headers.indexOf('Customer')]),
      milestone: String(r[headers.indexOf('Milestone')] == null ? '' : r[headers.indexOf('Milestone')]),
      completedBy: String(r[headers.indexOf('Completed By')] == null ? '' : r[headers.indexOf('Completed By')]),
      mechanic: String(r[headers.indexOf('Mechanic')] == null ? '' : r[headers.indexOf('Mechanic')]),
      notes: String(r[headers.indexOf('Notes')] == null ? '' : r[headers.indexOf('Notes')]),
      tasksCompleted: [],
      taskNotes: {}
    };
    const rawDate = dateIdx >= 0 ? r[dateIdx] : '';
    entry.completedAt = rawDate instanceof Date ? rawDate.toISOString() : String(rawDate);
    const rawOdo = odometerIdx >= 0 ? r[odometerIdx] : '';
    entry.odometer = rawOdo === '' || rawOdo === null || rawOdo === undefined ? '' : (Number(rawOdo) || 0);

    SERVICE_LOG_TASK_ORDER.forEach(function (taskName) {
      const colIdx = headers.indexOf(taskName);
      if (colIdx < 0) return;
      const cell = String(r[colIdx] == null ? '' : r[colIdx]).trim();
      if (!cell) return;
      const isChecked = cell.indexOf('✓') === 0;
      const isCrossed = cell.indexOf('✗') === 0;
      if (isChecked) entry.tasksCompleted.push(taskName);
      const dashIdx = cell.indexOf(' — ');
      if (dashIdx >= 0) {
        const note = cell.slice(dashIdx + 3).trim();
        if (note) entry.taskNotes[taskName] = note;
      } else if (!isChecked && !isCrossed && !cell.match(/^(Inspect|Clean|Replace|Adjust|Lubricate|Tighten|Check Charge)/)) {
        entry.taskNotes[taskName] = cell;
      }
    });

    return entry;
  });
}

/* ============================================================
   HISTORY
   ============================================================ */
function ensureHistorySheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(HISTORY_SHEET);
  if (sheet) return sheet;
  sheet = ss.insertSheet(HISTORY_SHEET);
  const headers = ['date', 'total', 'overdue', 'dueSoon', 'complete'];
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  sheet.getRange(1, 1, 1, headers.length)
    .setBackground('#0f141e').setFontColor('#ffffff').setFontWeight('bold').setFontSize(10);
  sheet.setColumnWidth(1, 110);
  sheet.setColumnWidth(2, 80);
  sheet.setColumnWidth(3, 80);
  sheet.setColumnWidth(4, 80);
  sheet.setColumnWidth(5, 80);
  sheet.setFrozenRows(1);
  return sheet;
}

function todayKey() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function formatFriendlyDateTime(d) {
  const date = d instanceof Date ? d : new Date(d);
  if (isNaN(date.getTime())) return '';
  const tz = Session.getScriptTimeZone();
  const datePart = Utilities.formatDate(date, tz, 'MMM d, yyyy');
  const timePart = Utilities.formatDate(date, tz, 'h:mm a');
  return datePart + ' · ' + timePart;
}

function readHistory() {
  const sheet = ensureHistorySheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = sheet.getRange(2, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  return rows.filter(function (r) { return r[0]; }).map(function (r) {
    const obj = {};
    headers.forEach(function (h, i) {
      if (h === 'date') {
        const v = r[i];
        obj[h] = v instanceof Date
          ? Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd')
          : String(v).slice(0, 10);
      } else {
        obj[h] = Number(r[i]) || 0;
      }
    });
    return obj;
  });
}

function snapshotTodayIfNeeded() {
  const sheet = ensureHistorySheet();
  const today = todayKey();
  const lastRow = sheet.getLastRow();

  if (lastRow >= 3) {
    const dates = sheet.getRange(3, 1, lastRow - 2, 1).getValues();
    const hasToday = dates.some(function (r) {
      const v = r[0];
      const key = v instanceof Date
        ? Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd')
        : String(v).slice(0, 10);
      return key === today;
    });
    if (hasToday) return;
  }

  const vehicles = readVehicles();
  let total = 0, overdue = 0, dueSoon = 0, complete = 0;

  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (v.fleetStatus === 'Retired') continue;
    total++;

    const threshold = Number(v.threshold) || 0;
    const odometer = Number(v.odometer) || 0;
    const km = threshold - odometer;
    const completeFlag = isAllComplete(v.nextMilestone) || threshold === 0;

    if (completeFlag) { complete++; continue; }

    let days = null;
    if (v.dueDate) {
      const m = String(v.dueDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) {
        const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        const todayDate = new Date();
        todayDate.setHours(0, 0, 0, 0);
        days = Math.round((due - todayDate) / 86400000);
      }
    }

    const overdueFlag = (km < 0) || (days !== null && days < 0);
    if (overdueFlag) { overdue++; continue; }

    const dueSoonFlag = (days !== null && days >= 0 && days <= PMS_NEAR_DUE_DAYS) || km <= PMS_NEAR_DUE_KM;
    if (dueSoonFlag) dueSoon++;
  }

  sheet.appendRow([today, total, overdue, dueSoon, complete]);
  pruneHistory(sheet);
}

function pruneHistory(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return;
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - HISTORY_MAX_DAYS);
  cutoff.setHours(0, 0, 0, 0);

  const dates = sheet.getRange(3, 1, lastRow - 2, 1).getValues();
  const rowsToDelete = [];
  for (let i = 0; i < dates.length; i++) {
    const v = dates[i][0];
    const d = v instanceof Date ? v : new Date(String(v).slice(0, 10));
    if (!isNaN(d.getTime()) && d < cutoff) rowsToDelete.push(i + 2);
  }
  for (let i = rowsToDelete.length - 1; i >= 0; i--) {
    sheet.deleteRow(rowsToDelete[i]);
  }
}

/* ============================================================
   MAINTENANCE TRIGGER
   ============================================================ */
function runDailyMaintenance() {
  try { snapshotTodayIfNeeded(); } catch (e) { Logger.log('snapshot failed: ' + e); }
  try { assignMissingPmsNumbers(); } catch (e) { Logger.log('pms assignment failed: ' + e); }
}

function installMaintenanceTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runDailyMaintenance') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runDailyMaintenance').timeBased().everyHours(1).create();
  try { SpreadsheetApp.getUi().alert('Maintenance trigger installed (hourly).'); } catch (_) {
    Logger.log('Maintenance trigger installed.');
  }
}

/* ============================================================
   AUDIT LOG
   ============================================================ */
const AUDIT_LOG_HEADERS = ['Timestamp', 'Actor', 'Action', 'Target', 'Details'];

function ensureAuditLogSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(AUDIT_LOG_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(AUDIT_LOG_SHEET);

    sheet.getRange(1, 1, 1, AUDIT_LOG_HEADERS.length).merge().setValue('System Audit')
      .setBackground('#181a20').setFontColor('#ffffff').setFontWeight('bold').setHorizontalAlignment('center');

    sheet.getRange(2, 1, 1, AUDIT_LOG_HEADERS.length).setValues([AUDIT_LOG_HEADERS]);
    sheet.getRange(2, 1, 1, AUDIT_LOG_HEADERS.length)
      .setBackground('#0f141e').setFontColor('#ffffff')
      .setFontWeight('bold').setFontSize(10);

    sheet.setFrozenRows(2);
    sheet.setColumnWidth(1, 200);
    sheet.setColumnWidth(2, 220);
    sheet.setColumnWidth(3, 140);
    sheet.setColumnWidth(4, 260);
    sheet.setColumnWidth(5, 480);
  }
  return sheet;
}

function logAudit(actorEmail, action, target, details) {
  try {
    const sheet = ensureAuditLogSheet();
    const cell = sheet.getRange(sheet.getLastRow() + 1, 1, 1, 5);
    cell.setNumberFormat('@');
    cell.setValues([[
      formatFriendlyDateTime(new Date()),
      String(actorEmail || 'system@fleetline'),
      String(action || ''),
      String(target || ''),
      String(details || '')
    ]]);
    sheet.getRange(sheet.getLastRow(), 1).setNumberFormat('@');
  } catch (err) {
    Logger.log('Audit log failed: ' + err);
  }
}

function normalizeForDiff(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return '';
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + d;
  }
  const s = String(v).trim();
  if (s === '');

  const looksLikeDate =
    /^[A-Za-z]{3,}\s+\d{1,2},?\s+\d{4}/.test(s) ||
    /^[A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{4}/.test(s) ||
    /^\d{4}-\d{2}-\d{2}/.test(s) ||
    /^\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}/.test(s);
  if (looksLikeDate) {
    const parsed = new Date(s);
    if (!isNaN(parsed.getTime())) {
      const y = parsed.getFullYear();
      const m = String(parsed.getMonth() + 1).padStart(2, '0');
      const d = String(parsed.getDate()).padStart(2, '0');
      return y + '-' + m + '-' + d;
    }
  }
  if (/^\d+\.0+$/.test(s)) return s.replace(/\.0+$/, '');
  return s;
}

function diffVehicles(before, after) {
  if (!before) return 'new vehicle';
  const labelMap = {
    model: 'Model', color: 'Color', vin: 'VIN', plate: 'Plate', customer: 'Customer',
    rider: 'Rider', depot: 'Depot', saleDate: 'Sale date', odometer: 'Odometer',
    fleetStatus: 'Fleet status', lastService: 'Last service', nextMilestone: 'Next milestone',
    threshold: 'Threshold', dueDate: 'Due date', workStatus: 'Work status',
    scheduledDate: 'Scheduled date', actualOdo: 'Actual odo', notes: 'Notes'
  };
  const fields = ['model', 'color', 'vin', 'plate', 'customer', 'rider', 'depot',
    'saleDate', 'odometer', 'fleetStatus', 'lastService', 'nextMilestone', 'threshold',
    'dueDate', 'workStatus', 'scheduledDate', 'actualOdo', 'notes'];
  const parts = [];
  fields.forEach(function (f) {
    const a = normalizeForDiff(before[f]);
    const b = normalizeForDiff(after[f]);
    if (a !== b) {
      const shortA = a.length > 40 ? a.slice(0, 37) + '…' : a;
      const shortB = b.length > 40 ? b.slice(0, 37) + '…' : b;
      parts.push((labelMap[f] || f) + ': "' + (shortA || '—') + '" → "' + (shortB || '—') + '"');
    }
  });
  return parts.length === 0 ? 'no field changes' : parts.join('; ');
}

function readAuditLog(limit) {
  const sheet = ensureAuditLogSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = sheet.getRange(2, 1, 1, AUDIT_LOG_HEADERS.length).getValues()[0].map(String);
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  const list = rows.filter(function (r) { return r[0]; }).map(function (r) {
    const obj = {};
    headers.forEach(function (h, i) { obj[h] = String(r[i] == null ? '' : r[i]); });
    return obj;
  });
  list.reverse();
  return list.slice(0, Number(limit) || 200);
}

/* ============================================================
   DAILY DUE-VEHICLE EMAIL
   ============================================================ */
function getFleetAlertRecipient() {
  const fromProp = PropertiesService.getScriptProperties().getProperty('FLEET_ALERT_RECIPIENT');
  return fromProp || PRIMARY_ADMIN_EMAIL;
}

function sendDailyDueEmail() {
  const vehicles = readVehicles();
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const overdue = [];
  const dueSoon = [];

  vehicles.forEach(function (v) {
    if (v.fleetStatus === 'Retired') return;
    const threshold = Number(v.threshold) || 0;
    const odometer = Number(v.odometer) || 0;
    const km = threshold - odometer;
    const completeFlag = isAllComplete(v.nextMilestone) || threshold === 0;
    if (completeFlag) return;

    let days = null;
    if (v.dueDate) {
      const m = String(v.dueDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) {
        const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        days = Math.round((due - today) / 86400000);
      }
    }
    const overdueFlag = (km < 0) || (days !== null && days < 0);
    const dueSoonFlag = !overdueFlag && ((days !== null && days >= 0 && days <= PMS_NEAR_DUE_DAYS) || km <= PMS_NEAR_DUE_KM);

    const row = {
      model: v.model,
      plate: v.plate || '—',
      vin: v.vin,
      customer: v.customer,
      milestone: v.nextMilestone,
      odometer: odometer,
      threshold: threshold,
      kmRemaining: km,
      daysRemaining: days,
      dueDate: v.dueDate,
      pmsNumber: v.currentPmsTicket || ''
    };
    if (overdueFlag) overdue.push(row);
    else if (dueSoonFlag) dueSoon.push(row);
  });

  if (overdue.length === 0 && dueSoon.length === 0) {
    Logger.log('No due or overdue vehicles — no email sent.');
    return;
  }

  const recipient = getFleetAlertRecipient();
  const subject = 'Fleetline · ' + overdue.length + ' overdue · ' + dueSoon.length + ' due soon';

  const renderTable = function (rows) {
    if (rows.length === 0) return '<p style="color:#777;font-style:italic;">None</p>';
    const headerRow = '<tr style="background:#f3f3f3;font-weight:bold;">' +
      '<th style="padding:6px 8px;text-align:left;">PMS</th>' +
      '<th style="padding:6px 8px;text-align:left;">Vehicle</th>' +
      '<th style="padding:6px 8px;text-align:left;">Plate</th>' +
      '<th style="padding:6px 8px;text-align:left;">Customer</th>' +
      '<th style="padding:6px 8px;text-align:left;">Milestone</th>' +
      '<th style="padding:6px 8px;text-align:right;">Odo</th>' +
      '<th style="padding:6px 8px;text-align:right;">Km left</th>' +
      '<th style="padding:6px 8px;text-align:right;">Days</th>' +
      '</tr>';
    const bodyRows = rows.map(function (r) {
      return '<tr>' +
        '<td style="padding:6px 8px;font-weight:bold;color:#f36b24;">' + (r.pmsNumber || '—') + '</td>' +
        '<td style="padding:6px 8px;">' + r.model + '</td>' +
        '<td style="padding:6px 8px;">' + r.plate + '</td>' +
        '<td style="padding:6px 8px;">' + r.customer + '</td>' +
        '<td style="padding:6px 8px;">' + r.milestone + '</td>' +
        '<td style="padding:6px 8px;text-align:right;">' + r.odometer.toLocaleString() + '</td>' +
        '<td style="padding:6px 8px;text-align:right;">' + r.kmRemaining.toLocaleString() + '</td>' +
        '<td style="padding:6px 8px;text-align:right;">' + (r.daysRemaining === null ? '—' : r.daysRemaining) + '</td>' +
        '</tr>';
    }).join('');
    return '<table style="border-collapse:collapse;width:100%;font-family:sans-serif;font-size:13px;border:1px solid #ddd;">' +
      headerRow + bodyRows + '</table>';
  };

  const html = '<div style="font-family:sans-serif;max-width:720px;">' +
    '<h2 style="color:#222326;margin-bottom:4px;">Fleetline · Daily Service Summary</h2>' +
    '<p style="color:#777;margin-top:0;font-size:13px;">' + new Date().toLocaleString('en-US') + '</p>' +
    '<h3 style="color:#ef4545;margin-bottom:6px;">Overdue (' + overdue.length + ')</h3>' + renderTable(overdue) +
    '<h3 style="color:#f36b24;margin-top:24px;margin-bottom:6px;">Due soon (' + dueSoon.length + ')</h3>' + renderTable(dueSoon) +
    '<p style="color:#999;font-size:11px;margin-top:32px;border-top:1px solid #eee;padding-top:12px;">' +
    'Fleetline · E88 Ventures, Inc. × NRD</p></div>';

  MailApp.sendEmail({ to: recipient, subject: subject, htmlBody: html });
  Logger.log('Sent summary to ' + recipient + ': ' + overdue.length + ' overdue, ' + dueSoon.length + ' due soon.');
}

function installDailyDueEmailTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sendDailyDueEmail') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('sendDailyDueEmail').timeBased().everyDays(1).atHour(7).create();
  try {
    SpreadsheetApp.getUi().alert('Daily due-vehicle email installed.\n\nIt will send at 7 AM in the script timezone.');
  } catch (_) {
    Logger.log('Daily due-vehicle email trigger installed.');
  }
}

/* ============================================================
   PHILIPPINE HOLIDAYS · LIVE FETCH + CACHE + FALLBACK + ASEAN NCR
   ============================================================ */
function getPhilippineHolidays(yearParam) {
  const year = Number(yearParam) || new Date().getFullYear();
  const cacheKey = 'ph_holidays_v2_' + year;
  const cache = CacheService.getScriptCache();

  // 1. Cache hit (defensive)
  let cached = null;
  try { cached = cache.get(cacheKey); } catch (e) { /* ignore */ }
  if (cached) {
    try { return { ok: true, source: 'cache', year: year, holidays: JSON.parse(cached) }; }
    catch (e) { /* fall through */ }
  }

  // 2. Live fetch
  let normalized = null;
  try {
    const url = 'https://philippineholidayapi.onrender.com/holiday/' + year;
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() === 200) {
      const raw = JSON.parse(res.getContentText());
      normalized = normalizeHolidayApiResponse(raw, year);
    } else {
      Logger.log('Holiday API returned ' + res.getResponseCode());
    }
  } catch (err) {
    Logger.log('Holiday API fetch failed: ' + err);
  }

  // 3. Fallback if live fetch failed
  if (!normalized) {
    normalized = buildFallbackHolidays(year);
  }

  // 4. Merge in known local proclamations that public APIs miss.
  //    The Manila ASEAN Summit (Nov 16–18, 2026) is NCR-only, so it is
  //    tagged with a region. The frontend can filter by depot/customer.
  mergeLocalProclamations(normalized, year);

  try { cache.put(cacheKey, JSON.stringify(normalized), 21600); } catch (e) { /* ignore */ }
  return { ok: true, source: 'live', year: year, holidays: normalized };
}

/**
 * Merge hand-maintained local proclamations that the community API does not
 * reliably include. Currently:
 *   - 49th ASEAN Summit, Metro Manila, Nov 16–18 2026 (Proclamation 1447)
 * Add more entries here as new proclamations are issued.
 */
function mergeLocalProclamations(out, year) {
  if (year === 2026) {
    const aseanNCR = [
      '2026-11-16',
      '2026-11-17',
      '2026-11-18'
    ];
    aseanNCR.forEach(function (dateStr) {
      const existing = out[dateStr];
      // Don't overwrite a more important nationwide holiday if one coincides.
      if (existing && existing.type === 'regular') return;
      out[dateStr] = {
        name: 'ASEAN Summit (NCR)',
        type: 'special-local',
        region: 'NCR',
        source: 'Proclamation No. 1447'
      };
    });
  }
}

function normalizeHolidayApiResponse(raw, year) {
  const out = {};
  const list = Array.isArray(raw) ? raw
    : (Array.isArray(raw.data) ? raw.data : (Array.isArray(raw.holidays) ? raw.holidays : []));

  const rank = { 'regular': 3, 'special-working': 2, 'special': 1, 'special-local': 0 };

  list.forEach(function (item) {
    const dateStr = String(item.date || item.Date || item.holiday_date || '').slice(0, 10);
    const name = String(
      item.name || item.Name || item.holiday_name ||
      item.holiday || item.Holiday || item.description || ''
    ).trim();
    const typeRaw = String(
      item.type || item.Type || item.holiday_type || item.HolidayType || 'special'
    ).toLowerCase();
    if (!dateStr || !name) return;

    let type = 'special';
    if (typeRaw.indexOf('regular') !== -1 && typeRaw.indexOf('special') === -1) type = 'regular';
    else if (typeRaw.indexOf('working') !== -1) type = 'special-working';
    else if (typeRaw.indexOf('non') !== -1 || typeRaw.indexOf('special') !== -1) type = 'special';

    if (out[dateStr]) {
      const prev = out[dateStr];
      const merged = [prev.name, name].filter(function (v, i, a) { return v && a.indexOf(v) === i; }).join(' / ');
      const bestType = (rank[type] || 0) > (rank[prev.type] || 0) ? type : prev.type;
      out[dateStr] = { name: merged, type: bestType };
    } else {
      out[dateStr] = { name: name, type: type };
    }
  });
  return out;
}

function buildFallbackHolidays(year) {
  const out = {};
  const fixed = {
    '01-01': { name: "New Year's Day", type: 'regular' },
    '02-25': { name: 'EDSA People Power Revolution Anniversary', type: 'special-working' },
    '04-09': { name: 'Araw ng Kagitingan', type: 'regular' },
    '05-01': { name: 'Labor Day', type: 'regular' },
    '06-12': { name: 'Independence Day', type: 'regular' },
    '08-21': { name: 'Ninoy Aquino Day', type: 'special' },
    '11-01': { name: "All Saints' Day", type: 'special' },
    '11-02': { name: "All Souls' Day", type: 'special' },
    '11-30': { name: 'Bonifacio Day', type: 'regular' },
    '12-08': { name: 'Feast of the Immaculate Conception', type: 'special' },
    '12-24': { name: 'Christmas Eve', type: 'special' },
    '12-25': { name: 'Christmas Day', type: 'regular' },
    '12-30': { name: 'Rizal Day', type: 'regular' },
    '12-31': { name: 'Last Day of the Year', type: 'special' }
  };
  Object.keys(fixed).forEach(function (k) {
    const parts = k.split('-');
    const m = Number(parts[0]);
    const d = Number(parts[1]);
    out[year + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0')] = fixed[k];
  });

  // Easter-based (Meeus algorithm)
  const easter = (function (y) {
    const a = y % 19, b = Math.floor(y / 100), c = y % 100;
    const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4), k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const mo = Math.floor((h + l - 7 * m + 114) / 31);
    const da = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(y, mo - 1, da);
  })(year);

  const iso = function (dt) {
    return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
  };

  const maundy = new Date(easter); maundy.setDate(easter.getDate() - 3);
  const goodFri = new Date(easter); goodFri.setDate(easter.getDate() - 2);
  const blackSat = new Date(easter); blackSat.setDate(easter.getDate() - 1);
  out[iso(maundy)] = { name: 'Maundy Thursday', type: 'regular' };
  out[iso(goodFri)] = { name: 'Good Friday', type: 'regular' };
  out[iso(blackSat)] = { name: 'Black Saturday', type: 'special' };

  const lastMon = new Date(year, 7, 31);
  while (lastMon.getDay() !== 1) lastMon.setDate(lastMon.getDate() - 1);
  out[iso(lastMon)] = { name: 'National Heroes Day', type: 'regular' };

  const CNY = {
    2025: '2025-01-29',
    2026: '2026-02-17',
    2027: '2027-02-06',
    2028: '2028-01-26',
    2029: '2029-02-13',
    2030: '2030-02-03'
  };
  if (CNY[year]) out[CNY[year]] = { name: 'Chinese New Year', type: 'special' };

  return out;
}

/* ============================================================
   RESPONSE
   ============================================================ */
function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
) === 0 || stored.indexOf('pbkdf2_sha256
      return jsonResponse(loginWithGoogle(body.credential));
    }
    if (body.action === 'login') {
      return jsonResponse(loginUser(body.email, body.password));
    }
    if (body.action === 'logout') {
      destroySession(body.sessionToken);
      return jsonResponse({ ok: true });
    }

    const workerActor = getWorkerActor_(body);
    const sessionEmail = workerActor || validateSession(body.sessionToken);
    if (!sessionEmail) {
      return jsonResponse({ ok: false, error: 'Session expired. Please sign in again.', code: 'SESSION_EXPIRED' });
    }
    const actorEmail = sessionEmail;

    // Worker-authenticated reads are forwarded as POST so the shared key stays out of URLs.
    if (workerActor) {
      const readAction = body.action;
      const adminOnly = { users: 1, auditLog: 1, deletedVehicles: 1 };
      if (adminOnly[readAction] && !isAdminEmail(actorEmail)) return jsonResponse({ ok: false, error: 'Admin role required.' });
      if (readAction === 'vehicles') return jsonResponse({ ok: true, vehicles: readVehicles() });
      if (readAction === 'users') return jsonResponse({ ok: true, users: readUsers() });
      if (readAction === 'history') return jsonResponse({ ok: true, history: readHistory() });
      if (readAction === 'serviceLog') return jsonResponse({ ok: true, entries: readServiceLog() });
      if (readAction === 'deletedVehicles') return jsonResponse({ ok: true, vehicles: readDeletedVehicles() });
      if (readAction === 'auditLog') return jsonResponse({ ok: true, entries: readAuditLog(200) });
      if (readAction === 'partsList') {
        const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('PartsList');
        if (!sheet) return jsonResponse({ ok: false, error: 'PartsList sheet not found.' });
        const data = sheet.getDataRange().getValues();
        const parts = data.slice(1).map(function (row) {
          return { itemCode: String(row[0]).trim(), description: String(row[1]).trim() };
        }).filter(function (part) { return part.itemCode !== ''; });
        return jsonResponse({ ok: true, parts: parts });
      }
      if (readAction === 'getNextPms') return jsonResponse(getNextPms());
      if (readAction === 'holidays') return jsonResponse(getPhilippineHolidays(body.year));
    }

    switch (body.action) {
      case 'add':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        if (body.vehicle) body.vehicle._actorEmail = actorEmail;
        return jsonResponse(addVehicle(body.vehicle));

      case 'update':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        if (body.vehicle) body.vehicle._actorEmail = actorEmail;
        return jsonResponse(updateVehicle(body.vehicle));

      case 'delete':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        return jsonResponse(deleteVehicle(body.id, actorEmail));

      case 'restore':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        return jsonResponse(restoreVehicle(body.id, actorEmail));

      case 'addUser':
        if (!isAdminEmail(actorEmail)) return jsonResponse({ ok: false, error: 'Admin role required.' });
        if (body.user) body.user._actorEmail = actorEmail;
        return jsonResponse(addUser(body.user));

      case 'removeUser':
        if (!isAdminEmail(actorEmail)) return jsonResponse({ ok: false, error: 'Admin role required.' });
        return jsonResponse(removeUser(body.email, actorEmail));

      case 'resetPassword':
        if (String(actorEmail).toLowerCase() !== String(body.email || '').trim().toLowerCase() && !isAdminEmail(actorEmail)) {
          return jsonResponse({ ok: false, error: 'Not allowed.' });
        }
        return jsonResponse(resetPassword(body.email, body.password, actorEmail));

      case 'addServiceLog':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        return jsonResponse(handleAddServiceLog(body, actorEmail));

      default:
        return jsonResponse({ ok: false, error: 'Unknown action: ' + body.action });
    }
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}


/* ============================================================
   GITHUB USER REGISTRY
   GitHub stores account metadata only. Password hashes remain in
   the protected Google Sheets Users sheet.
   ============================================================ */
const GITHUB_USERS_PATH = 'data/users.json';

function githubRegistryRequest_(method, payload) {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('GITHUB_TOKEN');
  const owner = props.getProperty('GITHUB_REPO_OWNER');
  const repo = props.getProperty('GITHUB_REPO_NAME');
  if (!token || !owner || !repo) throw new Error('GitHub registry is not configured. Check Script Properties.');

  const url = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' +
    encodeURIComponent(repo) + '/contents/' + GITHUB_USERS_PATH;
  const options = {
    method: method,
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    muteHttpExceptions: true
  };
  if (payload) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(payload);
  }
  const response = UrlFetchApp.fetch(url, options);
  const code = response.getResponseCode();
  const body = response.getContentText() || '{}';
  if (code < 200 || code >= 300) {
    console.error('GitHub registry request failed. HTTP ' + code + '.');
    throw new Error('Could not access the GitHub user registry (HTTP ' + code + ').');
  }
  return JSON.parse(body);
}

function getGitHubUserRegistry_() {
  const file = githubRegistryRequest_('get');
  if (!file.content || !file.sha) throw new Error('GitHub users.json is empty or unavailable.');
  const encoded = String(file.content).replace(/\s/g, '');
  const decoded = Utilities.newBlob(Utilities.base64Decode(encoded)).getDataAsString('UTF-8');
  const parsed = JSON.parse(decoded);
  if (!parsed || !Array.isArray(parsed.users)) throw new Error('GitHub users.json must contain a users array.');
  const users = parsed.users.map(function (u) {
    const email = String(u.email || '').trim().toLowerCase();
    const role = String(u.role || 'Viewer').trim();
    return {
      email: email,
      name: String(u.name || ''),
      role: ALLOWED_ROLES.indexOf(role) !== -1 ? role : 'Viewer',
      active: u.active === true,
      isPrimary: u.isPrimary === true,
      addedAt: String(u.addedAt || u.createdAt || '')
    };
  }).filter(function (u) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u.email); });
  return { users: users, sha: file.sha };
}

function saveGitHubUserRegistry_(users, sha) {
  const props = PropertiesService.getScriptProperties();
  const owner = props.getProperty('GITHUB_REPO_OWNER');
  const repo = props.getProperty('GITHUB_REPO_NAME');
  const token = props.getProperty('GITHUB_TOKEN');
  if (!token || !owner || !repo || !sha) throw new Error('GitHub registry is not configured correctly.');

  const content = JSON.stringify({ users: users }, null, 2) + '\n';
  const encoded = Utilities.base64Encode(Utilities.newBlob(content, 'application/json').getBytes());
  const url = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' +
    encodeURIComponent(repo) + '/contents/' + GITHUB_USERS_PATH;
  const response = UrlFetchApp.fetch(url, {
    method: 'put',
    contentType: 'application/json',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    payload: JSON.stringify({
      message: 'Manage Fleet PMS user access',
      content: encoded,
      sha: sha,
      branch: 'main'
    }),
    muteHttpExceptions: true
  });
  const code = response.getResponseCode();
  if (code < 200 || code >= 300) {
    console.error('GitHub registry update failed. HTTP ' + code + '.');
    throw new Error('Could not save the GitHub user registry (HTTP ' + code + ').');
  }
  return JSON.parse(response.getContentText() || '{}');
}

function getActiveGitHubUser_(email) {
  const needle = String(email || '').trim().toLowerCase();
  const registry = getGitHubUserRegistry_();
  return registry.users.find(function (u) { return u.email === needle && u.active; }) || null;
}


/* ============================================================
   USER HELPERS
   ============================================================ */
function isKnownUser(email) {
  if (!email) return false;
  const needle = String(email).trim().toLowerCase();
  if (needle === PRIMARY_ADMIN_EMAIL) return true;

  const cacheKey = 'known_' + needle;
  const cache = CacheService.getScriptCache();
  const cached = cache.get(cacheKey);
  if (cached !== null) return cached === '1';

  let found = false;
  try {
    const registry = getGitHubUserRegistry_();
    const record = registry.users.find(function (u) { return u.email === needle; });
    // An explicit inactive GitHub record overrides any legacy Sheets entry.
    found = record ? record.active === true : findUserRow(needle) !== -1;
  } catch (err) {
    console.error('GitHub access check failed: ' + String(err));
    // Keep existing approved Sheets users working if GitHub is temporarily unavailable.
    found = findUserRow(needle) !== -1;
  }
  cache.put(cacheKey, found ? '1' : '0', 30);
  return found;
}

function isAdminEmail(email) {
  if (!email) return false;
  const needle = String(email).trim().toLowerCase();
  if (needle === PRIMARY_ADMIN_EMAIL) return true;

  const cacheKey = 'admin_' + needle;
  const cache = CacheService.getScriptCache();
  const cached = cache.get(cacheKey);
  if (cached !== null) return cached === '1';

  let admin = false;
  try {
    const registry = getGitHubUserRegistry_();
    const record = registry.users.find(function (u) { return u.email === needle; });
    if (record) admin = record.active === true && record.role === 'Admin';
    else {
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
      const row = findUserRow(needle);
      if (sheet && row !== -1) {
        const headers = getUserHeaders();
        const roleCol = headers.indexOf('role') + 1;
        admin = roleCol > 0 && String(sheet.getRange(row, roleCol).getValue()).trim() === 'Admin';
      }
    }
  } catch (err) {
    console.error('GitHub role check failed: ' + String(err));
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
    const row = findUserRow(needle);
    if (sheet && row !== -1) {
      const headers = getUserHeaders();
      const roleCol = headers.indexOf('role') + 1;
      admin = roleCol > 0 && String(sheet.getRange(row, roleCol).getValue()).trim() === 'Admin';
    }
  }
  cache.put(cacheKey, admin ? '1' : '0', 30);
  return admin;
}

function invalidateUserCaches(email) {
  try {
    const needle = String(email || '').trim().toLowerCase();
    if (!needle) return;
    const cache = CacheService.getScriptCache();
    cache.remove('known_' + needle);
    cache.remove('admin_' + needle);
  } catch (e) { /* ignore */ }
}

/* ============================================================
   USERS
   ============================================================ */
const USER_SAFE_FIELDS = ['email', 'role', 'isPrimary', 'addedAt'];

function readUsers() {
  return readUsersInternal().map(function (u) {
    return {
      email: u.email,
      role: u.role || 'Viewer',
      isPrimary: u.isPrimary === true || String(u.isPrimary).toUpperCase() === 'TRUE',
      addedAt: u.addedAt || ''
    };
  });
}

function readUsersInternal() {
  ensureUsersSheet();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
  const headers = getUserHeaders();
  const lastRow = sheet.getLastRow();
  const sheetUsers = {};
  if (lastRow >= 3) {
    const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
    rows.forEach(function (row) {
      const email = String(row[headers.indexOf('email')] || '').trim().toLowerCase();
      if (!email) return;
      const obj = {};
      headers.forEach(function (h, i) { obj[h] = String(row[i] == null ? '' : row[i]); });
      sheetUsers[email] = obj;
    });
  }

  // If GitHub is temporarily unavailable, keep existing Sheets-based accounts usable.
  // An empty registry is used only for this read; it does not change GitHub access data.
  let registry;
  try {
    registry = getGitHubUserRegistry_();
  } catch (err) {
    console.error('GitHub user registry unavailable; using legacy Sheets accounts: ' + String(err));
    registry = { users: [], sha: null };
  }
  const registryByEmail = {};
  registry.users.forEach(function (u) { registryByEmail[u.email] = u; });
  const merged = registry.users.filter(function (u) { return u.active; }).map(function (u) {
    const sheetUser = sheetUsers[u.email] || {};
    return {
      email: u.email,
      name: u.name || '',
      password: sheetUser.password || '',
      role: u.role,
      isPrimary: u.isPrimary ? 'TRUE' : 'FALSE',
      addedAt: u.addedAt || sheetUser.addedAt || ''
    };
  });

  // Preserve existing Sheets accounts during the transition without publishing their details.
  Object.keys(sheetUsers).forEach(function (email) {
    if (registryByEmail[email]) return; // An inactive registry entry must remain disabled.
    const legacy = sheetUsers[email];
    merged.push({
      email: email,
      name: '',
      password: legacy.password || '',
      role: legacy.role || 'Viewer',
      isPrimary: String(legacy.isPrimary).toUpperCase() === 'TRUE' ? 'TRUE' : 'FALSE',
      addedAt: legacy.addedAt || ''
    });
  });

  if (!merged.some(function (u) { return u.email === PRIMARY_ADMIN_EMAIL; })) {
    const primary = sheetUsers[PRIMARY_ADMIN_EMAIL] || {};
    merged.unshift({
      email: PRIMARY_ADMIN_EMAIL,
      name: 'Primary Admin',
      password: primary.password || '',
      role: 'Admin',
      isPrimary: 'TRUE',
      addedAt: primary.addedAt || ''
    });
  }
  return merged;
}

function findUserRow(email) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
  if (!sheet) return -1;
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return -1;
  const emails = sheet.getRange(3, 1, lastRow - 2, 1).getValues().map(function (r) { return String(r[0]).trim().toLowerCase(); });
  const idx = emails.indexOf(String(email || '').trim().toLowerCase());
  return idx === -1 ? -1 : idx + 3;
}

function ensureUsersSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(USERS_SHEET);
  if (sheet) return sheet;
  sheet = ss.insertSheet(USERS_SHEET);
  const headers = ['email', 'password', 'role', 'isPrimary', 'addedAt'];
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  sheet.getRange(1, 1, 1, headers.length)
    .setBackground('#0f141e').setFontColor('#ffffff').setFontWeight('bold').setFontSize(10);
  sheet.setColumnWidth(1, 240);
  sheet.setColumnWidth(2, 180);
  sheet.setColumnWidth(3, 160);
  sheet.setColumnWidth(4, 90);
  sheet.setColumnWidth(5, 120);
  sheet.setFrozenRows(1);
  return sheet;
}

function ensurePrimaryAdmin() {
  const sheet = ensureUsersSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const row = findUserRow(PRIMARY_ADMIN_EMAIL);
    if (row !== -1) return;
  }
  const today = new Date();
  const seed = PropertiesService.getScriptProperties().getProperty(PRIMARY_ADMIN_SEED_PROP);
  const passwordCell = seed && String(seed).length >= 6 ? hashPassword(seed) : '';
  sheet.appendRow([
    PRIMARY_ADMIN_EMAIL,
    passwordCell,
    'Admin',
    'TRUE',
    Utilities.formatDate(today, Session.getScriptTimeZone(), 'MMM d, yyyy')
  ]);
  Logger.log('Primary admin created. Password seeded: ' + (passwordCell ? 'yes' : 'no (must be set by admin)'));
}

function addUser(user) {
  if (!user || !user.email) return { ok: false, error: 'Missing user email.' };
  if (!user.password || String(user.password).length < 6) return { ok: false, error: 'Password must be at least 6 characters.' };

  const email = String(user.email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: 'Invalid email address.' };
  const role = user.role || 'Viewer';
  if (ALLOWED_ROLES.indexOf(role) === -1) return { ok: false, error: 'Invalid role: ' + role };
  if (email === PRIMARY_ADMIN_EMAIL) return { ok: false, error: 'The primary admin already exists.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    ensurePrimaryAdmin();
    const registry = getGitHubUserRegistry_();
    if (registry.users.some(function (u) { return u.email === email; }) || findUserRow(email) !== -1) {
      return { ok: false, error: 'This email is already on the access list.' };
    }

    const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'MMM d, yyyy');
    const nextUsers = registry.users.concat([{
      email: email,
      name: String(user.name || ''),
      role: role,
      active: true,
      isPrimary: false,
      addedAt: today,
      updatedAt: new Date().toISOString()
    }]);
    saveGitHubUserRegistry_(nextUsers, registry.sha);

    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
    sheet.appendRow([email, hashPassword(user.password), role, 'FALSE', today]);
    invalidateUserCaches(email);
    logAudit(user._actorEmail || '', 'addUser', email, 'Role: ' + role);
    return { ok: true };
  } catch (err) {
    console.error('addUser failed: ' + String(err));
    return { ok: false, error: String(err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

function removeUser(email, actorEmail) {
  if (!email) return { ok: false, error: 'Missing email' };
  const needle = String(email).trim().toLowerCase();
  if (needle === PRIMARY_ADMIN_EMAIL) return { ok: false, error: 'The primary admin cannot be removed.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const registry = getGitHubUserRegistry_();
    const exists = registry.users.some(function (u) { return u.email === needle; });
    const row = findUserRow(needle);
    if (!exists && row === -1) return { ok: false, error: 'User not found.' };
    if (exists) {
      const nextUsers = registry.users.filter(function (u) { return u.email !== needle; });
      saveGitHubUserRegistry_(nextUsers, registry.sha);
    }

    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
    if (row !== -1) sheet.deleteRow(row);
    invalidateUserCaches(needle);
    logAudit(actorEmail || '', 'removeUser', needle, 'User removed from GitHub access registry');
    return { ok: true };
  } catch (err) {
    console.error('removeUser failed: ' + String(err));
    return { ok: false, error: String(err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

function resetPassword(email, password, actorEmail) {
  if (!email || !password) return { ok: false, error: 'Missing email or password' };
  if (String(password).length < 6) return { ok: false, error: 'Password must be at least 6 characters' };

  const needle = String(email).trim().toLowerCase();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
  const row = findUserRow(needle);
  if (row === -1) return { ok: false, error: 'User not found.' };

  const headers = getUserHeaders();
  const passCol = headers.indexOf('password') + 1;
  if (passCol < 1) return { ok: false, error: 'password column missing' };

  sheet.getRange(row, passCol).setValue(hashPassword(password));

  invalidateUserCaches(needle);
  logAudit(actorEmail || '', 'resetPassword', needle, 'Password changed');
  return { ok: true };
}

/* ============================================================
   VEHICLES
   ============================================================ */
function readVehicles() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = getHeaders();
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  const deletedCol = headers.indexOf('deletedAt');
  return rows.filter(function (row) {
    if (!row[0]) return false;
    if (deletedCol >= 0 && String(row[deletedCol] || '').trim()) return false;
    return true;
  }).map(function (row) {
    const obj = {};
    headers.forEach(function (h, i) { obj[h] = normalizeValue(row[i], h); });
    return obj;
  });
}

function readDeletedVehicles() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = getHeaders();
  const deletedCol = headers.indexOf('deletedAt');
  if (deletedCol < 0) return [];
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  return rows.filter(function (row) {
    return row[0] && String(row[deletedCol] || '').trim();
  }).map(function (row) {
    const obj = {};
    headers.forEach(function (h, i) {
      if (i === deletedCol) obj[h] = String(row[i] || '');
      else obj[h] = normalizeValue(row[i], h);
    });
    return obj;
  });
}

function normalizeValue(v, fieldName) {
  if (v === null || v === undefined) return '';
  if (fieldName === 'currentPmsTicket' || fieldName === 'PMS Number') {
    if (v instanceof Date) return '';
    return String(v).trim();
  }
  if (fieldName && NUMERIC_FIELDS.indexOf(fieldName) !== -1) {
    if (typeof v === 'number') return isNaN(v) ? '' : v;
    const str = String(v).trim();
    if (str === '') return '';
    const cleaned = str.replace(/[^\d.-]/g, '');
    if (cleaned === '' || cleaned === '-' || cleaned === '.' || cleaned === '-.') return '';
    if ((cleaned.match(/\./g) || []).length > 1) return '';
    if ((cleaned.match(/-/g) || []).length > 1) return '';
    if (cleaned.indexOf('-') > 0) return '';
    const num = Number(cleaned);
    if (isNaN(num)) return '';
    return num;
  }
  if (v === '') return '';
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const str = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  if (/[-/]/.test(str)) {
    const parsed = new Date(str);
    if (!isNaN(parsed.getTime())) return Utilities.formatDate(parsed, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return str;
}

function findVehicleRow(id) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return -1;
  const ids = sheet.getRange(3, 1, lastRow - 2, 1).getValues().map(function (r) { return String(r[0]).trim(); });
  const idx = ids.indexOf(String(id).trim());
  return idx === -1 ? -1 : idx + 3;
}

function vehicleToRow(vehicle, headers) {
  vehicle.pmStatus = computePmStatus(vehicle);
  return headers.map(function (h) {
    const v = vehicle[h];
    if (h === 'deletedAt') return v || '';
    if (h === 'currentPmsTicket') return String(v || '').trim();
    if (v === undefined || v === null) return '';
    if (NUMERIC_FIELDS.indexOf(h) !== -1) {
      if (v === '') return '';
      const num = Number(String(v).replace(/[^\d.-]/g, ''));
      return isNaN(num) ? '' : num;
    }
    if (h === 'vin') return normalizeVin(v);
    if (h === 'plate') return normalizePlate(v);
    return v;
  });
}

function findConflict(vehicle, excludeRowIndex) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return null;
  const headers = getHeaders();
  const vinCol = headers.indexOf('vin') + 1;
  const plateCol = headers.indexOf('plate') + 1;
  const idCol = headers.indexOf('id') + 1;
  if (vinCol < 1) return null;

  const numRows = lastRow - 2;
  const vinValues = vinCol > 0 ? sheet.getRange(3, vinCol, numRows, 1).getValues() : [];
  const plateValues = plateCol > 0 ? sheet.getRange(3, plateCol, numRows, 1).getValues() : [];
  const idValues = idCol > 0 ? sheet.getRange(3, idCol, numRows, 1).getValues() : [];

  const targetVin = normalizeVin(vehicle.vin);
  const targetPlate = normalizePlate(vehicle.plate);

  for (let i = 0; i < numRows; i++) {
    const rowIndex = i + 3;
    if (excludeRowIndex && rowIndex === excludeRowIndex) continue;

    const rowVin = normalizeVin(vinValues[i] ? vinValues[i][0] : '');
    const rowPlate = normalizePlate(plateValues[i] ? plateValues[i][0] : '');
    const rowId = String(idValues[i] ? idValues[i][0] : '').trim();

    if (targetVin && rowVin && rowVin === targetVin) {
      return { field: 'vin', conflictId: rowId, conflictPlate: rowPlate };
    }
    if (targetPlate && rowPlate && rowPlate === targetPlate) {
      return { field: 'plate', conflictId: rowId, conflictPlate: rowPlate };
    }
  }
  return null;
}

function addVehicle(vehicle) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!vehicle) return { ok: false, error: 'Missing vehicle' };

    const vinErr = validateVin(vehicle.vin);
    if (vinErr) return { ok: false, error: vinErr, field: 'vin' };
    const plateErr = validatePlate(vehicle.plate);
    if (plateErr) return { ok: false, error: plateErr, field: 'plate' };

    vehicle.vin = normalizeVin(vehicle.vin);
    vehicle.plate = normalizePlate(vehicle.plate);

    if (!vehicle.id) {
      vehicle.id = vehicle.plate ? vehicle.plate : ('veh-' + Utilities.getUuid());
    }

    const conflict = findConflict(vehicle, null);
    if (conflict) {
      const label = conflict.conflictPlate ? ' (' + conflict.conflictPlate + ')' : '';
      if (conflict.field === 'vin') {
        return { ok: false, error: 'This VIN is already used by another vehicle' + label + '.', field: 'vin' };
      }
      return { ok: false, error: 'This plate is already used by another vehicle' + label + '.', field: 'plate' };
    }

    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
    const headers = getHeaders();

    if (findVehicleRow(vehicle.id) !== -1) return updateVehicle(vehicle);

    vehicle.currentPmsTicket = '';
    const newRow = sheet.getLastRow() + 1;
    sheet.appendRow(vehicleToRow(vehicle, headers));

    const pmsIdx = requirePmsColumn(headers, 'addVehicle');
    sheet.getRange(newRow, pmsIdx + 1).setNumberFormat('@');

    logAudit(
      vehicle._actorEmail || '',
      'add',
      (vehicle.model || '') + (vehicle.plate ? ' · ' + vehicle.plate : ''),
      'VIN ' + (vehicle.vin || '')
    );
    return { ok: true, mode: 'added', id: vehicle.id };
  } finally {
    lock.releaseLock();
  }
}

function updateVehicle(vehicle) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!vehicle) return { ok: false, error: 'Missing vehicle' };
    if (!vehicle.id) return { ok: false, error: 'Missing vehicle.id' };

    const vinErr = validateVin(vehicle.vin);
    if (vinErr) return { ok: false, error: vinErr, field: 'vin' };
    const plateErr = validatePlate(vehicle.plate);
    if (plateErr) return { ok: false, error: plateErr, field: 'plate' };

    vehicle.vin = normalizeVin(vehicle.vin);
    vehicle.plate = normalizePlate(vehicle.plate);

    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
    const headers = getHeaders();
    const row = findVehicleRow(vehicle.id);
    if (row === -1) return { ok: false, error: 'Vehicle not found: ' + vehicle.id };

    const conflict = findConflict(vehicle, row);
    if (conflict) {
      const label = conflict.conflictPlate ? ' (' + conflict.conflictPlate + ')' : '';
      if (conflict.field === 'vin') {
        return { ok: false, error: 'This VIN is already used by another vehicle' + label + '.', field: 'vin' };
      }
      return { ok: false, error: 'This plate is already used by another vehicle' + label + '.', field: 'plate' };
    }

    const pmsIdx = requirePmsColumn(headers, 'updateVehicle');
    sheet.getRange(row, pmsIdx + 1).setNumberFormat('@');

    const oldRow = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
    const before = {};
    headers.forEach(function (h, i) { before[h] = oldRow[i]; });

    if (!vehicle.currentPmsTicket && before.currentPmsTicket) {
      vehicle.currentPmsTicket = String(before.currentPmsTicket).trim();
    }

    sheet.getRange(row, 1, 1, headers.length).setValues([vehicleToRow(vehicle, headers)]);
    clearPmsIfOutOfService(row, vehicle, headers, sheet);

    logAudit(
      vehicle._actorEmail || '',
      'update',
      (vehicle.model || '') + (vehicle.plate ? ' · ' + vehicle.plate : ''),
      diffVehicles(before, vehicle)
    );
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function deleteVehicle(id, actorEmail) {
  if (!id) return { ok: false, error: 'Missing id' };
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const headers = getHeaders();
  const deletedCol = headers.indexOf('deletedAt');
  if (deletedCol < 0) return { ok: false, error: 'deletedAt column missing from Vehicles sheet.' };
  const row = findVehicleRow(id);
  if (row === -1) return { ok: false, error: 'Vehicle not found: ' + id };

  const rowData = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  const vObj = {};
  headers.forEach(function (h, i) { vObj[h] = rowData[i]; });

  const cell = sheet.getRange(row, deletedCol + 1);
  cell.setNumberFormat('@');
  cell.setValue(formatFriendlyDateTime(new Date()));

  logAudit(
    actorEmail || '',
    'delete',
    (vObj.model || '') + (vObj.plate ? ' · ' + vObj.plate : ''),
    'Moved to Trash · VIN ' + (vObj.vin || '')
  );
  return { ok: true };
}

function restoreVehicle(id, actorEmail) {
  if (!id) return { ok: false, error: 'Missing id' };
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const headers = getHeaders();
  const deletedCol = headers.indexOf('deletedAt');
  if (deletedCol < 0) return { ok: false, error: 'deletedAt column missing.' };
  const row = findVehicleRow(id);
  if (row === -1) return { ok: false, error: 'Vehicle not found: ' + id };

  const rowData = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  const vObj = {};
  headers.forEach(function (h, i) { vObj[h] = rowData[i]; });

  const cell = sheet.getRange(row, deletedCol + 1);
  cell.setNumberFormat('@');
  cell.clearContent();

  logAudit(
    actorEmail || '',
    'restore',
    (vObj.model || '') + (vObj.plate ? ' · ' + vObj.plate : ''),
    'Restored from Trash'
  );
  return { ok: true };
}

/* ============================================================
   SERVICE LOG
   ============================================================ */
const SERVICE_LOG_HEADERS = [
  'Date', 'PMS Number', 'Vehicle ID', 'VIN', 'Plate', 'Model', 'Customer',
  'Milestone', 'Odometer', 'Completed By','Mechanic','Notes',
  'Front & Rear Brakes', 'Tire Pressure', 'Tire wear & tear', 'All lights',
  'Control Cables', 'Front & Rear Wheel bearing', 'Battery', 'Front Fork Play',
  'Nuts & bolts', 'Battery charger', 'Battery swapping', 'Front & Rear Suspension',
  'Check for cut & burning wire harness', 'Change oil of side motor',
  'Check movements of Throttle', 'Check all electrical switches',
  'Check speedometer function'
];
const SERVICE_LOG_TASK_ORDER = SERVICE_LOG_HEADERS.slice(11);

function actionCodeToLabel(code) {
  return {
    'I': 'Inspect', 'C': 'Clean', 'R': 'Replace', 'A': 'Adjust',
    'L': 'Lubricate', 'T': 'Tighten', 'CC': 'Check Charge & Connections',
    'I/R': 'Inspect & Replace if Needed'
  }[code] || code;
}

function ensureServiceLogSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SERVICE_LOG_SHEET);
  if (!sheet) sheet = ss.insertSheet(SERVICE_LOG_SHEET);

  const lastCol = sheet.getLastColumn();
  const firstRow = lastCol > 0 ? sheet.getRange(1, 1, 1, lastCol).getValues()[0] : [];
  const hasHeaders = firstRow.some(function (cell) { return String(cell).trim() !== ''; });

  if (!hasHeaders) {
    sheet.getRange(1, 1, 1, SERVICE_LOG_HEADERS.length).setValues([SERVICE_LOG_HEADERS]);
    sheet.getRange(1, 1, 1, SERVICE_LOG_HEADERS.length)
      .setBackground('#0f141e').setFontColor('#ffffff')
      .setFontWeight('bold').setFontSize(10)
      .setHorizontalAlignment('center');
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(1, 160);
    sheet.setColumnWidth(2, 110);
    sheet.setColumnWidth(3, 140);
    sheet.setColumnWidth(4, 180);
    sheet.setColumnWidth(5, 90);
    sheet.setColumnWidth(6, 100);
    sheet.setColumnWidth(7, 180);
    sheet.setColumnWidth(8, 130);
    sheet.setColumnWidth(9, 100);
    sheet.setColumnWidth(10, 200);
    sheet.setColumnWidth(11, 260);
    for (let c = 12; c <= SERVICE_LOG_HEADERS.length; c++) sheet.setColumnWidth(c, 160);
    sheet.getRange(3, 2, sheet.getMaxRows() - 2, 1).setNumberFormat('@');
  }
  return sheet;
}

function buildTaskCellValues(tasksCompleted, taskNotes, checklistActionMap) {
  const taskSet = new Set(Array.isArray(tasksCompleted) ? tasksCompleted : []);
  const notes = (taskNotes && typeof taskNotes === 'object') ? taskNotes : {};
  const actions = (checklistActionMap && typeof checklistActionMap === 'object') ? checklistActionMap : {};

  return SERVICE_LOG_TASK_ORDER.map(function (taskName) {
    const actionCode = actions[taskName] || null;
    const isDone = taskSet.has(taskName);
    const hasAction = !!actionCode;
    const note = notes[taskName];
    if (!hasAction && !isDone && !note) return '';

    const label = actionCode ? actionCodeToLabel(actionCode) : '';
    const mark = isDone ? '✓' : (hasAction ? '✗' : '');
    let cell = [mark, label].filter(Boolean).join(' ').trim();
    if (note) cell = cell ? cell + ' — ' + note : note;
    return cell;
  });
}

function validateMilestoneForVehicle(vehicleId, milestone) {
  if (!vehicleId || !milestone) return 'Missing vehicleId or milestone.';
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  if (!sheet) return 'Vehicles sheet not found.';
  const headers = getHeaders();
  const idCol = headers.indexOf('id');
  const nextCol = headers.indexOf('nextMilestone');
  const lastCol = headers.indexOf('lastService');
  if (idCol < 0 || nextCol < 0) return 'Required columns missing.';
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return 'Vehicle not found.';
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  const needle = String(vehicleId).trim();
  const norm = s => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][idCol] || '').trim() === needle) {
      const currentNext = String(rows[i][nextCol] || '').trim();
      const currentLast = lastCol >= 0 ? String(rows[i][lastCol] || '').trim() : '';
      if (norm(currentNext) && norm(currentNext) !== norm(milestone) && norm(currentLast) !== norm(milestone)) {
        return 'Milestone "' + milestone + '" does not match the vehicle\'s current next milestone ("' + currentNext + '").';
      }
      return null;
    }
  }
  return 'Vehicle not found: ' + vehicleId;
}

function handleAddServiceLog(body, actorEmail) {
  const entry = body.entry || {};
  if (!entry.vehicleId) return { ok: false, error: 'Missing entry.vehicleId' };
  if (!entry.milestone) return { ok: false, error: 'Missing entry.milestone' };

  const validationErr = validateMilestoneForVehicle(entry.vehicleId, entry.milestone);
  if (validationErr) {
    Logger.log('addServiceLog rejected: ' + validationErr);
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = ensureServiceLogSheet();
    const checklistActionMap = entry.checklistActions || {};
    const taskCells = buildTaskCellValues(entry.tasksCompleted, entry.taskNotes, checklistActionMap);

    let pmsNumber = String(entry.pmsNumber || '').trim();
    if (!pmsNumber) pmsNumber = lookupPmsNumberForVehicle(entry.vehicleId) || '';

    const row = [
      entry.completedAt ? new Date(entry.completedAt) : new Date(),
      pmsNumber,
      entry.vehicleId || '',
      normalizeVin(entry.vin),
      normalizePlate(entry.plate),
      entry.model || '',
      entry.customer || '',
      entry.milestone || '',
      (function () { const n = Number(entry.odometer); return isNaN(n) ? '' : n; })(),
      entry.completedBy || '',
      entry.mechanic || '',
      entry.notes || ''
    ].concat(taskCells);

    sheet.appendRow(row);

    const vSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
    const vHeaders = getHeaders();
    const vRow = findVehicleRow(entry.vehicleId);
    if (vRow !== -1) {
      const dateCol = vHeaders.indexOf('lastServiceDate') + 1;
      if (dateCol > 0) {
        const cell = vSheet.getRange(vRow, dateCol);
        cell.setNumberFormat('@');
        cell.setValue(formatFriendlyDateTime(entry.completedAt || new Date()));
      }
    }

    const lastRow = sheet.getLastRow();
    sheet.getRange(lastRow, 1).setNumberFormat('yyyy-mm-dd hh:mm');
    sheet.getRange(lastRow, 2).setNumberFormat('@');
    sheet.getRange(lastRow, 9).setNumberFormat('#,##0');

    logAudit(
      actorEmail || '',
      'complete',
      (pmsNumber || entry.vehicleId || '') + ' · ' + (entry.model || ''),
      (entry.milestone || '') + ' completed at ' + (Number(entry.odometer) || 0) + ' km'
    );

    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function lookupPmsNumberForVehicle(vehicleId) {
  if (!vehicleId) return '';
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  if (!sheet) return '';
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return '';
  const headers = getHeaders();
  const idCol = headers.indexOf('id');
  const pmsCol = requirePmsColumn(headers, 'lookupPmsNumberForVehicle');
  if (idCol < 0) return '';

  const data = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  const needle = String(vehicleId).trim();
  for (let i = 0; i < data.length; i++) {
    const rowId = String(data[i][idCol] || '').trim();
    if (rowId === needle) return String(data[i][pmsCol] || '').trim();
  }
  return '';
}

function readServiceLog() {
  const sheet = ensureServiceLogSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = sheet.getRange(2, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();

  const dateIdx = headers.indexOf('Date');
  const odometerIdx = headers.indexOf('Odometer');
  const pmsIdx = headers.indexOf('PMS Number');

  return rows.filter(function (r) { return r[0]; }).map(function (r) {
    const entry = {
      pmsNumber: pmsIdx >= 0 ? String(r[pmsIdx] == null ? '' : r[pmsIdx]).trim() : '',
      vehicleId: String(r[headers.indexOf('Vehicle ID')] == null ? '' : r[headers.indexOf('Vehicle ID')]),
      vin: String(r[headers.indexOf('VIN')] == null ? '' : r[headers.indexOf('VIN')]),
      plate: String(r[headers.indexOf('Plate')] == null ? '' : r[headers.indexOf('Plate')]),
      model: String(r[headers.indexOf('Model')] == null ? '' : r[headers.indexOf('Model')]),
      customer: String(r[headers.indexOf('Customer')] == null ? '' : r[headers.indexOf('Customer')]),
      milestone: String(r[headers.indexOf('Milestone')] == null ? '' : r[headers.indexOf('Milestone')]),
      completedBy: String(r[headers.indexOf('Completed By')] == null ? '' : r[headers.indexOf('Completed By')]),
      mechanic: String(r[headers.indexOf('Mechanic')] == null ? '' : r[headers.indexOf('Mechanic')]),
      notes: String(r[headers.indexOf('Notes')] == null ? '' : r[headers.indexOf('Notes')]),
      tasksCompleted: [],
      taskNotes: {}
    };
    const rawDate = dateIdx >= 0 ? r[dateIdx] : '';
    entry.completedAt = rawDate instanceof Date ? rawDate.toISOString() : String(rawDate);
    const rawOdo = odometerIdx >= 0 ? r[odometerIdx] : '';
    entry.odometer = rawOdo === '' || rawOdo === null || rawOdo === undefined ? '' : (Number(rawOdo) || 0);

    SERVICE_LOG_TASK_ORDER.forEach(function (taskName) {
      const colIdx = headers.indexOf(taskName);
      if (colIdx < 0) return;
      const cell = String(r[colIdx] == null ? '' : r[colIdx]).trim();
      if (!cell) return;
      const isChecked = cell.indexOf('✓') === 0;
      const isCrossed = cell.indexOf('✗') === 0;
      if (isChecked) entry.tasksCompleted.push(taskName);
      const dashIdx = cell.indexOf(' — ');
      if (dashIdx >= 0) {
        const note = cell.slice(dashIdx + 3).trim();
        if (note) entry.taskNotes[taskName] = note;
      } else if (!isChecked && !isCrossed && !cell.match(/^(Inspect|Clean|Replace|Adjust|Lubricate|Tighten|Check Charge)/)) {
        entry.taskNotes[taskName] = cell;
      }
    });

    return entry;
  });
}

/* ============================================================
   HISTORY
   ============================================================ */
function ensureHistorySheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(HISTORY_SHEET);
  if (sheet) return sheet;
  sheet = ss.insertSheet(HISTORY_SHEET);
  const headers = ['date', 'total', 'overdue', 'dueSoon', 'complete'];
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  sheet.getRange(1, 1, 1, headers.length)
    .setBackground('#0f141e').setFontColor('#ffffff').setFontWeight('bold').setFontSize(10);
  sheet.setColumnWidth(1, 110);
  sheet.setColumnWidth(2, 80);
  sheet.setColumnWidth(3, 80);
  sheet.setColumnWidth(4, 80);
  sheet.setColumnWidth(5, 80);
  sheet.setFrozenRows(1);
  return sheet;
}

function todayKey() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function formatFriendlyDateTime(d) {
  const date = d instanceof Date ? d : new Date(d);
  if (isNaN(date.getTime())) return '';
  const tz = Session.getScriptTimeZone();
  const datePart = Utilities.formatDate(date, tz, 'MMM d, yyyy');
  const timePart = Utilities.formatDate(date, tz, 'h:mm a');
  return datePart + ' · ' + timePart;
}

function readHistory() {
  const sheet = ensureHistorySheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = sheet.getRange(2, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  return rows.filter(function (r) { return r[0]; }).map(function (r) {
    const obj = {};
    headers.forEach(function (h, i) {
      if (h === 'date') {
        const v = r[i];
        obj[h] = v instanceof Date
          ? Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd')
          : String(v).slice(0, 10);
      } else {
        obj[h] = Number(r[i]) || 0;
      }
    });
    return obj;
  });
}

function snapshotTodayIfNeeded() {
  const sheet = ensureHistorySheet();
  const today = todayKey();
  const lastRow = sheet.getLastRow();

  if (lastRow >= 3) {
    const dates = sheet.getRange(3, 1, lastRow - 2, 1).getValues();
    const hasToday = dates.some(function (r) {
      const v = r[0];
      const key = v instanceof Date
        ? Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd')
        : String(v).slice(0, 10);
      return key === today;
    });
    if (hasToday) return;
  }

  const vehicles = readVehicles();
  let total = 0, overdue = 0, dueSoon = 0, complete = 0;

  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (v.fleetStatus === 'Retired') continue;
    total++;

    const threshold = Number(v.threshold) || 0;
    const odometer = Number(v.odometer) || 0;
    const km = threshold - odometer;
    const completeFlag = isAllComplete(v.nextMilestone) || threshold === 0;

    if (completeFlag) { complete++; continue; }

    let days = null;
    if (v.dueDate) {
      const m = String(v.dueDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) {
        const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        const todayDate = new Date();
        todayDate.setHours(0, 0, 0, 0);
        days = Math.round((due - todayDate) / 86400000);
      }
    }

    const overdueFlag = (km < 0) || (days !== null && days < 0);
    if (overdueFlag) { overdue++; continue; }

    const dueSoonFlag = (days !== null && days >= 0 && days <= PMS_NEAR_DUE_DAYS) || km <= PMS_NEAR_DUE_KM;
    if (dueSoonFlag) dueSoon++;
  }

  sheet.appendRow([today, total, overdue, dueSoon, complete]);
  pruneHistory(sheet);
}

function pruneHistory(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return;
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - HISTORY_MAX_DAYS);
  cutoff.setHours(0, 0, 0, 0);

  const dates = sheet.getRange(3, 1, lastRow - 2, 1).getValues();
  const rowsToDelete = [];
  for (let i = 0; i < dates.length; i++) {
    const v = dates[i][0];
    const d = v instanceof Date ? v : new Date(String(v).slice(0, 10));
    if (!isNaN(d.getTime()) && d < cutoff) rowsToDelete.push(i + 2);
  }
  for (let i = rowsToDelete.length - 1; i >= 0; i--) {
    sheet.deleteRow(rowsToDelete[i]);
  }
}

/* ============================================================
   MAINTENANCE TRIGGER
   ============================================================ */
function runDailyMaintenance() {
  try { snapshotTodayIfNeeded(); } catch (e) { Logger.log('snapshot failed: ' + e); }
  try { assignMissingPmsNumbers(); } catch (e) { Logger.log('pms assignment failed: ' + e); }
}

function installMaintenanceTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runDailyMaintenance') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runDailyMaintenance').timeBased().everyHours(1).create();
  try { SpreadsheetApp.getUi().alert('Maintenance trigger installed (hourly).'); } catch (_) {
    Logger.log('Maintenance trigger installed.');
  }
}

/* ============================================================
   AUDIT LOG
   ============================================================ */
const AUDIT_LOG_HEADERS = ['Timestamp', 'Actor', 'Action', 'Target', 'Details'];

function ensureAuditLogSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(AUDIT_LOG_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(AUDIT_LOG_SHEET);

    sheet.getRange(1, 1, 1, AUDIT_LOG_HEADERS.length).merge().setValue('System Audit')
      .setBackground('#181a20').setFontColor('#ffffff').setFontWeight('bold').setHorizontalAlignment('center');

    sheet.getRange(2, 1, 1, AUDIT_LOG_HEADERS.length).setValues([AUDIT_LOG_HEADERS]);
    sheet.getRange(2, 1, 1, AUDIT_LOG_HEADERS.length)
      .setBackground('#0f141e').setFontColor('#ffffff')
      .setFontWeight('bold').setFontSize(10);

    sheet.setFrozenRows(2);
    sheet.setColumnWidth(1, 200);
    sheet.setColumnWidth(2, 220);
    sheet.setColumnWidth(3, 140);
    sheet.setColumnWidth(4, 260);
    sheet.setColumnWidth(5, 480);
  }
  return sheet;
}

function logAudit(actorEmail, action, target, details) {
  try {
    const sheet = ensureAuditLogSheet();
    const cell = sheet.getRange(sheet.getLastRow() + 1, 1, 1, 5);
    cell.setNumberFormat('@');
    cell.setValues([[
      formatFriendlyDateTime(new Date()),
      String(actorEmail || 'system@fleetline'),
      String(action || ''),
      String(target || ''),
      String(details || '')
    ]]);
    sheet.getRange(sheet.getLastRow(), 1).setNumberFormat('@');
  } catch (err) {
    Logger.log('Audit log failed: ' + err);
  }
}

function normalizeForDiff(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return '';
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + d;
  }
  const s = String(v).trim();
  if (s === '');

  const looksLikeDate =
    /^[A-Za-z]{3,}\s+\d{1,2},?\s+\d{4}/.test(s) ||
    /^[A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{4}/.test(s) ||
    /^\d{4}-\d{2}-\d{2}/.test(s) ||
    /^\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}/.test(s);
  if (looksLikeDate) {
    const parsed = new Date(s);
    if (!isNaN(parsed.getTime())) {
      const y = parsed.getFullYear();
      const m = String(parsed.getMonth() + 1).padStart(2, '0');
      const d = String(parsed.getDate()).padStart(2, '0');
      return y + '-' + m + '-' + d;
    }
  }
  if (/^\d+\.0+$/.test(s)) return s.replace(/\.0+$/, '');
  return s;
}

function diffVehicles(before, after) {
  if (!before) return 'new vehicle';
  const labelMap = {
    model: 'Model', color: 'Color', vin: 'VIN', plate: 'Plate', customer: 'Customer',
    rider: 'Rider', depot: 'Depot', saleDate: 'Sale date', odometer: 'Odometer',
    fleetStatus: 'Fleet status', lastService: 'Last service', nextMilestone: 'Next milestone',
    threshold: 'Threshold', dueDate: 'Due date', workStatus: 'Work status',
    scheduledDate: 'Scheduled date', actualOdo: 'Actual odo', notes: 'Notes'
  };
  const fields = ['model', 'color', 'vin', 'plate', 'customer', 'rider', 'depot',
    'saleDate', 'odometer', 'fleetStatus', 'lastService', 'nextMilestone', 'threshold',
    'dueDate', 'workStatus', 'scheduledDate', 'actualOdo', 'notes'];
  const parts = [];
  fields.forEach(function (f) {
    const a = normalizeForDiff(before[f]);
    const b = normalizeForDiff(after[f]);
    if (a !== b) {
      const shortA = a.length > 40 ? a.slice(0, 37) + '…' : a;
      const shortB = b.length > 40 ? b.slice(0, 37) + '…' : b;
      parts.push((labelMap[f] || f) + ': "' + (shortA || '—') + '" → "' + (shortB || '—') + '"');
    }
  });
  return parts.length === 0 ? 'no field changes' : parts.join('; ');
}

function readAuditLog(limit) {
  const sheet = ensureAuditLogSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = sheet.getRange(2, 1, 1, AUDIT_LOG_HEADERS.length).getValues()[0].map(String);
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  const list = rows.filter(function (r) { return r[0]; }).map(function (r) {
    const obj = {};
    headers.forEach(function (h, i) { obj[h] = String(r[i] == null ? '' : r[i]); });
    return obj;
  });
  list.reverse();
  return list.slice(0, Number(limit) || 200);
}

/* ============================================================
   DAILY DUE-VEHICLE EMAIL
   ============================================================ */
function getFleetAlertRecipient() {
  const fromProp = PropertiesService.getScriptProperties().getProperty('FLEET_ALERT_RECIPIENT');
  return fromProp || PRIMARY_ADMIN_EMAIL;
}

function sendDailyDueEmail() {
  const vehicles = readVehicles();
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const overdue = [];
  const dueSoon = [];

  vehicles.forEach(function (v) {
    if (v.fleetStatus === 'Retired') return;
    const threshold = Number(v.threshold) || 0;
    const odometer = Number(v.odometer) || 0;
    const km = threshold - odometer;
    const completeFlag = isAllComplete(v.nextMilestone) || threshold === 0;
    if (completeFlag) return;

    let days = null;
    if (v.dueDate) {
      const m = String(v.dueDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) {
        const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        days = Math.round((due - today) / 86400000);
      }
    }
    const overdueFlag = (km < 0) || (days !== null && days < 0);
    const dueSoonFlag = !overdueFlag && ((days !== null && days >= 0 && days <= PMS_NEAR_DUE_DAYS) || km <= PMS_NEAR_DUE_KM);

    const row = {
      model: v.model,
      plate: v.plate || '—',
      vin: v.vin,
      customer: v.customer,
      milestone: v.nextMilestone,
      odometer: odometer,
      threshold: threshold,
      kmRemaining: km,
      daysRemaining: days,
      dueDate: v.dueDate,
      pmsNumber: v.currentPmsTicket || ''
    };
    if (overdueFlag) overdue.push(row);
    else if (dueSoonFlag) dueSoon.push(row);
  });

  if (overdue.length === 0 && dueSoon.length === 0) {
    Logger.log('No due or overdue vehicles — no email sent.');
    return;
  }

  const recipient = getFleetAlertRecipient();
  const subject = 'Fleetline · ' + overdue.length + ' overdue · ' + dueSoon.length + ' due soon';

  const renderTable = function (rows) {
    if (rows.length === 0) return '<p style="color:#777;font-style:italic;">None</p>';
    const headerRow = '<tr style="background:#f3f3f3;font-weight:bold;">' +
      '<th style="padding:6px 8px;text-align:left;">PMS</th>' +
      '<th style="padding:6px 8px;text-align:left;">Vehicle</th>' +
      '<th style="padding:6px 8px;text-align:left;">Plate</th>' +
      '<th style="padding:6px 8px;text-align:left;">Customer</th>' +
      '<th style="padding:6px 8px;text-align:left;">Milestone</th>' +
      '<th style="padding:6px 8px;text-align:right;">Odo</th>' +
      '<th style="padding:6px 8px;text-align:right;">Km left</th>' +
      '<th style="padding:6px 8px;text-align:right;">Days</th>' +
      '</tr>';
    const bodyRows = rows.map(function (r) {
      return '<tr>' +
        '<td style="padding:6px 8px;font-weight:bold;color:#f36b24;">' + (r.pmsNumber || '—') + '</td>' +
        '<td style="padding:6px 8px;">' + r.model + '</td>' +
        '<td style="padding:6px 8px;">' + r.plate + '</td>' +
        '<td style="padding:6px 8px;">' + r.customer + '</td>' +
        '<td style="padding:6px 8px;">' + r.milestone + '</td>' +
        '<td style="padding:6px 8px;text-align:right;">' + r.odometer.toLocaleString() + '</td>' +
        '<td style="padding:6px 8px;text-align:right;">' + r.kmRemaining.toLocaleString() + '</td>' +
        '<td style="padding:6px 8px;text-align:right;">' + (r.daysRemaining === null ? '—' : r.daysRemaining) + '</td>' +
        '</tr>';
    }).join('');
    return '<table style="border-collapse:collapse;width:100%;font-family:sans-serif;font-size:13px;border:1px solid #ddd;">' +
      headerRow + bodyRows + '</table>';
  };

  const html = '<div style="font-family:sans-serif;max-width:720px;">' +
    '<h2 style="color:#222326;margin-bottom:4px;">Fleetline · Daily Service Summary</h2>' +
    '<p style="color:#777;margin-top:0;font-size:13px;">' + new Date().toLocaleString('en-US') + '</p>' +
    '<h3 style="color:#ef4545;margin-bottom:6px;">Overdue (' + overdue.length + ')</h3>' + renderTable(overdue) +
    '<h3 style="color:#f36b24;margin-top:24px;margin-bottom:6px;">Due soon (' + dueSoon.length + ')</h3>' + renderTable(dueSoon) +
    '<p style="color:#999;font-size:11px;margin-top:32px;border-top:1px solid #eee;padding-top:12px;">' +
    'Fleetline · E88 Ventures, Inc. × NRD</p></div>';

  MailApp.sendEmail({ to: recipient, subject: subject, htmlBody: html });
  Logger.log('Sent summary to ' + recipient + ': ' + overdue.length + ' overdue, ' + dueSoon.length + ' due soon.');
}

function installDailyDueEmailTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sendDailyDueEmail') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('sendDailyDueEmail').timeBased().everyDays(1).atHour(7).create();
  try {
    SpreadsheetApp.getUi().alert('Daily due-vehicle email installed.\n\nIt will send at 7 AM in the script timezone.');
  } catch (_) {
    Logger.log('Daily due-vehicle email trigger installed.');
  }
}

/* ============================================================
   PHILIPPINE HOLIDAYS · LIVE FETCH + CACHE + FALLBACK + ASEAN NCR
   ============================================================ */
function getPhilippineHolidays(yearParam) {
  const year = Number(yearParam) || new Date().getFullYear();
  const cacheKey = 'ph_holidays_v2_' + year;
  const cache = CacheService.getScriptCache();

  // 1. Cache hit (defensive)
  let cached = null;
  try { cached = cache.get(cacheKey); } catch (e) { /* ignore */ }
  if (cached) {
    try { return { ok: true, source: 'cache', year: year, holidays: JSON.parse(cached) }; }
    catch (e) { /* fall through */ }
  }

  // 2. Live fetch
  let normalized = null;
  try {
    const url = 'https://philippineholidayapi.onrender.com/holiday/' + year;
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() === 200) {
      const raw = JSON.parse(res.getContentText());
      normalized = normalizeHolidayApiResponse(raw, year);
    } else {
      Logger.log('Holiday API returned ' + res.getResponseCode());
    }
  } catch (err) {
    Logger.log('Holiday API fetch failed: ' + err);
  }

  // 3. Fallback if live fetch failed
  if (!normalized) {
    normalized = buildFallbackHolidays(year);
  }

  // 4. Merge in known local proclamations that public APIs miss.
  //    The Manila ASEAN Summit (Nov 16–18, 2026) is NCR-only, so it is
  //    tagged with a region. The frontend can filter by depot/customer.
  mergeLocalProclamations(normalized, year);

  try { cache.put(cacheKey, JSON.stringify(normalized), 21600); } catch (e) { /* ignore */ }
  return { ok: true, source: 'live', year: year, holidays: normalized };
}

/**
 * Merge hand-maintained local proclamations that the community API does not
 * reliably include. Currently:
 *   - 49th ASEAN Summit, Metro Manila, Nov 16–18 2026 (Proclamation 1447)
 * Add more entries here as new proclamations are issued.
 */
function mergeLocalProclamations(out, year) {
  if (year === 2026) {
    const aseanNCR = [
      '2026-11-16',
      '2026-11-17',
      '2026-11-18'
    ];
    aseanNCR.forEach(function (dateStr) {
      const existing = out[dateStr];
      // Don't overwrite a more important nationwide holiday if one coincides.
      if (existing && existing.type === 'regular') return;
      out[dateStr] = {
        name: 'ASEAN Summit (NCR)',
        type: 'special-local',
        region: 'NCR',
        source: 'Proclamation No. 1447'
      };
    });
  }
}

function normalizeHolidayApiResponse(raw, year) {
  const out = {};
  const list = Array.isArray(raw) ? raw
    : (Array.isArray(raw.data) ? raw.data : (Array.isArray(raw.holidays) ? raw.holidays : []));

  const rank = { 'regular': 3, 'special-working': 2, 'special': 1, 'special-local': 0 };

  list.forEach(function (item) {
    const dateStr = String(item.date || item.Date || item.holiday_date || '').slice(0, 10);
    const name = String(
      item.name || item.Name || item.holiday_name ||
      item.holiday || item.Holiday || item.description || ''
    ).trim();
    const typeRaw = String(
      item.type || item.Type || item.holiday_type || item.HolidayType || 'special'
    ).toLowerCase();
    if (!dateStr || !name) return;

    let type = 'special';
    if (typeRaw.indexOf('regular') !== -1 && typeRaw.indexOf('special') === -1) type = 'regular';
    else if (typeRaw.indexOf('working') !== -1) type = 'special-working';
    else if (typeRaw.indexOf('non') !== -1 || typeRaw.indexOf('special') !== -1) type = 'special';

    if (out[dateStr]) {
      const prev = out[dateStr];
      const merged = [prev.name, name].filter(function (v, i, a) { return v && a.indexOf(v) === i; }).join(' / ');
      const bestType = (rank[type] || 0) > (rank[prev.type] || 0) ? type : prev.type;
      out[dateStr] = { name: merged, type: bestType };
    } else {
      out[dateStr] = { name: name, type: type };
    }
  });
  return out;
}

function buildFallbackHolidays(year) {
  const out = {};
  const fixed = {
    '01-01': { name: "New Year's Day", type: 'regular' },
    '02-25': { name: 'EDSA People Power Revolution Anniversary', type: 'special-working' },
    '04-09': { name: 'Araw ng Kagitingan', type: 'regular' },
    '05-01': { name: 'Labor Day', type: 'regular' },
    '06-12': { name: 'Independence Day', type: 'regular' },
    '08-21': { name: 'Ninoy Aquino Day', type: 'special' },
    '11-01': { name: "All Saints' Day", type: 'special' },
    '11-02': { name: "All Souls' Day", type: 'special' },
    '11-30': { name: 'Bonifacio Day', type: 'regular' },
    '12-08': { name: 'Feast of the Immaculate Conception', type: 'special' },
    '12-24': { name: 'Christmas Eve', type: 'special' },
    '12-25': { name: 'Christmas Day', type: 'regular' },
    '12-30': { name: 'Rizal Day', type: 'regular' },
    '12-31': { name: 'Last Day of the Year', type: 'special' }
  };
  Object.keys(fixed).forEach(function (k) {
    const parts = k.split('-');
    const m = Number(parts[0]);
    const d = Number(parts[1]);
    out[year + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0')] = fixed[k];
  });

  // Easter-based (Meeus algorithm)
  const easter = (function (y) {
    const a = y % 19, b = Math.floor(y / 100), c = y % 100;
    const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4), k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const mo = Math.floor((h + l - 7 * m + 114) / 31);
    const da = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(y, mo - 1, da);
  })(year);

  const iso = function (dt) {
    return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
  };

  const maundy = new Date(easter); maundy.setDate(easter.getDate() - 3);
  const goodFri = new Date(easter); goodFri.setDate(easter.getDate() - 2);
  const blackSat = new Date(easter); blackSat.setDate(easter.getDate() - 1);
  out[iso(maundy)] = { name: 'Maundy Thursday', type: 'regular' };
  out[iso(goodFri)] = { name: 'Good Friday', type: 'regular' };
  out[iso(blackSat)] = { name: 'Black Saturday', type: 'special' };

  const lastMon = new Date(year, 7, 31);
  while (lastMon.getDay() !== 1) lastMon.setDate(lastMon.getDate() - 1);
  out[iso(lastMon)] = { name: 'National Heroes Day', type: 'regular' };

  const CNY = {
    2025: '2025-01-29',
    2026: '2026-02-17',
    2027: '2027-02-06',
    2028: '2028-01-26',
    2029: '2029-02-13',
    2030: '2030-02-03'
  };
  if (CNY[year]) out[CNY[year]] = { name: 'Chinese New Year', type: 'special' };

  return out;
}

/* ============================================================
   RESPONSE
   ============================================================ */
function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
) === 0 ? stored : hashPassword(stored));
        return {
          email: String(user.email || '').trim().toLowerCase(),
          name: String(user.name || ''),
          role: ALLOWED_ROLES.indexOf(String(user.role || 'Viewer')) !== -1 ? String(user.role || 'Viewer') : 'Viewer',
          active: true,
          isPrimary: String(user.isPrimary).toUpperCase() === 'TRUE',
          addedAt: String(user.addedAt || ''),
          passwordHash: passwordHash
        };
      });
      return jsonResponse({ ok: true, users: users });
    }

    if (body.action === 'googleLogin') {
      return jsonResponse(loginWithGoogle(body.credential));
    }
    if (body.action === 'login') {
      return jsonResponse(loginUser(body.email, body.password));
    }
    if (body.action === 'logout') {
      destroySession(body.sessionToken);
      return jsonResponse({ ok: true });
    }

    const workerActor = getWorkerActor_(body);
    const sessionEmail = workerActor || validateSession(body.sessionToken);
    if (!sessionEmail) {
      return jsonResponse({ ok: false, error: 'Session expired. Please sign in again.', code: 'SESSION_EXPIRED' });
    }
    const actorEmail = sessionEmail;

    // Worker-authenticated reads are forwarded as POST so the shared key stays out of URLs.
    if (workerActor) {
      const readAction = body.action;
      const adminOnly = { users: 1, auditLog: 1, deletedVehicles: 1 };
      if (adminOnly[readAction] && !isAdminEmail(actorEmail)) return jsonResponse({ ok: false, error: 'Admin role required.' });
      if (readAction === 'vehicles') return jsonResponse({ ok: true, vehicles: readVehicles() });
      if (readAction === 'users') return jsonResponse({ ok: true, users: readUsers() });
      if (readAction === 'history') return jsonResponse({ ok: true, history: readHistory() });
      if (readAction === 'serviceLog') return jsonResponse({ ok: true, entries: readServiceLog() });
      if (readAction === 'deletedVehicles') return jsonResponse({ ok: true, vehicles: readDeletedVehicles() });
      if (readAction === 'auditLog') return jsonResponse({ ok: true, entries: readAuditLog(200) });
      if (readAction === 'partsList') {
        const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('PartsList');
        if (!sheet) return jsonResponse({ ok: false, error: 'PartsList sheet not found.' });
        const data = sheet.getDataRange().getValues();
        const parts = data.slice(1).map(function (row) {
          return { itemCode: String(row[0]).trim(), description: String(row[1]).trim() };
        }).filter(function (part) { return part.itemCode !== ''; });
        return jsonResponse({ ok: true, parts: parts });
      }
      if (readAction === 'getNextPms') return jsonResponse(getNextPms());
      if (readAction === 'holidays') return jsonResponse(getPhilippineHolidays(body.year));
    }

    switch (body.action) {
      case 'add':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        if (body.vehicle) body.vehicle._actorEmail = actorEmail;
        return jsonResponse(addVehicle(body.vehicle));

      case 'update':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        if (body.vehicle) body.vehicle._actorEmail = actorEmail;
        return jsonResponse(updateVehicle(body.vehicle));

      case 'delete':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        return jsonResponse(deleteVehicle(body.id, actorEmail));

      case 'restore':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        return jsonResponse(restoreVehicle(body.id, actorEmail));

      case 'addUser':
        if (!isAdminEmail(actorEmail)) return jsonResponse({ ok: false, error: 'Admin role required.' });
        if (body.user) body.user._actorEmail = actorEmail;
        return jsonResponse(addUser(body.user));

      case 'removeUser':
        if (!isAdminEmail(actorEmail)) return jsonResponse({ ok: false, error: 'Admin role required.' });
        return jsonResponse(removeUser(body.email, actorEmail));

      case 'resetPassword':
        if (String(actorEmail).toLowerCase() !== String(body.email || '').trim().toLowerCase() && !isAdminEmail(actorEmail)) {
          return jsonResponse({ ok: false, error: 'Not allowed.' });
        }
        return jsonResponse(resetPassword(body.email, body.password, actorEmail));

      case 'addServiceLog':
        if (!isKnownUser(actorEmail)) return jsonResponse({ ok: false, error: 'Sign-in required.' });
        return jsonResponse(handleAddServiceLog(body, actorEmail));

      default:
        return jsonResponse({ ok: false, error: 'Unknown action: ' + body.action });
    }
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}


/* ============================================================
   GITHUB USER REGISTRY
   GitHub stores account metadata only. Password hashes remain in
   the protected Google Sheets Users sheet.
   ============================================================ */
const GITHUB_USERS_PATH = 'data/users.json';

function githubRegistryRequest_(method, payload) {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('GITHUB_TOKEN');
  const owner = props.getProperty('GITHUB_REPO_OWNER');
  const repo = props.getProperty('GITHUB_REPO_NAME');
  if (!token || !owner || !repo) throw new Error('GitHub registry is not configured. Check Script Properties.');

  const url = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' +
    encodeURIComponent(repo) + '/contents/' + GITHUB_USERS_PATH;
  const options = {
    method: method,
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    muteHttpExceptions: true
  };
  if (payload) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(payload);
  }
  const response = UrlFetchApp.fetch(url, options);
  const code = response.getResponseCode();
  const body = response.getContentText() || '{}';
  if (code < 200 || code >= 300) {
    console.error('GitHub registry request failed. HTTP ' + code + '.');
    throw new Error('Could not access the GitHub user registry (HTTP ' + code + ').');
  }
  return JSON.parse(body);
}

function getGitHubUserRegistry_() {
  const file = githubRegistryRequest_('get');
  if (!file.content || !file.sha) throw new Error('GitHub users.json is empty or unavailable.');
  const encoded = String(file.content).replace(/\s/g, '');
  const decoded = Utilities.newBlob(Utilities.base64Decode(encoded)).getDataAsString('UTF-8');
  const parsed = JSON.parse(decoded);
  if (!parsed || !Array.isArray(parsed.users)) throw new Error('GitHub users.json must contain a users array.');
  const users = parsed.users.map(function (u) {
    const email = String(u.email || '').trim().toLowerCase();
    const role = String(u.role || 'Viewer').trim();
    return {
      email: email,
      name: String(u.name || ''),
      role: ALLOWED_ROLES.indexOf(role) !== -1 ? role : 'Viewer',
      active: u.active === true,
      isPrimary: u.isPrimary === true,
      addedAt: String(u.addedAt || u.createdAt || '')
    };
  }).filter(function (u) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u.email); });
  return { users: users, sha: file.sha };
}

function saveGitHubUserRegistry_(users, sha) {
  const props = PropertiesService.getScriptProperties();
  const owner = props.getProperty('GITHUB_REPO_OWNER');
  const repo = props.getProperty('GITHUB_REPO_NAME');
  const token = props.getProperty('GITHUB_TOKEN');
  if (!token || !owner || !repo || !sha) throw new Error('GitHub registry is not configured correctly.');

  const content = JSON.stringify({ users: users }, null, 2) + '\n';
  const encoded = Utilities.base64Encode(Utilities.newBlob(content, 'application/json').getBytes());
  const url = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' +
    encodeURIComponent(repo) + '/contents/' + GITHUB_USERS_PATH;
  const response = UrlFetchApp.fetch(url, {
    method: 'put',
    contentType: 'application/json',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    payload: JSON.stringify({
      message: 'Manage Fleet PMS user access',
      content: encoded,
      sha: sha,
      branch: 'main'
    }),
    muteHttpExceptions: true
  });
  const code = response.getResponseCode();
  if (code < 200 || code >= 300) {
    console.error('GitHub registry update failed. HTTP ' + code + '.');
    throw new Error('Could not save the GitHub user registry (HTTP ' + code + ').');
  }
  return JSON.parse(response.getContentText() || '{}');
}

function getActiveGitHubUser_(email) {
  const needle = String(email || '').trim().toLowerCase();
  const registry = getGitHubUserRegistry_();
  return registry.users.find(function (u) { return u.email === needle && u.active; }) || null;
}


/* ============================================================
   USER HELPERS
   ============================================================ */
function isKnownUser(email) {
  if (!email) return false;
  const needle = String(email).trim().toLowerCase();
  if (needle === PRIMARY_ADMIN_EMAIL) return true;

  const cacheKey = 'known_' + needle;
  const cache = CacheService.getScriptCache();
  const cached = cache.get(cacheKey);
  if (cached !== null) return cached === '1';

  let found = false;
  try {
    const registry = getGitHubUserRegistry_();
    const record = registry.users.find(function (u) { return u.email === needle; });
    // An explicit inactive GitHub record overrides any legacy Sheets entry.
    found = record ? record.active === true : findUserRow(needle) !== -1;
  } catch (err) {
    console.error('GitHub access check failed: ' + String(err));
    // Keep existing approved Sheets users working if GitHub is temporarily unavailable.
    found = findUserRow(needle) !== -1;
  }
  cache.put(cacheKey, found ? '1' : '0', 30);
  return found;
}

function isAdminEmail(email) {
  if (!email) return false;
  const needle = String(email).trim().toLowerCase();
  if (needle === PRIMARY_ADMIN_EMAIL) return true;

  const cacheKey = 'admin_' + needle;
  const cache = CacheService.getScriptCache();
  const cached = cache.get(cacheKey);
  if (cached !== null) return cached === '1';

  let admin = false;
  try {
    const registry = getGitHubUserRegistry_();
    const record = registry.users.find(function (u) { return u.email === needle; });
    if (record) admin = record.active === true && record.role === 'Admin';
    else {
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
      const row = findUserRow(needle);
      if (sheet && row !== -1) {
        const headers = getUserHeaders();
        const roleCol = headers.indexOf('role') + 1;
        admin = roleCol > 0 && String(sheet.getRange(row, roleCol).getValue()).trim() === 'Admin';
      }
    }
  } catch (err) {
    console.error('GitHub role check failed: ' + String(err));
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
    const row = findUserRow(needle);
    if (sheet && row !== -1) {
      const headers = getUserHeaders();
      const roleCol = headers.indexOf('role') + 1;
      admin = roleCol > 0 && String(sheet.getRange(row, roleCol).getValue()).trim() === 'Admin';
    }
  }
  cache.put(cacheKey, admin ? '1' : '0', 30);
  return admin;
}

function invalidateUserCaches(email) {
  try {
    const needle = String(email || '').trim().toLowerCase();
    if (!needle) return;
    const cache = CacheService.getScriptCache();
    cache.remove('known_' + needle);
    cache.remove('admin_' + needle);
  } catch (e) { /* ignore */ }
}

/* ============================================================
   USERS
   ============================================================ */
const USER_SAFE_FIELDS = ['email', 'role', 'isPrimary', 'addedAt'];

function readUsers() {
  return readUsersInternal().map(function (u) {
    return {
      email: u.email,
      role: u.role || 'Viewer',
      isPrimary: u.isPrimary === true || String(u.isPrimary).toUpperCase() === 'TRUE',
      addedAt: u.addedAt || ''
    };
  });
}

function readUsersInternal() {
  ensureUsersSheet();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
  const headers = getUserHeaders();
  const lastRow = sheet.getLastRow();
  const sheetUsers = {};
  if (lastRow >= 3) {
    const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
    rows.forEach(function (row) {
      const email = String(row[headers.indexOf('email')] || '').trim().toLowerCase();
      if (!email) return;
      const obj = {};
      headers.forEach(function (h, i) { obj[h] = String(row[i] == null ? '' : row[i]); });
      sheetUsers[email] = obj;
    });
  }

  // If GitHub is temporarily unavailable, keep existing Sheets-based accounts usable.
  // An empty registry is used only for this read; it does not change GitHub access data.
  let registry;
  try {
    registry = getGitHubUserRegistry_();
  } catch (err) {
    console.error('GitHub user registry unavailable; using legacy Sheets accounts: ' + String(err));
    registry = { users: [], sha: null };
  }
  const registryByEmail = {};
  registry.users.forEach(function (u) { registryByEmail[u.email] = u; });
  const merged = registry.users.filter(function (u) { return u.active; }).map(function (u) {
    const sheetUser = sheetUsers[u.email] || {};
    return {
      email: u.email,
      name: u.name || '',
      password: sheetUser.password || '',
      role: u.role,
      isPrimary: u.isPrimary ? 'TRUE' : 'FALSE',
      addedAt: u.addedAt || sheetUser.addedAt || ''
    };
  });

  // Preserve existing Sheets accounts during the transition without publishing their details.
  Object.keys(sheetUsers).forEach(function (email) {
    if (registryByEmail[email]) return; // An inactive registry entry must remain disabled.
    const legacy = sheetUsers[email];
    merged.push({
      email: email,
      name: '',
      password: legacy.password || '',
      role: legacy.role || 'Viewer',
      isPrimary: String(legacy.isPrimary).toUpperCase() === 'TRUE' ? 'TRUE' : 'FALSE',
      addedAt: legacy.addedAt || ''
    });
  });

  if (!merged.some(function (u) { return u.email === PRIMARY_ADMIN_EMAIL; })) {
    const primary = sheetUsers[PRIMARY_ADMIN_EMAIL] || {};
    merged.unshift({
      email: PRIMARY_ADMIN_EMAIL,
      name: 'Primary Admin',
      password: primary.password || '',
      role: 'Admin',
      isPrimary: 'TRUE',
      addedAt: primary.addedAt || ''
    });
  }
  return merged;
}

function findUserRow(email) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
  if (!sheet) return -1;
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return -1;
  const emails = sheet.getRange(3, 1, lastRow - 2, 1).getValues().map(function (r) { return String(r[0]).trim().toLowerCase(); });
  const idx = emails.indexOf(String(email || '').trim().toLowerCase());
  return idx === -1 ? -1 : idx + 3;
}

function ensureUsersSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(USERS_SHEET);
  if (sheet) return sheet;
  sheet = ss.insertSheet(USERS_SHEET);
  const headers = ['email', 'password', 'role', 'isPrimary', 'addedAt'];
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  sheet.getRange(1, 1, 1, headers.length)
    .setBackground('#0f141e').setFontColor('#ffffff').setFontWeight('bold').setFontSize(10);
  sheet.setColumnWidth(1, 240);
  sheet.setColumnWidth(2, 180);
  sheet.setColumnWidth(3, 160);
  sheet.setColumnWidth(4, 90);
  sheet.setColumnWidth(5, 120);
  sheet.setFrozenRows(1);
  return sheet;
}

function ensurePrimaryAdmin() {
  const sheet = ensureUsersSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const row = findUserRow(PRIMARY_ADMIN_EMAIL);
    if (row !== -1) return;
  }
  const today = new Date();
  const seed = PropertiesService.getScriptProperties().getProperty(PRIMARY_ADMIN_SEED_PROP);
  const passwordCell = seed && String(seed).length >= 6 ? hashPassword(seed) : '';
  sheet.appendRow([
    PRIMARY_ADMIN_EMAIL,
    passwordCell,
    'Admin',
    'TRUE',
    Utilities.formatDate(today, Session.getScriptTimeZone(), 'MMM d, yyyy')
  ]);
  Logger.log('Primary admin created. Password seeded: ' + (passwordCell ? 'yes' : 'no (must be set by admin)'));
}

function addUser(user) {
  if (!user || !user.email) return { ok: false, error: 'Missing user email.' };
  if (!user.password || String(user.password).length < 6) return { ok: false, error: 'Password must be at least 6 characters.' };

  const email = String(user.email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: 'Invalid email address.' };
  const role = user.role || 'Viewer';
  if (ALLOWED_ROLES.indexOf(role) === -1) return { ok: false, error: 'Invalid role: ' + role };
  if (email === PRIMARY_ADMIN_EMAIL) return { ok: false, error: 'The primary admin already exists.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    ensurePrimaryAdmin();
    const registry = getGitHubUserRegistry_();
    if (registry.users.some(function (u) { return u.email === email; }) || findUserRow(email) !== -1) {
      return { ok: false, error: 'This email is already on the access list.' };
    }

    const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'MMM d, yyyy');
    const nextUsers = registry.users.concat([{
      email: email,
      name: String(user.name || ''),
      role: role,
      active: true,
      isPrimary: false,
      addedAt: today,
      updatedAt: new Date().toISOString()
    }]);
    saveGitHubUserRegistry_(nextUsers, registry.sha);

    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
    sheet.appendRow([email, hashPassword(user.password), role, 'FALSE', today]);
    invalidateUserCaches(email);
    logAudit(user._actorEmail || '', 'addUser', email, 'Role: ' + role);
    return { ok: true };
  } catch (err) {
    console.error('addUser failed: ' + String(err));
    return { ok: false, error: String(err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

function removeUser(email, actorEmail) {
  if (!email) return { ok: false, error: 'Missing email' };
  const needle = String(email).trim().toLowerCase();
  if (needle === PRIMARY_ADMIN_EMAIL) return { ok: false, error: 'The primary admin cannot be removed.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const registry = getGitHubUserRegistry_();
    const exists = registry.users.some(function (u) { return u.email === needle; });
    const row = findUserRow(needle);
    if (!exists && row === -1) return { ok: false, error: 'User not found.' };
    if (exists) {
      const nextUsers = registry.users.filter(function (u) { return u.email !== needle; });
      saveGitHubUserRegistry_(nextUsers, registry.sha);
    }

    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
    if (row !== -1) sheet.deleteRow(row);
    invalidateUserCaches(needle);
    logAudit(actorEmail || '', 'removeUser', needle, 'User removed from GitHub access registry');
    return { ok: true };
  } catch (err) {
    console.error('removeUser failed: ' + String(err));
    return { ok: false, error: String(err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

function resetPassword(email, password, actorEmail) {
  if (!email || !password) return { ok: false, error: 'Missing email or password' };
  if (String(password).length < 6) return { ok: false, error: 'Password must be at least 6 characters' };

  const needle = String(email).trim().toLowerCase();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET);
  const row = findUserRow(needle);
  if (row === -1) return { ok: false, error: 'User not found.' };

  const headers = getUserHeaders();
  const passCol = headers.indexOf('password') + 1;
  if (passCol < 1) return { ok: false, error: 'password column missing' };

  sheet.getRange(row, passCol).setValue(hashPassword(password));

  invalidateUserCaches(needle);
  logAudit(actorEmail || '', 'resetPassword', needle, 'Password changed');
  return { ok: true };
}

/* ============================================================
   VEHICLES
   ============================================================ */
function readVehicles() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = getHeaders();
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  const deletedCol = headers.indexOf('deletedAt');
  return rows.filter(function (row) {
    if (!row[0]) return false;
    if (deletedCol >= 0 && String(row[deletedCol] || '').trim()) return false;
    return true;
  }).map(function (row) {
    const obj = {};
    headers.forEach(function (h, i) { obj[h] = normalizeValue(row[i], h); });
    return obj;
  });
}

function readDeletedVehicles() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = getHeaders();
  const deletedCol = headers.indexOf('deletedAt');
  if (deletedCol < 0) return [];
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  return rows.filter(function (row) {
    return row[0] && String(row[deletedCol] || '').trim();
  }).map(function (row) {
    const obj = {};
    headers.forEach(function (h, i) {
      if (i === deletedCol) obj[h] = String(row[i] || '');
      else obj[h] = normalizeValue(row[i], h);
    });
    return obj;
  });
}

function normalizeValue(v, fieldName) {
  if (v === null || v === undefined) return '';
  if (fieldName === 'currentPmsTicket' || fieldName === 'PMS Number') {
    if (v instanceof Date) return '';
    return String(v).trim();
  }
  if (fieldName && NUMERIC_FIELDS.indexOf(fieldName) !== -1) {
    if (typeof v === 'number') return isNaN(v) ? '' : v;
    const str = String(v).trim();
    if (str === '') return '';
    const cleaned = str.replace(/[^\d.-]/g, '');
    if (cleaned === '' || cleaned === '-' || cleaned === '.' || cleaned === '-.') return '';
    if ((cleaned.match(/\./g) || []).length > 1) return '';
    if ((cleaned.match(/-/g) || []).length > 1) return '';
    if (cleaned.indexOf('-') > 0) return '';
    const num = Number(cleaned);
    if (isNaN(num)) return '';
    return num;
  }
  if (v === '') return '';
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const str = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  if (/[-/]/.test(str)) {
    const parsed = new Date(str);
    if (!isNaN(parsed.getTime())) return Utilities.formatDate(parsed, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return str;
}

function findVehicleRow(id) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return -1;
  const ids = sheet.getRange(3, 1, lastRow - 2, 1).getValues().map(function (r) { return String(r[0]).trim(); });
  const idx = ids.indexOf(String(id).trim());
  return idx === -1 ? -1 : idx + 3;
}

function vehicleToRow(vehicle, headers) {
  vehicle.pmStatus = computePmStatus(vehicle);
  return headers.map(function (h) {
    const v = vehicle[h];
    if (h === 'deletedAt') return v || '';
    if (h === 'currentPmsTicket') return String(v || '').trim();
    if (v === undefined || v === null) return '';
    if (NUMERIC_FIELDS.indexOf(h) !== -1) {
      if (v === '') return '';
      const num = Number(String(v).replace(/[^\d.-]/g, ''));
      return isNaN(num) ? '' : num;
    }
    if (h === 'vin') return normalizeVin(v);
    if (h === 'plate') return normalizePlate(v);
    return v;
  });
}

function findConflict(vehicle, excludeRowIndex) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return null;
  const headers = getHeaders();
  const vinCol = headers.indexOf('vin') + 1;
  const plateCol = headers.indexOf('plate') + 1;
  const idCol = headers.indexOf('id') + 1;
  if (vinCol < 1) return null;

  const numRows = lastRow - 2;
  const vinValues = vinCol > 0 ? sheet.getRange(3, vinCol, numRows, 1).getValues() : [];
  const plateValues = plateCol > 0 ? sheet.getRange(3, plateCol, numRows, 1).getValues() : [];
  const idValues = idCol > 0 ? sheet.getRange(3, idCol, numRows, 1).getValues() : [];

  const targetVin = normalizeVin(vehicle.vin);
  const targetPlate = normalizePlate(vehicle.plate);

  for (let i = 0; i < numRows; i++) {
    const rowIndex = i + 3;
    if (excludeRowIndex && rowIndex === excludeRowIndex) continue;

    const rowVin = normalizeVin(vinValues[i] ? vinValues[i][0] : '');
    const rowPlate = normalizePlate(plateValues[i] ? plateValues[i][0] : '');
    const rowId = String(idValues[i] ? idValues[i][0] : '').trim();

    if (targetVin && rowVin && rowVin === targetVin) {
      return { field: 'vin', conflictId: rowId, conflictPlate: rowPlate };
    }
    if (targetPlate && rowPlate && rowPlate === targetPlate) {
      return { field: 'plate', conflictId: rowId, conflictPlate: rowPlate };
    }
  }
  return null;
}

function addVehicle(vehicle) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!vehicle) return { ok: false, error: 'Missing vehicle' };

    const vinErr = validateVin(vehicle.vin);
    if (vinErr) return { ok: false, error: vinErr, field: 'vin' };
    const plateErr = validatePlate(vehicle.plate);
    if (plateErr) return { ok: false, error: plateErr, field: 'plate' };

    vehicle.vin = normalizeVin(vehicle.vin);
    vehicle.plate = normalizePlate(vehicle.plate);

    if (!vehicle.id) {
      vehicle.id = vehicle.plate ? vehicle.plate : ('veh-' + Utilities.getUuid());
    }

    const conflict = findConflict(vehicle, null);
    if (conflict) {
      const label = conflict.conflictPlate ? ' (' + conflict.conflictPlate + ')' : '';
      if (conflict.field === 'vin') {
        return { ok: false, error: 'This VIN is already used by another vehicle' + label + '.', field: 'vin' };
      }
      return { ok: false, error: 'This plate is already used by another vehicle' + label + '.', field: 'plate' };
    }

    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
    const headers = getHeaders();

    if (findVehicleRow(vehicle.id) !== -1) return updateVehicle(vehicle);

    vehicle.currentPmsTicket = '';
    const newRow = sheet.getLastRow() + 1;
    sheet.appendRow(vehicleToRow(vehicle, headers));

    const pmsIdx = requirePmsColumn(headers, 'addVehicle');
    sheet.getRange(newRow, pmsIdx + 1).setNumberFormat('@');

    logAudit(
      vehicle._actorEmail || '',
      'add',
      (vehicle.model || '') + (vehicle.plate ? ' · ' + vehicle.plate : ''),
      'VIN ' + (vehicle.vin || '')
    );
    return { ok: true, mode: 'added', id: vehicle.id };
  } finally {
    lock.releaseLock();
  }
}

function updateVehicle(vehicle) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!vehicle) return { ok: false, error: 'Missing vehicle' };
    if (!vehicle.id) return { ok: false, error: 'Missing vehicle.id' };

    const vinErr = validateVin(vehicle.vin);
    if (vinErr) return { ok: false, error: vinErr, field: 'vin' };
    const plateErr = validatePlate(vehicle.plate);
    if (plateErr) return { ok: false, error: plateErr, field: 'plate' };

    vehicle.vin = normalizeVin(vehicle.vin);
    vehicle.plate = normalizePlate(vehicle.plate);

    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
    const headers = getHeaders();
    const row = findVehicleRow(vehicle.id);
    if (row === -1) return { ok: false, error: 'Vehicle not found: ' + vehicle.id };

    const conflict = findConflict(vehicle, row);
    if (conflict) {
      const label = conflict.conflictPlate ? ' (' + conflict.conflictPlate + ')' : '';
      if (conflict.field === 'vin') {
        return { ok: false, error: 'This VIN is already used by another vehicle' + label + '.', field: 'vin' };
      }
      return { ok: false, error: 'This plate is already used by another vehicle' + label + '.', field: 'plate' };
    }

    const pmsIdx = requirePmsColumn(headers, 'updateVehicle');
    sheet.getRange(row, pmsIdx + 1).setNumberFormat('@');

    const oldRow = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
    const before = {};
    headers.forEach(function (h, i) { before[h] = oldRow[i]; });

    if (!vehicle.currentPmsTicket && before.currentPmsTicket) {
      vehicle.currentPmsTicket = String(before.currentPmsTicket).trim();
    }

    sheet.getRange(row, 1, 1, headers.length).setValues([vehicleToRow(vehicle, headers)]);
    clearPmsIfOutOfService(row, vehicle, headers, sheet);

    logAudit(
      vehicle._actorEmail || '',
      'update',
      (vehicle.model || '') + (vehicle.plate ? ' · ' + vehicle.plate : ''),
      diffVehicles(before, vehicle)
    );
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function deleteVehicle(id, actorEmail) {
  if (!id) return { ok: false, error: 'Missing id' };
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const headers = getHeaders();
  const deletedCol = headers.indexOf('deletedAt');
  if (deletedCol < 0) return { ok: false, error: 'deletedAt column missing from Vehicles sheet.' };
  const row = findVehicleRow(id);
  if (row === -1) return { ok: false, error: 'Vehicle not found: ' + id };

  const rowData = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  const vObj = {};
  headers.forEach(function (h, i) { vObj[h] = rowData[i]; });

  const cell = sheet.getRange(row, deletedCol + 1);
  cell.setNumberFormat('@');
  cell.setValue(formatFriendlyDateTime(new Date()));

  logAudit(
    actorEmail || '',
    'delete',
    (vObj.model || '') + (vObj.plate ? ' · ' + vObj.plate : ''),
    'Moved to Trash · VIN ' + (vObj.vin || '')
  );
  return { ok: true };
}

function restoreVehicle(id, actorEmail) {
  if (!id) return { ok: false, error: 'Missing id' };
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  const headers = getHeaders();
  const deletedCol = headers.indexOf('deletedAt');
  if (deletedCol < 0) return { ok: false, error: 'deletedAt column missing.' };
  const row = findVehicleRow(id);
  if (row === -1) return { ok: false, error: 'Vehicle not found: ' + id };

  const rowData = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  const vObj = {};
  headers.forEach(function (h, i) { vObj[h] = rowData[i]; });

  const cell = sheet.getRange(row, deletedCol + 1);
  cell.setNumberFormat('@');
  cell.clearContent();

  logAudit(
    actorEmail || '',
    'restore',
    (vObj.model || '') + (vObj.plate ? ' · ' + vObj.plate : ''),
    'Restored from Trash'
  );
  return { ok: true };
}

/* ============================================================
   SERVICE LOG
   ============================================================ */
const SERVICE_LOG_HEADERS = [
  'Date', 'PMS Number', 'Vehicle ID', 'VIN', 'Plate', 'Model', 'Customer',
  'Milestone', 'Odometer', 'Completed By','Mechanic','Notes',
  'Front & Rear Brakes', 'Tire Pressure', 'Tire wear & tear', 'All lights',
  'Control Cables', 'Front & Rear Wheel bearing', 'Battery', 'Front Fork Play',
  'Nuts & bolts', 'Battery charger', 'Battery swapping', 'Front & Rear Suspension',
  'Check for cut & burning wire harness', 'Change oil of side motor',
  'Check movements of Throttle', 'Check all electrical switches',
  'Check speedometer function'
];
const SERVICE_LOG_TASK_ORDER = SERVICE_LOG_HEADERS.slice(11);

function actionCodeToLabel(code) {
  return {
    'I': 'Inspect', 'C': 'Clean', 'R': 'Replace', 'A': 'Adjust',
    'L': 'Lubricate', 'T': 'Tighten', 'CC': 'Check Charge & Connections',
    'I/R': 'Inspect & Replace if Needed'
  }[code] || code;
}

function ensureServiceLogSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SERVICE_LOG_SHEET);
  if (!sheet) sheet = ss.insertSheet(SERVICE_LOG_SHEET);

  const lastCol = sheet.getLastColumn();
  const firstRow = lastCol > 0 ? sheet.getRange(1, 1, 1, lastCol).getValues()[0] : [];
  const hasHeaders = firstRow.some(function (cell) { return String(cell).trim() !== ''; });

  if (!hasHeaders) {
    sheet.getRange(1, 1, 1, SERVICE_LOG_HEADERS.length).setValues([SERVICE_LOG_HEADERS]);
    sheet.getRange(1, 1, 1, SERVICE_LOG_HEADERS.length)
      .setBackground('#0f141e').setFontColor('#ffffff')
      .setFontWeight('bold').setFontSize(10)
      .setHorizontalAlignment('center');
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(1, 160);
    sheet.setColumnWidth(2, 110);
    sheet.setColumnWidth(3, 140);
    sheet.setColumnWidth(4, 180);
    sheet.setColumnWidth(5, 90);
    sheet.setColumnWidth(6, 100);
    sheet.setColumnWidth(7, 180);
    sheet.setColumnWidth(8, 130);
    sheet.setColumnWidth(9, 100);
    sheet.setColumnWidth(10, 200);
    sheet.setColumnWidth(11, 260);
    for (let c = 12; c <= SERVICE_LOG_HEADERS.length; c++) sheet.setColumnWidth(c, 160);
    sheet.getRange(3, 2, sheet.getMaxRows() - 2, 1).setNumberFormat('@');
  }
  return sheet;
}

function buildTaskCellValues(tasksCompleted, taskNotes, checklistActionMap) {
  const taskSet = new Set(Array.isArray(tasksCompleted) ? tasksCompleted : []);
  const notes = (taskNotes && typeof taskNotes === 'object') ? taskNotes : {};
  const actions = (checklistActionMap && typeof checklistActionMap === 'object') ? checklistActionMap : {};

  return SERVICE_LOG_TASK_ORDER.map(function (taskName) {
    const actionCode = actions[taskName] || null;
    const isDone = taskSet.has(taskName);
    const hasAction = !!actionCode;
    const note = notes[taskName];
    if (!hasAction && !isDone && !note) return '';

    const label = actionCode ? actionCodeToLabel(actionCode) : '';
    const mark = isDone ? '✓' : (hasAction ? '✗' : '');
    let cell = [mark, label].filter(Boolean).join(' ').trim();
    if (note) cell = cell ? cell + ' — ' + note : note;
    return cell;
  });
}

function validateMilestoneForVehicle(vehicleId, milestone) {
  if (!vehicleId || !milestone) return 'Missing vehicleId or milestone.';
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  if (!sheet) return 'Vehicles sheet not found.';
  const headers = getHeaders();
  const idCol = headers.indexOf('id');
  const nextCol = headers.indexOf('nextMilestone');
  const lastCol = headers.indexOf('lastService');
  if (idCol < 0 || nextCol < 0) return 'Required columns missing.';
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return 'Vehicle not found.';
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  const needle = String(vehicleId).trim();
  const norm = s => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][idCol] || '').trim() === needle) {
      const currentNext = String(rows[i][nextCol] || '').trim();
      const currentLast = lastCol >= 0 ? String(rows[i][lastCol] || '').trim() : '';
      if (norm(currentNext) && norm(currentNext) !== norm(milestone) && norm(currentLast) !== norm(milestone)) {
        return 'Milestone "' + milestone + '" does not match the vehicle\'s current next milestone ("' + currentNext + '").';
      }
      return null;
    }
  }
  return 'Vehicle not found: ' + vehicleId;
}

function handleAddServiceLog(body, actorEmail) {
  const entry = body.entry || {};
  if (!entry.vehicleId) return { ok: false, error: 'Missing entry.vehicleId' };
  if (!entry.milestone) return { ok: false, error: 'Missing entry.milestone' };

  const validationErr = validateMilestoneForVehicle(entry.vehicleId, entry.milestone);
  if (validationErr) {
    Logger.log('addServiceLog rejected: ' + validationErr);
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = ensureServiceLogSheet();
    const checklistActionMap = entry.checklistActions || {};
    const taskCells = buildTaskCellValues(entry.tasksCompleted, entry.taskNotes, checklistActionMap);

    let pmsNumber = String(entry.pmsNumber || '').trim();
    if (!pmsNumber) pmsNumber = lookupPmsNumberForVehicle(entry.vehicleId) || '';

    const row = [
      entry.completedAt ? new Date(entry.completedAt) : new Date(),
      pmsNumber,
      entry.vehicleId || '',
      normalizeVin(entry.vin),
      normalizePlate(entry.plate),
      entry.model || '',
      entry.customer || '',
      entry.milestone || '',
      (function () { const n = Number(entry.odometer); return isNaN(n) ? '' : n; })(),
      entry.completedBy || '',
      entry.mechanic || '',
      entry.notes || ''
    ].concat(taskCells);

    sheet.appendRow(row);

    const vSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
    const vHeaders = getHeaders();
    const vRow = findVehicleRow(entry.vehicleId);
    if (vRow !== -1) {
      const dateCol = vHeaders.indexOf('lastServiceDate') + 1;
      if (dateCol > 0) {
        const cell = vSheet.getRange(vRow, dateCol);
        cell.setNumberFormat('@');
        cell.setValue(formatFriendlyDateTime(entry.completedAt || new Date()));
      }
    }

    const lastRow = sheet.getLastRow();
    sheet.getRange(lastRow, 1).setNumberFormat('yyyy-mm-dd hh:mm');
    sheet.getRange(lastRow, 2).setNumberFormat('@');
    sheet.getRange(lastRow, 9).setNumberFormat('#,##0');

    logAudit(
      actorEmail || '',
      'complete',
      (pmsNumber || entry.vehicleId || '') + ' · ' + (entry.model || ''),
      (entry.milestone || '') + ' completed at ' + (Number(entry.odometer) || 0) + ' km'
    );

    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function lookupPmsNumberForVehicle(vehicleId) {
  if (!vehicleId) return '';
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VEHICLES_SHEET);
  if (!sheet) return '';
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return '';
  const headers = getHeaders();
  const idCol = headers.indexOf('id');
  const pmsCol = requirePmsColumn(headers, 'lookupPmsNumberForVehicle');
  if (idCol < 0) return '';

  const data = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  const needle = String(vehicleId).trim();
  for (let i = 0; i < data.length; i++) {
    const rowId = String(data[i][idCol] || '').trim();
    if (rowId === needle) return String(data[i][pmsCol] || '').trim();
  }
  return '';
}

function readServiceLog() {
  const sheet = ensureServiceLogSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = sheet.getRange(2, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();

  const dateIdx = headers.indexOf('Date');
  const odometerIdx = headers.indexOf('Odometer');
  const pmsIdx = headers.indexOf('PMS Number');

  return rows.filter(function (r) { return r[0]; }).map(function (r) {
    const entry = {
      pmsNumber: pmsIdx >= 0 ? String(r[pmsIdx] == null ? '' : r[pmsIdx]).trim() : '',
      vehicleId: String(r[headers.indexOf('Vehicle ID')] == null ? '' : r[headers.indexOf('Vehicle ID')]),
      vin: String(r[headers.indexOf('VIN')] == null ? '' : r[headers.indexOf('VIN')]),
      plate: String(r[headers.indexOf('Plate')] == null ? '' : r[headers.indexOf('Plate')]),
      model: String(r[headers.indexOf('Model')] == null ? '' : r[headers.indexOf('Model')]),
      customer: String(r[headers.indexOf('Customer')] == null ? '' : r[headers.indexOf('Customer')]),
      milestone: String(r[headers.indexOf('Milestone')] == null ? '' : r[headers.indexOf('Milestone')]),
      completedBy: String(r[headers.indexOf('Completed By')] == null ? '' : r[headers.indexOf('Completed By')]),
      mechanic: String(r[headers.indexOf('Mechanic')] == null ? '' : r[headers.indexOf('Mechanic')]),
      notes: String(r[headers.indexOf('Notes')] == null ? '' : r[headers.indexOf('Notes')]),
      tasksCompleted: [],
      taskNotes: {}
    };
    const rawDate = dateIdx >= 0 ? r[dateIdx] : '';
    entry.completedAt = rawDate instanceof Date ? rawDate.toISOString() : String(rawDate);
    const rawOdo = odometerIdx >= 0 ? r[odometerIdx] : '';
    entry.odometer = rawOdo === '' || rawOdo === null || rawOdo === undefined ? '' : (Number(rawOdo) || 0);

    SERVICE_LOG_TASK_ORDER.forEach(function (taskName) {
      const colIdx = headers.indexOf(taskName);
      if (colIdx < 0) return;
      const cell = String(r[colIdx] == null ? '' : r[colIdx]).trim();
      if (!cell) return;
      const isChecked = cell.indexOf('✓') === 0;
      const isCrossed = cell.indexOf('✗') === 0;
      if (isChecked) entry.tasksCompleted.push(taskName);
      const dashIdx = cell.indexOf(' — ');
      if (dashIdx >= 0) {
        const note = cell.slice(dashIdx + 3).trim();
        if (note) entry.taskNotes[taskName] = note;
      } else if (!isChecked && !isCrossed && !cell.match(/^(Inspect|Clean|Replace|Adjust|Lubricate|Tighten|Check Charge)/)) {
        entry.taskNotes[taskName] = cell;
      }
    });

    return entry;
  });
}

/* ============================================================
   HISTORY
   ============================================================ */
function ensureHistorySheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(HISTORY_SHEET);
  if (sheet) return sheet;
  sheet = ss.insertSheet(HISTORY_SHEET);
  const headers = ['date', 'total', 'overdue', 'dueSoon', 'complete'];
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  sheet.getRange(1, 1, 1, headers.length)
    .setBackground('#0f141e').setFontColor('#ffffff').setFontWeight('bold').setFontSize(10);
  sheet.setColumnWidth(1, 110);
  sheet.setColumnWidth(2, 80);
  sheet.setColumnWidth(3, 80);
  sheet.setColumnWidth(4, 80);
  sheet.setColumnWidth(5, 80);
  sheet.setFrozenRows(1);
  return sheet;
}

function todayKey() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function formatFriendlyDateTime(d) {
  const date = d instanceof Date ? d : new Date(d);
  if (isNaN(date.getTime())) return '';
  const tz = Session.getScriptTimeZone();
  const datePart = Utilities.formatDate(date, tz, 'MMM d, yyyy');
  const timePart = Utilities.formatDate(date, tz, 'h:mm a');
  return datePart + ' · ' + timePart;
}

function readHistory() {
  const sheet = ensureHistorySheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = sheet.getRange(2, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  return rows.filter(function (r) { return r[0]; }).map(function (r) {
    const obj = {};
    headers.forEach(function (h, i) {
      if (h === 'date') {
        const v = r[i];
        obj[h] = v instanceof Date
          ? Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd')
          : String(v).slice(0, 10);
      } else {
        obj[h] = Number(r[i]) || 0;
      }
    });
    return obj;
  });
}

function snapshotTodayIfNeeded() {
  const sheet = ensureHistorySheet();
  const today = todayKey();
  const lastRow = sheet.getLastRow();

  if (lastRow >= 3) {
    const dates = sheet.getRange(3, 1, lastRow - 2, 1).getValues();
    const hasToday = dates.some(function (r) {
      const v = r[0];
      const key = v instanceof Date
        ? Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd')
        : String(v).slice(0, 10);
      return key === today;
    });
    if (hasToday) return;
  }

  const vehicles = readVehicles();
  let total = 0, overdue = 0, dueSoon = 0, complete = 0;

  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (v.fleetStatus === 'Retired') continue;
    total++;

    const threshold = Number(v.threshold) || 0;
    const odometer = Number(v.odometer) || 0;
    const km = threshold - odometer;
    const completeFlag = isAllComplete(v.nextMilestone) || threshold === 0;

    if (completeFlag) { complete++; continue; }

    let days = null;
    if (v.dueDate) {
      const m = String(v.dueDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) {
        const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        const todayDate = new Date();
        todayDate.setHours(0, 0, 0, 0);
        days = Math.round((due - todayDate) / 86400000);
      }
    }

    const overdueFlag = (km < 0) || (days !== null && days < 0);
    if (overdueFlag) { overdue++; continue; }

    const dueSoonFlag = (days !== null && days >= 0 && days <= PMS_NEAR_DUE_DAYS) || km <= PMS_NEAR_DUE_KM;
    if (dueSoonFlag) dueSoon++;
  }

  sheet.appendRow([today, total, overdue, dueSoon, complete]);
  pruneHistory(sheet);
}

function pruneHistory(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return;
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - HISTORY_MAX_DAYS);
  cutoff.setHours(0, 0, 0, 0);

  const dates = sheet.getRange(3, 1, lastRow - 2, 1).getValues();
  const rowsToDelete = [];
  for (let i = 0; i < dates.length; i++) {
    const v = dates[i][0];
    const d = v instanceof Date ? v : new Date(String(v).slice(0, 10));
    if (!isNaN(d.getTime()) && d < cutoff) rowsToDelete.push(i + 2);
  }
  for (let i = rowsToDelete.length - 1; i >= 0; i--) {
    sheet.deleteRow(rowsToDelete[i]);
  }
}

/* ============================================================
   MAINTENANCE TRIGGER
   ============================================================ */
function runDailyMaintenance() {
  try { snapshotTodayIfNeeded(); } catch (e) { Logger.log('snapshot failed: ' + e); }
  try { assignMissingPmsNumbers(); } catch (e) { Logger.log('pms assignment failed: ' + e); }
}

function installMaintenanceTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runDailyMaintenance') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runDailyMaintenance').timeBased().everyHours(1).create();
  try { SpreadsheetApp.getUi().alert('Maintenance trigger installed (hourly).'); } catch (_) {
    Logger.log('Maintenance trigger installed.');
  }
}

/* ============================================================
   AUDIT LOG
   ============================================================ */
const AUDIT_LOG_HEADERS = ['Timestamp', 'Actor', 'Action', 'Target', 'Details'];

function ensureAuditLogSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(AUDIT_LOG_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(AUDIT_LOG_SHEET);

    sheet.getRange(1, 1, 1, AUDIT_LOG_HEADERS.length).merge().setValue('System Audit')
      .setBackground('#181a20').setFontColor('#ffffff').setFontWeight('bold').setHorizontalAlignment('center');

    sheet.getRange(2, 1, 1, AUDIT_LOG_HEADERS.length).setValues([AUDIT_LOG_HEADERS]);
    sheet.getRange(2, 1, 1, AUDIT_LOG_HEADERS.length)
      .setBackground('#0f141e').setFontColor('#ffffff')
      .setFontWeight('bold').setFontSize(10);

    sheet.setFrozenRows(2);
    sheet.setColumnWidth(1, 200);
    sheet.setColumnWidth(2, 220);
    sheet.setColumnWidth(3, 140);
    sheet.setColumnWidth(4, 260);
    sheet.setColumnWidth(5, 480);
  }
  return sheet;
}

function logAudit(actorEmail, action, target, details) {
  try {
    const sheet = ensureAuditLogSheet();
    const cell = sheet.getRange(sheet.getLastRow() + 1, 1, 1, 5);
    cell.setNumberFormat('@');
    cell.setValues([[
      formatFriendlyDateTime(new Date()),
      String(actorEmail || 'system@fleetline'),
      String(action || ''),
      String(target || ''),
      String(details || '')
    ]]);
    sheet.getRange(sheet.getLastRow(), 1).setNumberFormat('@');
  } catch (err) {
    Logger.log('Audit log failed: ' + err);
  }
}

function normalizeForDiff(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return '';
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + d;
  }
  const s = String(v).trim();
  if (s === '');

  const looksLikeDate =
    /^[A-Za-z]{3,}\s+\d{1,2},?\s+\d{4}/.test(s) ||
    /^[A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{4}/.test(s) ||
    /^\d{4}-\d{2}-\d{2}/.test(s) ||
    /^\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}/.test(s);
  if (looksLikeDate) {
    const parsed = new Date(s);
    if (!isNaN(parsed.getTime())) {
      const y = parsed.getFullYear();
      const m = String(parsed.getMonth() + 1).padStart(2, '0');
      const d = String(parsed.getDate()).padStart(2, '0');
      return y + '-' + m + '-' + d;
    }
  }
  if (/^\d+\.0+$/.test(s)) return s.replace(/\.0+$/, '');
  return s;
}

function diffVehicles(before, after) {
  if (!before) return 'new vehicle';
  const labelMap = {
    model: 'Model', color: 'Color', vin: 'VIN', plate: 'Plate', customer: 'Customer',
    rider: 'Rider', depot: 'Depot', saleDate: 'Sale date', odometer: 'Odometer',
    fleetStatus: 'Fleet status', lastService: 'Last service', nextMilestone: 'Next milestone',
    threshold: 'Threshold', dueDate: 'Due date', workStatus: 'Work status',
    scheduledDate: 'Scheduled date', actualOdo: 'Actual odo', notes: 'Notes'
  };
  const fields = ['model', 'color', 'vin', 'plate', 'customer', 'rider', 'depot',
    'saleDate', 'odometer', 'fleetStatus', 'lastService', 'nextMilestone', 'threshold',
    'dueDate', 'workStatus', 'scheduledDate', 'actualOdo', 'notes'];
  const parts = [];
  fields.forEach(function (f) {
    const a = normalizeForDiff(before[f]);
    const b = normalizeForDiff(after[f]);
    if (a !== b) {
      const shortA = a.length > 40 ? a.slice(0, 37) + '…' : a;
      const shortB = b.length > 40 ? b.slice(0, 37) + '…' : b;
      parts.push((labelMap[f] || f) + ': "' + (shortA || '—') + '" → "' + (shortB || '—') + '"');
    }
  });
  return parts.length === 0 ? 'no field changes' : parts.join('; ');
}

function readAuditLog(limit) {
  const sheet = ensureAuditLogSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return [];
  const headers = sheet.getRange(2, 1, 1, AUDIT_LOG_HEADERS.length).getValues()[0].map(String);
  const rows = sheet.getRange(3, 1, lastRow - 2, headers.length).getValues();
  const list = rows.filter(function (r) { return r[0]; }).map(function (r) {
    const obj = {};
    headers.forEach(function (h, i) { obj[h] = String(r[i] == null ? '' : r[i]); });
    return obj;
  });
  list.reverse();
  return list.slice(0, Number(limit) || 200);
}

/* ============================================================
   DAILY DUE-VEHICLE EMAIL
   ============================================================ */
function getFleetAlertRecipient() {
  const fromProp = PropertiesService.getScriptProperties().getProperty('FLEET_ALERT_RECIPIENT');
  return fromProp || PRIMARY_ADMIN_EMAIL;
}

function sendDailyDueEmail() {
  const vehicles = readVehicles();
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const overdue = [];
  const dueSoon = [];

  vehicles.forEach(function (v) {
    if (v.fleetStatus === 'Retired') return;
    const threshold = Number(v.threshold) || 0;
    const odometer = Number(v.odometer) || 0;
    const km = threshold - odometer;
    const completeFlag = isAllComplete(v.nextMilestone) || threshold === 0;
    if (completeFlag) return;

    let days = null;
    if (v.dueDate) {
      const m = String(v.dueDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) {
        const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        days = Math.round((due - today) / 86400000);
      }
    }
    const overdueFlag = (km < 0) || (days !== null && days < 0);
    const dueSoonFlag = !overdueFlag && ((days !== null && days >= 0 && days <= PMS_NEAR_DUE_DAYS) || km <= PMS_NEAR_DUE_KM);

    const row = {
      model: v.model,
      plate: v.plate || '—',
      vin: v.vin,
      customer: v.customer,
      milestone: v.nextMilestone,
      odometer: odometer,
      threshold: threshold,
      kmRemaining: km,
      daysRemaining: days,
      dueDate: v.dueDate,
      pmsNumber: v.currentPmsTicket || ''
    };
    if (overdueFlag) overdue.push(row);
    else if (dueSoonFlag) dueSoon.push(row);
  });

  if (overdue.length === 0 && dueSoon.length === 0) {
    Logger.log('No due or overdue vehicles — no email sent.');
    return;
  }

  const recipient = getFleetAlertRecipient();
  const subject = 'Fleetline · ' + overdue.length + ' overdue · ' + dueSoon.length + ' due soon';

  const renderTable = function (rows) {
    if (rows.length === 0) return '<p style="color:#777;font-style:italic;">None</p>';
    const headerRow = '<tr style="background:#f3f3f3;font-weight:bold;">' +
      '<th style="padding:6px 8px;text-align:left;">PMS</th>' +
      '<th style="padding:6px 8px;text-align:left;">Vehicle</th>' +
      '<th style="padding:6px 8px;text-align:left;">Plate</th>' +
      '<th style="padding:6px 8px;text-align:left;">Customer</th>' +
      '<th style="padding:6px 8px;text-align:left;">Milestone</th>' +
      '<th style="padding:6px 8px;text-align:right;">Odo</th>' +
      '<th style="padding:6px 8px;text-align:right;">Km left</th>' +
      '<th style="padding:6px 8px;text-align:right;">Days</th>' +
      '</tr>';
    const bodyRows = rows.map(function (r) {
      return '<tr>' +
        '<td style="padding:6px 8px;font-weight:bold;color:#f36b24;">' + (r.pmsNumber || '—') + '</td>' +
        '<td style="padding:6px 8px;">' + r.model + '</td>' +
        '<td style="padding:6px 8px;">' + r.plate + '</td>' +
        '<td style="padding:6px 8px;">' + r.customer + '</td>' +
        '<td style="padding:6px 8px;">' + r.milestone + '</td>' +
        '<td style="padding:6px 8px;text-align:right;">' + r.odometer.toLocaleString() + '</td>' +
        '<td style="padding:6px 8px;text-align:right;">' + r.kmRemaining.toLocaleString() + '</td>' +
        '<td style="padding:6px 8px;text-align:right;">' + (r.daysRemaining === null ? '—' : r.daysRemaining) + '</td>' +
        '</tr>';
    }).join('');
    return '<table style="border-collapse:collapse;width:100%;font-family:sans-serif;font-size:13px;border:1px solid #ddd;">' +
      headerRow + bodyRows + '</table>';
  };

  const html = '<div style="font-family:sans-serif;max-width:720px;">' +
    '<h2 style="color:#222326;margin-bottom:4px;">Fleetline · Daily Service Summary</h2>' +
    '<p style="color:#777;margin-top:0;font-size:13px;">' + new Date().toLocaleString('en-US') + '</p>' +
    '<h3 style="color:#ef4545;margin-bottom:6px;">Overdue (' + overdue.length + ')</h3>' + renderTable(overdue) +
    '<h3 style="color:#f36b24;margin-top:24px;margin-bottom:6px;">Due soon (' + dueSoon.length + ')</h3>' + renderTable(dueSoon) +
    '<p style="color:#999;font-size:11px;margin-top:32px;border-top:1px solid #eee;padding-top:12px;">' +
    'Fleetline · E88 Ventures, Inc. × NRD</p></div>';

  MailApp.sendEmail({ to: recipient, subject: subject, htmlBody: html });
  Logger.log('Sent summary to ' + recipient + ': ' + overdue.length + ' overdue, ' + dueSoon.length + ' due soon.');
}

function installDailyDueEmailTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sendDailyDueEmail') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('sendDailyDueEmail').timeBased().everyDays(1).atHour(7).create();
  try {
    SpreadsheetApp.getUi().alert('Daily due-vehicle email installed.\n\nIt will send at 7 AM in the script timezone.');
  } catch (_) {
    Logger.log('Daily due-vehicle email trigger installed.');
  }
}

/* ============================================================
   PHILIPPINE HOLIDAYS · LIVE FETCH + CACHE + FALLBACK + ASEAN NCR
   ============================================================ */
function getPhilippineHolidays(yearParam) {
  const year = Number(yearParam) || new Date().getFullYear();
  const cacheKey = 'ph_holidays_v2_' + year;
  const cache = CacheService.getScriptCache();

  // 1. Cache hit (defensive)
  let cached = null;
  try { cached = cache.get(cacheKey); } catch (e) { /* ignore */ }
  if (cached) {
    try { return { ok: true, source: 'cache', year: year, holidays: JSON.parse(cached) }; }
    catch (e) { /* fall through */ }
  }

  // 2. Live fetch
  let normalized = null;
  try {
    const url = 'https://philippineholidayapi.onrender.com/holiday/' + year;
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() === 200) {
      const raw = JSON.parse(res.getContentText());
      normalized = normalizeHolidayApiResponse(raw, year);
    } else {
      Logger.log('Holiday API returned ' + res.getResponseCode());
    }
  } catch (err) {
    Logger.log('Holiday API fetch failed: ' + err);
  }

  // 3. Fallback if live fetch failed
  if (!normalized) {
    normalized = buildFallbackHolidays(year);
  }

  // 4. Merge in known local proclamations that public APIs miss.
  //    The Manila ASEAN Summit (Nov 16–18, 2026) is NCR-only, so it is
  //    tagged with a region. The frontend can filter by depot/customer.
  mergeLocalProclamations(normalized, year);

  try { cache.put(cacheKey, JSON.stringify(normalized), 21600); } catch (e) { /* ignore */ }
  return { ok: true, source: 'live', year: year, holidays: normalized };
}

/**
 * Merge hand-maintained local proclamations that the community API does not
 * reliably include. Currently:
 *   - 49th ASEAN Summit, Metro Manila, Nov 16–18 2026 (Proclamation 1447)
 * Add more entries here as new proclamations are issued.
 */
function mergeLocalProclamations(out, year) {
  if (year === 2026) {
    const aseanNCR = [
      '2026-11-16',
      '2026-11-17',
      '2026-11-18'
    ];
    aseanNCR.forEach(function (dateStr) {
      const existing = out[dateStr];
      // Don't overwrite a more important nationwide holiday if one coincides.
      if (existing && existing.type === 'regular') return;
      out[dateStr] = {
        name: 'ASEAN Summit (NCR)',
        type: 'special-local',
        region: 'NCR',
        source: 'Proclamation No. 1447'
      };
    });
  }
}

function normalizeHolidayApiResponse(raw, year) {
  const out = {};
  const list = Array.isArray(raw) ? raw
    : (Array.isArray(raw.data) ? raw.data : (Array.isArray(raw.holidays) ? raw.holidays : []));

  const rank = { 'regular': 3, 'special-working': 2, 'special': 1, 'special-local': 0 };

  list.forEach(function (item) {
    const dateStr = String(item.date || item.Date || item.holiday_date || '').slice(0, 10);
    const name = String(
      item.name || item.Name || item.holiday_name ||
      item.holiday || item.Holiday || item.description || ''
    ).trim();
    const typeRaw = String(
      item.type || item.Type || item.holiday_type || item.HolidayType || 'special'
    ).toLowerCase();
    if (!dateStr || !name) return;

    let type = 'special';
    if (typeRaw.indexOf('regular') !== -1 && typeRaw.indexOf('special') === -1) type = 'regular';
    else if (typeRaw.indexOf('working') !== -1) type = 'special-working';
    else if (typeRaw.indexOf('non') !== -1 || typeRaw.indexOf('special') !== -1) type = 'special';

    if (out[dateStr]) {
      const prev = out[dateStr];
      const merged = [prev.name, name].filter(function (v, i, a) { return v && a.indexOf(v) === i; }).join(' / ');
      const bestType = (rank[type] || 0) > (rank[prev.type] || 0) ? type : prev.type;
      out[dateStr] = { name: merged, type: bestType };
    } else {
      out[dateStr] = { name: name, type: type };
    }
  });
  return out;
}

function buildFallbackHolidays(year) {
  const out = {};
  const fixed = {
    '01-01': { name: "New Year's Day", type: 'regular' },
    '02-25': { name: 'EDSA People Power Revolution Anniversary', type: 'special-working' },
    '04-09': { name: 'Araw ng Kagitingan', type: 'regular' },
    '05-01': { name: 'Labor Day', type: 'regular' },
    '06-12': { name: 'Independence Day', type: 'regular' },
    '08-21': { name: 'Ninoy Aquino Day', type: 'special' },
    '11-01': { name: "All Saints' Day", type: 'special' },
    '11-02': { name: "All Souls' Day", type: 'special' },
    '11-30': { name: 'Bonifacio Day', type: 'regular' },
    '12-08': { name: 'Feast of the Immaculate Conception', type: 'special' },
    '12-24': { name: 'Christmas Eve', type: 'special' },
    '12-25': { name: 'Christmas Day', type: 'regular' },
    '12-30': { name: 'Rizal Day', type: 'regular' },
    '12-31': { name: 'Last Day of the Year', type: 'special' }
  };
  Object.keys(fixed).forEach(function (k) {
    const parts = k.split('-');
    const m = Number(parts[0]);
    const d = Number(parts[1]);
    out[year + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0')] = fixed[k];
  });

  // Easter-based (Meeus algorithm)
  const easter = (function (y) {
    const a = y % 19, b = Math.floor(y / 100), c = y % 100;
    const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4), k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const mo = Math.floor((h + l - 7 * m + 114) / 31);
    const da = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(y, mo - 1, da);
  })(year);

  const iso = function (dt) {
    return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
  };

  const maundy = new Date(easter); maundy.setDate(easter.getDate() - 3);
  const goodFri = new Date(easter); goodFri.setDate(easter.getDate() - 2);
  const blackSat = new Date(easter); blackSat.setDate(easter.getDate() - 1);
  out[iso(maundy)] = { name: 'Maundy Thursday', type: 'regular' };
  out[iso(goodFri)] = { name: 'Good Friday', type: 'regular' };
  out[iso(blackSat)] = { name: 'Black Saturday', type: 'special' };

  const lastMon = new Date(year, 7, 31);
  while (lastMon.getDay() !== 1) lastMon.setDate(lastMon.getDate() - 1);
  out[iso(lastMon)] = { name: 'National Heroes Day', type: 'regular' };

  const CNY = {
    2025: '2025-01-29',
    2026: '2026-02-17',
    2027: '2027-02-06',
    2028: '2028-01-26',
    2029: '2029-02-13',
    2030: '2030-02-03'
  };
  if (CNY[year]) out[CNY[year]] = { name: 'Chinese New Year', type: 'special' };

  return out;
}

/* ============================================================
   RESPONSE
   ============================================================ */
function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
