// Ascend · estimar comida por foto (función de Vercel, con OpenAI visión)
// Variable en Vercel → Settings → Environment Variables:
//   OPENAI_API_KEY   (obligatoria; nunca va en el código ni en el navegador)
//   ASCEND_VISION_MODEL (opcional; por defecto gpt-4o-mini)
'use strict';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://jsncipfjrsuvvrctugax.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || 'sb_publishable_GlZYZAkU125M4-F3BGsWQQ_h6xFLO2l';
const MODEL = process.env.ASCEND_VISION_MODEL || 'gpt-4o-mini';

const PROMPT = `Eres un asistente de nutrición. Te paso la FOTO de un plato de comida (contexto colombiano). Identifica cada alimento visible y estima su porción en gramos y sus nutrientes PARA ESA PORCIÓN (no por 100 g).

Devuelve SOLO un objeto JSON con esta forma exacta:
{"items":[{"name":"arroz blanco","grams":150,"kcal":195,"p":4,"c":42,"s":0.1,"fi":0.6,"f":0.5,"sf":0.1,"na":2}], "note":"frase corta"}

Reglas:
- name: nombre corto en español.
- grams: gramos estimados de esa porción servida.
- kcal entero; p (proteína g), c (carbohidratos g), s (azúcar g), fi (fibra g), f (grasa g), sf (grasa saturada g) con un decimal; na (sodio mg) entero. Todos para la porción estimada, no por 100 g.
- Separa los componentes de un plato (ej. bandeja: arroz, fríjoles, carne, chicharrón, huevo, maduro, arepa, aguacate), hasta 12 ítems.
- Si no es comida o no se distingue, devuelve {"items":[],"note":"No pude reconocer comida en la foto."}.
- Son ESTIMACIONES aproximadas. No escribas nada fuera del JSON.`;

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
}
function sameOrigin(req) {
  const o = String(req.headers.origin || '');
  if (!o) return true;
  try { return new URL(o).host === String(req.headers.host || ''); } catch (e) { return false; }
}
const okToken = t => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t) && t.length <= 4096;
function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch (e) { return null; } }
  return null;
}
const num = (x, lo, hi, dec) => {
  const v = Number(x);
  if (!isFinite(v) || v < lo || v > hi) return 0;
  return dec ? Math.round(v * 10) / 10 : Math.round(v);
};

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { error: 'method' }); }
  if (!sameOrigin(req)) return send(res, 403, { error: 'origin' });
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return send(res, 503, { error: 'not_configured' });

  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!okToken(token)) return send(res, 401, { error: 'auth' });

  const body = readBody(req);
  const image = body && typeof body.image === 'string' ? body.image : '';
  const text = body && typeof body.text === 'string' ? body.text.trim().slice(0, 500) : '';
  const hasImage = /^data:image\/(jpeg|png|webp);base64,/.test(image) && image.length <= 5_000_000;
  if (!hasImage && !text) return send(res, 400, { error: 'bad_input' });

  // La sesión tiene que ser de una cuenta real de Ascend.
  let user = null;
  try {
    const r = await fetch(SUPABASE_URL + '/auth/v1/user', { headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + token } });
    if (r.ok) user = await r.json();
  } catch (e) { return send(res, 502, { error: 'auth_unavailable' }); }
  if (!user || !user.id) return send(res, 401, { error: 'auth' });

  // Llamada a OpenAI (visión).
  let data;
  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 900,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [{
          role: 'user',
          content: hasImage
            ? [{ type: 'text', text: PROMPT }, { type: 'image_url', image_url: { url: image, detail: 'low' } }]
            : [{ type: 'text', text: PROMPT + '\n\nNo hay foto. Estima a partir de esta descripción de la comida: "' + text + '"' }]
        }]
      })
    });
    if (!r.ok) { console.error('openai', r.status); return send(res, 502, { error: 'ai' }); }
    data = await r.json();
  } catch (e) { console.error('openai', e && e.message); return send(res, 502, { error: 'ai' }); }

  let parsed;
  try { parsed = JSON.parse(data.choices?.[0]?.message?.content || '{}'); } catch (e) { parsed = {}; }
  const raw = Array.isArray(parsed.items) ? parsed.items : [];
  const items = raw.slice(0, 12).map(it => ({
    name: String(it && it.name || '').slice(0, 60),
    grams: num(it && it.grams, 1, 3000, false) || 100,
    n: {
      kcal: num(it && it.kcal, 0, 5000, false),
      p: num(it && it.p, 0, 400, true),
      c: num(it && it.c, 0, 600, true),
      s: num(it && it.s, 0, 400, true),
      fi: num(it && it.fi, 0, 200, true),
      f: num(it && it.f, 0, 400, true),
      sf: num(it && it.sf, 0, 200, true),
      na: num(it && it.na, 0, 20000, false)
    }
  })).filter(it => it.name);

  return send(res, 200, { items, note: String(parsed.note || '').slice(0, 200) });
};
