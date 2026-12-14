/**
 * Attendance Tracker — Zero-Cost Timetable AI Proxy (Cloudflare Worker)
 * - Runs on Cloudflare Workers Free Plan (100k req/day)
 * - Holds owner GEMINI_API_KEY secret safely off the client (no BYOK)
 * - Verifies Firebase Auth ID tokens via Google JWKS + Web Crypto RS256
 * - Accepts timetable image (JPEG/PNG/WebP), PDF, or pasted text
 * - Returns strictly normalized JSON matching Attendance Tracker's course/schedule schema
 */

const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const MAX_BODY_BYTES = 6 * 1024 * 1024; // ~6 MB JSON (fits ~4 MB base64 image/PDF)
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const VALID_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const DAY_ALIASES = {
  mon: 'Monday', monday: 'Monday',
  tue: 'Tuesday', tues: 'Tuesday', tuesday: 'Tuesday',
  wed: 'Wednesday', weds: 'Wednesday', wednesday: 'Wednesday',
  thu: 'Thursday', thur: 'Thursday', thurs: 'Thursday', thursday: 'Thursday',
  fri: 'Friday', friday: 'Friday',
  sat: 'Saturday', saturday: 'Saturday',
  sun: 'Sunday', sunday: 'Sunday'
};

function isLocalOrigin(origin) {
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(String(origin || ''));
}

function getCorsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const allowOrigin = (allowed.includes(origin) || isLocalOrigin(origin))
    ? origin
    : (allowed[0] || 'https://coder-2419.github.io');
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Vary': 'Origin'
  };
}

function jsonResponse(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...cors }
  });
}

function base64UrlToUint8Array(b64u) {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64u.length % 4)) % 4);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function verifyFirebaseIdToken(token, projectId) {
  const pid = String(projectId || 'attendance-tracker-2fe63').trim();
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed token');
  const [hdrB64, payB64, sigB64] = parts;
  const header = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(hdrB64)));
  const payload = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(payB64)));

  if (header.alg !== 'RS256' || !header.kid) throw new Error('Invalid token header');
  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.aud !== pid) throw new Error(`Token audience mismatch (got ${payload.aud})`);
  if (payload.iss !== `https://securetoken.google.com/${pid}`) {
    throw new Error(`Token issuer mismatch (got ${payload.iss})`);
  }
  if (!payload.sub || (payload.exp || 0) <= nowSec) throw new Error('Token expired');

  const jwksRes = await fetch(JWKS_URL, { cf: { cacheTtl: 3600, cacheEverything: true } });
  if (!jwksRes.ok) throw new Error('Failed to fetch Firebase JWKS');
  const jwks = await jwksRes.json();
  const jwk = (jwks.keys || []).find(k => k.kid === header.kid);
  if (!jwk) throw new Error('Signing key not found');

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    base64UrlToUint8Array(sigB64),
    new TextEncoder().encode(`${hdrB64}.${payB64}`)
  );
  if (!valid) throw new Error('Invalid signature');
  return payload;
}

function parseJsonFromModel(raw) {
  const cleaned = String(raw || '').trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  const startObj = cleaned.indexOf('{');
  const endObj = cleaned.lastIndexOf('}');
  const slice = startObj >= 0 && endObj > startObj ? cleaned.slice(startObj, endObj + 1) : cleaned;
  return JSON.parse(slice);
}

function normalizeTime(value) {
  const s = String(value || '').trim().toUpperCase();
  if (!s) return null;

  // Match HH:MM with optional AM/PM or dots (e.g., 9.30 AM, 14:00, 09:05)
  const m = s.match(/^(\d{1,2})\s*[:.]\s*(\d{2})\s*(AM|PM)?$/);
  if (!m) return null;
  let hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  const meridiem = m[3] || '';
  if (mm < 0 || mm > 59) return null;

  if (meridiem === 'PM' && hh >= 1 && hh <= 11) hh += 12;
  else if (meridiem === 'AM' && hh === 12) hh = 0;

  if (hh < 0 || hh > 23) return null;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function normalizeDay(value) {
  const key = String(value || '').trim().toLowerCase().replace(/[^a-z]/g, '');
  if (DAY_ALIASES[key]) return DAY_ALIASES[key];
  const found = VALID_DAYS.find(d => d.toLowerCase() === key);
  return found || null;
}

function timeToMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function normalizeCodeKey(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function buildCoursesFromGrid(raw, legendByCode, legendByName, warnings) {
  const rawPeriods = Array.isArray(raw?.periods) ? raw.periods : [];
  const rawGrid = raw?.grid && typeof raw.grid === 'object' ? raw.grid : null;
  if (!rawPeriods.length || !rawGrid) return null;

  // Map period index -> { start, end, isBreak }
  const periodMap = new Map();
  rawPeriods.forEach((p, idx) => {
    const pIndex = Number.isFinite(Number(p?.index)) ? Number(p.index) : (idx + 1);
    const start = normalizeTime(p?.start);
    const end = normalizeTime(p?.end);
    if (!start || !end) return;
    periodMap.set(pIndex, {
      index: pIndex,
      start,
      end,
      isBreak: Boolean(p?.isBreak)
    });
  });
  if (!periodMap.size) return null;

  const mergedByKey = new Map();

  for (const [dayKey, cells] of Object.entries(rawGrid)) {
    const day = normalizeDay(dayKey);
    if (!day || !Array.isArray(cells)) continue;

    for (const cell of cells) {
      if (!cell || cell.isNonClass) continue;
      const rawCode = String(cell.code || '').trim().toUpperCase().slice(0, 32);
      const rawName = String(cell.name || '').trim().slice(0, 120);
      if (!rawCode && !rawName) continue;

      const labelCheck = `${rawCode} ${rawName}`.toLowerCase();
      if (/\b(lunch|break|recess|free|empty|blank|library|mentoring|assembly)\b/.test(labelCheck)) {
        continue;
      }

      const startIdx = Number(cell.startPeriod);
      const endIdx = Number.isFinite(Number(cell.endPeriod)) ? Number(cell.endPeriod) : startIdx;
      const startP = periodMap.get(startIdx);
      const endP = periodMap.get(endIdx);
      if (!startP || !endP) {
        warnings.push(`Skipped cell "${rawCode || rawName}" on ${day}: invalid period index (${startIdx}-${endIdx}).`);
        continue;
      }
      if (startP.isBreak && endP.isBreak) continue;

      const start = startP.start;
      const end = endP.end;
      if (timeToMinutes(end) <= timeToMinutes(start)) {
        warnings.push(`Skipped reversed slot (${start}-${end}) for ${rawCode || rawName} on ${day}.`);
        continue;
      }

      const legendMatch = (rawCode ? legendByCode.get(normalizeCodeKey(rawCode)) : null)
        || (rawName ? legendByName.get(rawName.toLowerCase()) : null);
      const name = (legendMatch?.name || rawName || rawCode).trim();
      const code = (rawCode || legendMatch?.code || 'CUSTOM').toUpperCase();
      const mergeKey = (code !== 'CUSTOM' ? `code:${normalizeCodeKey(code)}` : `name:${name.toLowerCase()}`);

      let course = mergedByKey.get(mergeKey);
      if (!course) {
        course = { name, code, schedule: {} };
        mergedByKey.set(mergeKey, course);
      }

      const cleanSlot = { start, end };
      const room = String(cell.room || legendMatch?.room || '').trim().slice(0, 80);
      const professor = String(cell.professor || cell.faculty || legendMatch?.professor || '').trim().slice(0, 100);
      if (room) cleanSlot.room = room;
      if (professor) cleanSlot.professor = professor;

      if (!course.schedule[day]) course.schedule[day] = [];
      const dup = course.schedule[day].some(s => s.start === cleanSlot.start && s.end === cleanSlot.end);
      if (!dup) course.schedule[day].push(cleanSlot);
    }
  }

  for (const course of mergedByKey.values()) {
    for (const day of Object.keys(course.schedule)) {
      course.schedule[day].sort((a, b) => timeToMinutes(a.start) - timeToMinutes(b.start));
    }
  }

  const courses = Array.from(mergedByKey.values()).filter(c => Object.keys(c.schedule).length > 0);
  return courses.length ? courses : null;
}

function normalizeTimetableResponse(raw) {
  const rawCourses = Array.isArray(raw?.courses) ? raw.courses : [];
  const rawLegend = Array.isArray(raw?.legend) ? raw.legend : [];
  const warnings = Array.isArray(raw?.warnings)
    ? raw.warnings.map(w => String(w || '').trim().slice(0, 180)).filter(Boolean).slice(0, 10)
    : [];

  // Build legend lookup by normalized course code AND lowercase course name
  const legendByCode = new Map();
  const legendByName = new Map();
  for (const entry of rawLegend) {
    const code = String(entry?.code || '').trim().toUpperCase().slice(0, 32);
    const name = String(entry?.name || '').trim().slice(0, 120);
    const professor = String(entry?.professor || entry?.faculty || '').trim().slice(0, 100);
    const room = String(entry?.room || entry?.remarks || '').trim().slice(0, 80);
    const info = { code, name, professor, room };
    if (code) legendByCode.set(normalizeCodeKey(code), info);
    if (name) legendByName.set(name.toLowerCase(), info);
  }

  // Preferred path: deterministic grid-to-courses conversion (guarantees exact header timings!)
  const gridCourses = buildCoursesFromGrid(raw, legendByCode, legendByName, warnings);
  if (gridCourses) {
    return {
      courses: gridCourses,
      warnings: Array.from(new Set(warnings)).slice(0, 10)
    };
  }

  // Fallback path (e.g., pasted plain-text schedules without a grid)
  const mergedByKey = new Map();

  for (const item of rawCourses) {
    const rawCode = String(item?.code || '').trim().toUpperCase().slice(0, 32) || 'CUSTOM';
    const rawName = String(item?.name || '').trim().slice(0, 120);
    const legendMatch = legendByCode.get(normalizeCodeKey(rawCode))
      || (rawName ? legendByName.get(rawName.toLowerCase()) : null);

    const name = (legendMatch?.name || rawName).trim();
    if (!name) continue;
    const code = (rawCode !== 'CUSTOM' ? rawCode : (legendMatch?.code || 'CUSTOM')).toUpperCase();
    const mergeKey = (code !== 'CUSTOM' ? `code:${normalizeCodeKey(code)}` : `name:${name.toLowerCase()}`);

    let course = mergedByKey.get(mergeKey);
    if (!course) {
      course = { name, code, schedule: {} };
      mergedByKey.set(mergeKey, course);
    } else if (course.code === 'CUSTOM' && code !== 'CUSTOM') {
      course.code = code;
    }

    const rawSchedule = item?.schedule && typeof item.schedule === 'object' ? item.schedule : {};
    for (const [dayKey, slots] of Object.entries(rawSchedule)) {
      const day = normalizeDay(dayKey);
      if (!day || !Array.isArray(slots)) continue;
      for (const slot of slots) {
        const start = normalizeTime(slot?.start);
        const end = normalizeTime(slot?.end);
        if (!start || !end) {
          warnings.push(`Skipped invalid time slot for ${name} on ${day}.`);
          continue;
        }
        if (timeToMinutes(end) <= timeToMinutes(start)) {
          warnings.push(`Skipped reversed time slot (${start}-${end}) for ${name} on ${day}.`);
          continue;
        }
        const cleanSlot = { start, end };
        const room = String(slot?.room || legendMatch?.room || '').trim().slice(0, 80);
        const professor = String(slot?.professor || slot?.faculty || legendMatch?.professor || '').trim().slice(0, 100);
        if (room) cleanSlot.room = room;
        if (professor) cleanSlot.professor = professor;

        if (!course.schedule[day]) course.schedule[day] = [];
        const dup = course.schedule[day].some(
          s => s.start === cleanSlot.start && s.end === cleanSlot.end
        );
        if (!dup) course.schedule[day].push(cleanSlot);
      }
      if (course.schedule[day]) {
        course.schedule[day].sort((a, b) => timeToMinutes(a.start) - timeToMinutes(b.start));
      }
    }
  }

  const courses = Array.from(mergedByKey.values()).filter(c => Object.keys(c.schedule).length > 0);
  return {
    courses,
    warnings: Array.from(new Set(warnings)).slice(0, 10)
  };
}

const SYSTEM_PROMPT = `You are a precision academic timetable OCR extractor specializing in college timetable grids.
DO NOT group by course yourself! Read the table visually into 3 simple structures so our server computes every exact start/end time deterministically:

1. "periods": Read the time header row from LEFT to RIGHT. Give every column (INCLUDING break/lunch columns!) a sequential 1-based "index", its EXACT 24-hour "start" and "end" ("HH:MM"), and "isBreak": true/false.
   - NEVER round minutes! ("09.00 am - 09.55 am" -> start "09:00", end "09:55", NOT "10:00".)
   - Convert dots/AM/PM strictly to 24-hour ("1.30 pm" -> "13:30"). For college timetables without AM/PM, 1:00–6:00 is afternoon (13:00–18:00), 7:00–12:00 is morning.

2. "legend": Copy EVERY row from the Course Code / Course Name / Faculty Name / Remarks table below or beside the grid. Always include "code", "name", "professor", and "room".

3. "grid": For EACH day row ("Monday" through "Sunday"), read the cells STRICTLY LEFT TO RIGHT across ALL columns in "periods":
   - Output one object per cell: { "startPeriod": <index>, "endPeriod": <index>, "code": "<course code>", "name": "<optional name>", "isNonClass": false }.
   - For a merged cell spanning multiple columns (e.g., a 2-period LAB or 2-period seminar), set "startPeriod" to the FIRST column index and "endPeriod" to the LAST column index it covers!
   - For breaks, lunch, blank/colored-empty cells, library, or mentoring/class-teacher interaction, set "isNonClass": true (so you never lose track of column positions!).
   - If a cell has multiple batches (e.g., "25CSE103 (I2)/ 22PHY102 (I1) LAB") and the user provided a batch hint, output ONLY that batch's code. Otherwise mention the ambiguity in "warnings" and emit the cell.
   - Only fill "courses" (optional fallback) if the input is free-form text with NO table/grid.

4. "warnings": Note any blurry cells, multi-batch labs, or unclear spans.

Return ONLY valid JSON with this exact shape:
{
  "periods": [
    { "index": 1, "start": "09:00", "end": "09:55", "isBreak": false },
    { "index": 2, "start": "09:55", "end": "10:50", "isBreak": false },
    { "index": 3, "start": "11:00", "end": "11:55", "isBreak": false },
    { "index": 4, "start": "11:55", "end": "12:50", "isBreak": false },
    { "index": 5, "start": "12:50", "end": "13:30", "isBreak": true },
    { "index": 6, "start": "13:30", "end": "14:25", "isBreak": false }
  ],
  "legend": [
    { "code": "25CIV104", "name": "Environmental Science & Sustainability", "professor": "Dr. Sumaraj", "room": "Room 205" }
  ],
  "grid": {
    "Monday": [
      { "startPeriod": 1, "endPeriod": 1, "code": "25CIV104", "isNonClass": false },
      { "startPeriod": 5, "endPeriod": 5, "code": "LUNCH", "isNonClass": true }
    ]
  },
  "courses": [],
  "warnings": []
}`;

async function handleTimetableExtract(body, env) {
  if (!env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY secret is not configured on the Worker.');
  }

  const parts = [];
  const mimeType = String(body?.mimeType || '').trim().toLowerCase();
  const rawBase64 = String(body?.imageBase64 || '').trim().replace(/^data:[^;]+;base64,/, '');
  const text = String(body?.text || '').trim().slice(0, 20000);
  const extraHint = String(body?.extraText || '').trim().slice(0, 1000);

  if (rawBase64) {
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      const err = new Error(`Unsupported file type: ${mimeType || 'unknown'}. Use JPEG, PNG, WebP, or PDF.`);
      err.status = 400;
      throw err;
    }
    if (rawBase64.length > 5.5 * 1024 * 1024) {
      const err = new Error('File too large after encoding. Please compress the image or pick a smaller file.');
      err.status = 413;
      throw err;
    }
    parts.push({ inlineData: { mimeType, data: rawBase64 } });
  }

  const promptLines = ['Extract the complete weekly class timetable into the required JSON schema.'];
  if (extraHint) promptLines.push(`User hint (batch/section/notes): ${extraHint}`);
  if (text) promptLines.push(`Timetable text:\n${text}`);
  if (!rawBase64 && !text) {
    const err = new Error('Provide either an image/PDF or pasted timetable text.');
    err.status = 400;
    throw err;
  }
  parts.push({ text: promptLines.join('\n\n') });

  const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

  const startedAt = Date.now();
  const buildBody = (withThinking) => JSON.stringify({
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0.1,
      ...(withThinking ? { thinkingConfig: { thinkingLevel: 'high' } } : {})
    }
  });

  let res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: buildBody(true)
  });

  // Fallback gracefully if a specific model does not accept thinkingConfig
  if (res.status === 400) {
    const peek = await res.clone().text().catch(() => '');
    if (/thinking/i.test(peek)) {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: buildBody(false)
      });
    }
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`Gemini API error (${res.status})${errText ? `: ${errText.slice(0, 220)}` : ''}`);
    err.status = res.status === 429 ? 429 : 502;
    throw err;
  }

  const data = await res.json();
  const rawModelText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  let parsed;
  try {
    parsed = parseJsonFromModel(rawModelText);
  } catch {
    throw new Error('Model did not return valid JSON. Try a clearer image or crop tightly to the grid.');
  }

  const normalized = normalizeTimetableResponse(parsed);
  return {
    ...normalized,
    _meta: {
      provider: 'gemini',
      model,
      elapsedMs: Date.now() - startedAt
    }
  };
}

export default {
  async fetch(request, env) {
    const cors = getCorsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    if (url.pathname === '/health' && request.method === 'GET') {
      return jsonResponse({
        ok: true,
        provider: { gemini: Boolean(env.GEMINI_API_KEY) },
        model: env.GEMINI_MODEL || 'gemini-3.5-flash-lite'
      }, 200, cors);
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed' }, 405, cors);
    }

    const origin = request.headers.get('Origin') || '';
    const devBypassAllowed = env.ALLOW_DEV_UNAUTH === 'true' && (!origin || isLocalOrigin(origin));

    if (!devBypassAllowed) {
      const authHeader = request.headers.get('Authorization') || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!token) return jsonResponse({ error: 'Authentication required. Please sign in first.' }, 401, cors);
      try {
        await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID || 'attendance-tracker-2fe63');
      } catch (err) {
        return jsonResponse({ error: `Unauthorized: ${err.message}` }, 401, cors);
      }
    }

    const contentLength = parseInt(request.headers.get('Content-Length') || '0', 10);
    if (contentLength > MAX_BODY_BYTES) {
      return jsonResponse({ error: 'Payload too large (max 6MB)' }, 413, cors);
    }

    const rawText = await request.text();
    if (rawText.length > MAX_BODY_BYTES) {
      return jsonResponse({ error: 'Payload too large (max 6MB)' }, 413, cors);
    }

    let body;
    try {
      body = JSON.parse(rawText || '{}');
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, 400, cors);
    }

    try {
      if (url.pathname === '/ai/timetable') {
        return jsonResponse(await handleTimetableExtract(body, env), 200, cors);
      }
      return jsonResponse({ error: 'Not found' }, 404, cors);
    } catch (err) {
      const status = err.status || (String(err.message || '').includes('429') ? 429 : 502);
      return jsonResponse({ error: err.message || 'Timetable extraction failed' }, status, cors);
    }
  }
};
