/**
 * Spark (Free Plan) background push reminder dispatcher.
 * Uses only Node built-ins (crypto + fetch) with Google OAuth2 Service Account JWT,
 * Firestore REST API, and FCM HTTP v1 API — no Blaze / Cloud Functions required.
 */

const crypto = require('crypto');

const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function parseServiceAccount(rawJson) {
  if (!rawJson || !String(rawJson).trim()) {
    throw new Error('Missing FIREBASE_SERVICE_ACCOUNT JSON.');
  }
  const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  if (!parsed?.project_id || !parsed?.client_email || !parsed?.private_key) {
    throw new Error('Invalid service account JSON: project_id, client_email, and private_key are required.');
  }
  return parsed;
}

function fromFirestoreValue(val) {
  if (!val || typeof val !== 'object') return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('stringValue' in val) return String(val.stringValue);
  if ('timestampValue' in val) return String(val.timestampValue);
  if ('arrayValue' in val) {
    const arr = val.arrayValue?.values || [];
    return arr.map(fromFirestoreValue);
  }
  if ('mapValue' in val) {
    const out = {};
    const fields = val.mapValue?.fields || {};
    Object.entries(fields).forEach(([k, v]) => {
      out[k] = fromFirestoreValue(v);
    });
    return out;
  }
  return undefined;
}

function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    Object.entries(val).forEach(([k, v]) => {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    });
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function getLocalClockForZone(timeZone, now = new Date()) {
  const safeZone = timeZone || 'UTC';
  try {
    const dateFmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: safeZone, year: 'numeric', month: '2-digit', day: '2-digit'
    });
    const weekdayFmt = new Intl.DateTimeFormat('en-US', {
      timeZone: safeZone, weekday: 'long'
    });
    const timeFmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: safeZone, hour: '2-digit', minute: '2-digit', hour12: false
    });
    const dateStr = dateFmt.format(now);
    const dayName = weekdayFmt.format(now);
    const [hh, mm] = timeFmt.format(now).split(':').map(Number);
    return { dateStr, dayName, nowMinutes: (hh || 0) * 60 + (mm || 0) };
  } catch {
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    return {
      dateStr: now.toISOString().slice(0, 10),
      dayName: days[now.getUTCDay()],
      nowMinutes: now.getUTCHours() * 60 + now.getUTCMinutes()
    };
  }
}

function buildSlotsForDate(data, dateStr, dayName) {
  const swaps = (data.dayOrderSwaps && typeof data.dayOrderSwaps === 'object') ? data.dayOrderSwaps : {};
  const extrasMap = (data.extraClasses && typeof data.extraClasses === 'object') ? data.extraClasses : {};
  const extras = Array.isArray(extrasMap[dateStr]) ? extrasMap[dateStr] : [];
  const swappedDay = swaps[dateStr] || '';
  if (dayName === 'Sunday' && !swappedDay && !extras.length) return [];

  const effectiveDay = swappedDay || dayName;
  const baseSlots = (data.weeklySlots && Array.isArray(data.weeklySlots[effectiveDay]))
    ? data.weeklySlots[effectiveDay]
    : [];
  return [...baseSlots, ...extras].filter(s => s && s.start);
}

function collectDueNotifications(data, clock) {
  const token = data?.token;
  const prefs = data?.prefs || {};
  if (!token || (!prefs.preClass && !prefs.endOfDay)) {
    return { notificationsToSend: [], prunedSent: {} };
  }

  const { dateStr, dayName, nowMinutes } = clock;
  if (data.stoppedDate && dateStr >= data.stoppedDate) {
    return { notificationsToSend: [], prunedSent: {} };
  }
  if (Array.isArray(data.holidays) && data.holidays.includes(dateStr)) {
    return { notificationsToSend: [], prunedSent: {} };
  }

  const existingSent = (data.sentKeys && typeof data.sentKeys === 'object') ? data.sentKeys : {};
  const prunedSent = {};
  Object.entries(existingSent).forEach(([k, v]) => {
    if (k.startsWith(dateStr)) prunedSent[k] = Boolean(v);
  });

  const slots = buildSlotsForDate(data, dateStr, dayName);
  const notificationsToSend = [];

  if (prefs.preClass) {
    slots.forEach(slot => {
      const [sh, sm] = String(slot.start).split(':').map(Number);
      if (Number.isNaN(sh) || Number.isNaN(sm)) return;
      const startMins = sh * 60 + sm;
      const diff = startMins - nowMinutes;
      const key = `${dateStr}_pre_${slot.courseName || 'cls'}_${slot.start}`;
      // 15-min window absorbs GitHub Actions cron jitter without missing 10-min pre-class alerts.
      if (diff > 0 && diff <= 15 && !prunedSent[key]) {
        const meta = [slot.room, slot.professor].filter(Boolean).join(' · ');
        notificationsToSend.push({
          key,
          title: `Class in ${diff} min: ${slot.courseName || 'Class'}`,
          body: `${slot.start}${meta ? ` · ${meta}` : ''}`
        });
      }
    });
  }

  if (prefs.endOfDay && nowMinutes >= 17 * 60 && nowMinutes < 18 * 60) {
    const eodKey = `${dateStr}_eod_daily`;
    if (slots.length > 0 && !prunedSent[eodKey]) {
      notificationsToSend.push({
        key: eodKey,
        title: "Check Today's Attendance",
        body: 'Open Attendance Tracker to review any unmarked classes before they finalize absent.'
      });
    }
  }

  return { notificationsToSend, prunedSent };
}

async function createGoogleAccessToken(sa, fetchImpl = fetch) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(JSON.stringify({
    iss: sa.client_email,
    scope: `${FIRESTORE_SCOPE} ${FCM_SCOPE}`,
    aud: 'https://oauth2.googleapis.com/token',
    iat: nowSec,
    exp: nowSec + 3600
  }));
  const unsigned = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  const signature = base64UrlEncode(signer.sign(sa.private_key));
  const assertion = `${unsigned}.${signature}`;

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion
  }).toString();

  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });
  const json = await res.json();
  if (!res.ok || !json.access_token) {
    throw new Error(`OAuth token exchange failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json.access_token;
}

function isPermanentFcmTokenError(status, errJson) {
  if (status === 404) return true;
  const details = errJson?.error?.details;
  if (Array.isArray(details) && details.some(d => d?.errorCode === 'UNREGISTERED')) return true;
  const msg = String(errJson?.error?.message || '').toLowerCase();
  return msg.includes('not a valid fcm registration token') || msg.includes('requested entity was not found');
}

async function runReminderPass({ serviceAccount, fetchImpl = fetch, now = new Date(), logger = console }) {
  const sa = parseServiceAccount(serviceAccount);
  const accessToken = await createGoogleAccessToken(sa, fetchImpl);
  const projectId = sa.project_id;
  const authHeaders = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json'
  };

  const queryRes = await fetchImpl(
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:runQuery`,
    {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'push_devices', allDescendants: true }]
        }
      })
    }
  );
  const rows = await queryRes.json();
  if (!queryRes.ok) {
    throw new Error(`Firestore query failed (${queryRes.status}): ${JSON.stringify(rows)}`);
  }

  let devicesScanned = 0;
  let sentCount = 0;
  let deletedCount = 0;

  for (const row of Array.isArray(rows) ? rows : []) {
    const doc = row?.document;
    if (!doc?.name || !doc?.fields) continue;
    devicesScanned += 1;

    const data = fromFirestoreValue({ mapValue: { fields: doc.fields } }) || {};
    const clock = getLocalClockForZone(data.timeZone, now);
    const { notificationsToSend, prunedSent } = collectDueNotifications(data, clock);
    if (!notificationsToSend.length) continue;

    let updated = false;
    let deleted = false;

    for (const item of notificationsToSend) {
      const fcmRes = await fetchImpl(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            message: {
              token: data.token,
              notification: { title: item.title, body: item.body },
              webpush: {
                notification: { icon: './icon-192.png', badge: './icon-192.png' },
                fcmOptions: { link: './' }
              }
            }
          })
        }
      );

      if (fcmRes.ok) {
        prunedSent[item.key] = true;
        updated = true;
        sentCount += 1;
      } else {
        const errJson = await fcmRes.json().catch(() => ({}));
        if (isPermanentFcmTokenError(fcmRes.status, errJson)) {
          await fetchImpl(`https://firestore.googleapis.com/v1/${doc.name}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${accessToken}` }
          }).catch(() => {});
          deletedCount += 1;
          deleted = true;
          break;
        }
        logger.warn(`FCM send warning (${fcmRes.status}):`, JSON.stringify(errJson));
      }
    }

    if (updated && !deleted) {
      await fetchImpl(
        `https://firestore.googleapis.com/v1/${doc.name}?updateMask.fieldPaths=sentKeys&updateMask.fieldPaths=updatedAt`,
        {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({
            fields: {
              sentKeys: toFirestoreValue(prunedSent),
              updatedAt: { timestampValue: now.toISOString() }
            }
          })
        }
      ).catch(() => {});
    }
  }

  return { devicesScanned, sentCount, deletedCount };
}

async function main() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT || '';
  if (!raw.trim()) {
    console.log('FIREBASE_SERVICE_ACCOUNT secret not configured; skipping free push reminder pass.');
    return;
  }
  const result = await runReminderPass({ serviceAccount: raw });
  console.log(`Push reminder pass complete: scanned=${result.devicesScanned}, sent=${result.sentCount}, deleted=${result.deletedCount}`);
}

if (require.main === module) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  base64UrlEncode,
  parseServiceAccount,
  fromFirestoreValue,
  toFirestoreValue,
  getLocalClockForZone,
  buildSlotsForDate,
  collectDueNotifications,
  createGoogleAccessToken,
  isPermanentFcmTokenError,
  runReminderPass
};
