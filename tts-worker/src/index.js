// Listen Everything: natural (Chirp 3 HD) voices.
//
// The app is a static page, so the Google Cloud key cannot live in it: anyone
// could read it and spend on the owner's bill. This Worker holds the key, turns
// one sentence at a time into speech, and keeps the spending inside limits:
//
//   - each installation (a random id the app makes)  DEVICE_DAILY characters a day
//   - each network address (stored only as a hash)    IP_DAILY characters a day
//   - everyone together                               GLOBAL_DAILY characters a day
//
// Google bills Chirp 3 HD by characters sent (1 million a month free, then
// US$30 per million). GLOBAL_DAILY x 30 days is the most this can ever send.
//
// Nothing is logged or stored about the text itself: it goes to Google, the
// audio comes back, both are forgotten. The counters hold day, hashed keys and
// numbers, and rows older than two days are deleted.

import { DurableObject } from 'cloudflare:workers';

const MAX_TEXT = 1500; // one request is one sentence or a piece of one
const VOICE_RE = /^[A-Z][a-z]+$/;
const LOCALE_RE = /^[a-z]{2,3}-[A-Z]{2}$/;
const DEVICE_RE = /^[a-z0-9-]{16,64}$/;

export class Quota extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS used (day TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, k))');
  }
  used(day, k) {
    const row = this.sql.exec('SELECT n FROM used WHERE day = ? AND k = ?', day, k).toArray()[0];
    return row ? row.n : 0;
  }
  // Takes n characters from every counter, or from none if one would go over.
  take(day, counters, n) {
    for (const [k, limit] of counters) {
      if (this.used(day, k) + n > limit) return { ok: false, scope: k.split(':')[0] };
    }
    for (const [k] of counters) {
      this.sql.exec('INSERT INTO used (day, k, n) VALUES (?, ?, ?) ON CONFLICT (day, k) DO UPDATE SET n = n + excluded.n', day, k, n);
    }
    if (Math.random() < 0.02) this.sql.exec('DELETE FROM used WHERE day < ?', twoDaysAgo(day));
    const [devKey, devLimit] = counters[0];
    return { ok: true, remaining: devLimit - this.used(day, devKey) };
  }
  give(day, keys, n) {
    for (const k of keys) this.sql.exec('UPDATE used SET n = MAX(0, n - ?) WHERE day = ? AND k = ?', n, day, k);
  }
  left(day, devKey, devLimit) { return devLimit - this.used(day, devKey); }
}

function twoDaysAgo(day) {
  const d = new Date(day + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 2);
  return d.toISOString().slice(0, 10);
}
const today = () => new Date().toISOString().slice(0, 10); // UTC day

async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b).slice(0, 12)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function cors(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Expose-Headers': 'X-Remaining',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
const json = (body, status, headers) => new Response(JSON.stringify(body), { status, headers: { ...headers, 'Content-Type': 'application/json' } });

async function voiceList(env) {
  const cache = caches.default, key = new Request('https://cache.internal/chirp3-voices-v1');
  const hit = await cache.match(key);
  if (hit) return hit.json();
  const r = await fetch('https://texttospeech.googleapis.com/v1/voices?key=' + env.GOOGLE_TTS_KEY);
  if (!r.ok) throw new Error('voices ' + r.status);
  const out = {};
  for (const v of (await r.json()).voices || []) {
    const m = /^([a-z]{2,3}-[A-Z]{2})-Chirp3-HD-([A-Za-z]+)$/.exec(v.name);
    if (!m) continue;
    (out[m[1]] = out[m[1]] || []).push([m[2], v.ssmlGender === 'FEMALE' ? 'F' : v.ssmlGender === 'MALE' ? 'M' : '']);
  }
  await cache.put(key, new Response(JSON.stringify(out), { headers: { 'Cache-Control': 'max-age=86400' } }));
  return out;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const h = cors(req.headers.get('Origin') || '', env);
    if (req.method === 'OPTIONS') return new Response(null, { status: h ? 204 : 403, headers: h || {} });
    if (!h) return json({ error: 'origin' }, 403, {});

    const quota = env.QUOTA.get(env.QUOTA.idFromName('all'));
    const devLimit = +env.DEVICE_DAILY;

    if (req.method === 'GET' && url.pathname === '/voices') {
      try { return json(await voiceList(env), 200, { ...h, 'Cache-Control': 'public, max-age=86400' }); }
      catch { return json({ error: 'upstream' }, 502, h); }
    }

    if (req.method === 'POST' && url.pathname === '/left') {
      let device = '';
      try { device = String((await req.json()).device || ''); } catch {}
      if (!DEVICE_RE.test(device)) return json({ error: 'bad-request' }, 400, h);
      return json({ left: await quota.left(today(), 'dev:' + (await sha(device)), devLimit), daily: devLimit }, 200, h);
    }

    if (req.method === 'POST' && url.pathname === '/speak') {
      let b;
      try { b = await req.json(); } catch { return json({ error: 'bad-request' }, 400, h); }
      const text = typeof b.text === 'string' ? b.text : '';
      if (!text.trim() || text.length > MAX_TEXT || !VOICE_RE.test(b.voice || '') || !LOCALE_RE.test(b.locale || '') || !DEVICE_RE.test(b.device || '')) {
        return json({ error: 'bad-request' }, 400, h);
      }
      const day = today(), n = text.length;
      const ip = req.headers.get('CF-Connecting-IP') || '';
      const keys = ['dev:' + (await sha(b.device)), 'ip:' + (await sha(env.SALT + ip)), 'all'];
      const got = await quota.take(day, [[keys[0], devLimit], [keys[1], +env.IP_DAILY], [keys[2], +env.GLOBAL_DAILY]], n);
      if (!got.ok) return json({ error: 'quota', scope: got.scope }, 429, h);

      const g = await fetch('https://texttospeech.googleapis.com/v1/text:synthesize?key=' + env.GOOGLE_TTS_KEY, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          input: { text },
          voice: { languageCode: b.locale, name: `${b.locale}-Chirp3-HD-${b.voice}` },
          audioConfig: { audioEncoding: 'MP3' },
        }),
      });
      if (!g.ok) {
        await quota.give(day, keys, n);
        return json({ error: 'upstream', status: g.status }, g.status === 400 ? 400 : 502, h);
      }
      const { audioContent } = await g.json();
      const bytes = Uint8Array.from(atob(audioContent), (c) => c.charCodeAt(0));
      return new Response(bytes, { headers: { ...h, 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store', 'X-Remaining': String(got.remaining) } });
    }

    return json({ error: 'not-found' }, 404, h);
  },
};
