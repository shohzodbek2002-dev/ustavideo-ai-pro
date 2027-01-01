// UstaVideo AI PRO: Cloudflare Worker API
const RATIOS = ['9:16', '16:9', '1:1'], DURATIONS = [5, 10, 15];

class HttpError extends Error { constructor(status, code, message) { super(message || code); this.status = status; this.code = code; } }
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

// Provider adapters. To add Seedance etc.: implement capabilities/create/poll and select with VIDEO_PROVIDER.
const providers = {
  xai: {
    capabilities(env) {
      const hd = (env.VIDEO_MODEL || '').startsWith('grok-imagine-video-1.5');
      return { modes: ['text', 'image', 'video'], ratios: RATIOS, durations: DURATIONS, resolutions: hd ? ['480p', '720p', '1080p'] : ['480p', '720p'] };
    },
    async create(env, j) {
      // Video edit keeps the source clip's length, ratio and resolution.
      const edit = j.mode === 'video';
      const body = edit
        ? { model: env.VIDEO_EDIT_MODEL || 'grok-imagine-video', prompt: j.finalPrompt, video: { url: j.video } }
        : { model: env.VIDEO_MODEL, prompt: j.finalPrompt, duration: j.duration, aspect_ratio: j.ratio, resolution: j.resolution, ...(j.mode === 'image' && { image: { url: j.image } }) };
      const d = await upstream(env, edit ? '/videos/edits' : '/videos/generations', { method: 'POST', body: JSON.stringify(body) });
      if (!d.request_id) throw new HttpError(502, 'provider_error', 'No request_id returned');
      return d.request_id;
    },
    async poll(env, id) {
      const d = await upstream(env, '/videos/' + encodeURIComponent(id), {});
      if (d.status === 'done') {
        if (d.video?.respect_moderation === false || !d.video?.url) return { status: 'failed', error: 'Blocked by provider moderation or empty result' };
        return { status: 'done', progress: 100, sourceUrl: d.video.url };
      }
      if (d.status === 'failed' || d.status === 'expired') return { status: 'failed', error: d.error?.message || d.status };
      return { status: 'pending', progress: d.progress || 0 };
    }
  }
};

async function upstream(env, path, init) {
  const isGet = !init.method;
  for (let attempt = 0; ; attempt++) {
    let r;
    try {
      r = await fetch(env.VIDEO_API_BASE_URL.replace(/\/$/, '') + path, { ...init, headers: { authorization: 'Bearer ' + env.VIDEO_API_KEY, 'content-type': 'application/json' } });
    } catch { r = null; }
    if (r?.ok) return r.json();
    // A POST is retried only on 429, so a lost response can never bill twice.
    const retry = attempt < 2 && (r?.status === 429 || (isGet && (!r || r.status >= 500)));
    if (!retry) {
      const text = r ? (await r.text()).slice(0, 300) : 'Network error';
      throw new HttpError(502, 'provider_error', `Provider ${r?.status || ''}: ${text}`);
    }
    await new Promise(res => setTimeout(res, 800 * (attempt + 1)));
  }
}

async function sign(env, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(env.APP_TOKEN), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(text)))].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function authorize(req, env) {
  if (!env.APP_TOKEN) throw new HttpError(503, 'not_configured', 'APP_TOKEN secret is missing');
  const given = (req.headers.get('authorization') || '').replace('Bearer ', '');
  if (await sign(env, given) !== await sign(env, env.APP_TOKEN)) throw new HttpError(401, 'unauthorized');
}

// Best effort: KV is not atomic. Also set a spending limit with the provider.
async function rateLimit(req, env) {
  const key = `rl:${req.headers.get('cf-connecting-ip') || 'local'}:${Math.floor(Date.now() / 3600000)}`;
  const n = Number(await env.JOBS.get(key)) || 0;
  if (n >= Number(env.RATE_LIMIT_PER_HOUR || 10)) throw new HttpError(429, 'rate_limited');
  await env.JOBS.put(key, String(n + 1), { expirationTtl: 7200 });
}

function validate(b, caps, env) {
  const bad = m => { throw new HttpError(400, 'invalid_request', m); };
  if (!b || typeof b !== 'object') bad('JSON body required');
  const mode = b.mode || 'text';
  if (!caps.modes.includes(mode)) bad('Unsupported mode');
  const prompt = String(b.prompt || '').trim(), negative = String(b.negative || '').trim();
  if (!prompt || prompt.length > 2000 || negative.length > 500) bad('Prompt must be 1-2000 characters, negative up to 500');
  const job = { mode, prompt, negative, style: b.style || 'realistic', camera: b.camera || 'none', enhance: !!b.enhance };
  const styles = { realistic: 'photorealistic', animation: '3D animation', cartoon: '2D cartoon', fantasy: 'fantasy art' };
  const cameras = { none: '', push: 'slow dolly-in', orbit: 'smooth orbit around the subject', pan: 'slow horizontal pan', crane: 'rising crane shot' };
  if (!Object.hasOwn(styles, job.style) || !Object.hasOwn(cameras, job.camera)) bad('Unknown style or camera');
  if (mode === 'video') {
    if (!/^https:\/\/[^\s]+\.mp4(\?\S*)?$/i.test(b.video || '')) bad('A public https .mp4 URL is required');
    job.video = b.video;
  } else {
    Object.assign(job, { ratio: b.ratio, duration: Number(b.duration), resolution: b.resolution });
    if (!caps.ratios.includes(job.ratio) || !caps.durations.includes(job.duration) || !caps.resolutions.includes(job.resolution)) bad('Unsupported ratio, duration or resolution');
    if (mode === 'image') {
      if (!/^data:image\/(jpeg|png|webp);base64,/.test(b.image || '')) bad('JPEG, PNG or WebP image required');
      job.image = b.image;
    }
  }
  // The provider has no negative_prompt field, so it goes into the prompt text.
  job.finalPrompt = [prompt, mode !== 'video' && styles[job.style], cameras[job.camera], job.enhance && 'cinematic lighting, rich detail, stable natural motion', negative && 'Avoid: ' + negative].filter(Boolean).join('. ');
  return job;
}

const publicJob = async (env, j) => ({ id: j.id, status: j.status, progress: j.progress, error: j.error, created: j.created, mode: j.mode, prompt: j.prompt, negative: j.negative, style: j.style, camera: j.camera, enhance: j.enhance, ratio: j.ratio, duration: j.duration, resolution: j.resolution,
  url: j.status === 'done' ? `/api/video/file/${j.id}?sig=${await sign(env, j.id)}` : null });
const save = (env, j) => env.JOBS.put('job:' + j.id, JSON.stringify(j));

async function loadJob(env, id) {
  const j = await env.JOBS.get('job:' + id, 'json');
  if (!j) throw new HttpError(404, 'not_found');
  return j;
}

async function serveFile(req, env, id, url) {
  if (!env.APP_TOKEN || url.searchParams.get('sig') !== await sign(env, id)) throw new HttpError(401, 'unauthorized');
  const j = await loadJob(env, id);
  const headers = new Headers({ 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600' });
  if (url.searchParams.has('dl')) headers.set('content-disposition', `attachment; filename="ustavideo-${id}.mp4"`);
  const range = req.headers.get('range');
  const r = await fetch(j.sourceUrl, { headers: range ? { range } : {} });
  if (!r.ok) throw new HttpError(410, 'expired', 'The provider link has expired');
  for (const h of ['content-length', 'content-range']) if (r.headers.get(h)) headers.set(h, r.headers.get(h));
  return new Response(r.body, { status: r.status, headers });
}

async function route(req, env) {
  const url = new URL(req.url), p = url.pathname;
  const provider = providers[env.VIDEO_PROVIDER || 'xai'];
  const configured = !!(provider && env.VIDEO_API_KEY && env.VIDEO_API_BASE_URL && env.VIDEO_MODEL && env.APP_TOKEN && env.JOBS);
  if (p === '/api/health' && req.method === 'GET') return json({ ok: configured, configured, capabilities: configured ? provider.capabilities(env) : null });
  if (!configured) throw new HttpError(503, 'not_configured', 'Set the secrets and the JOBS KV binding');

  const file = p.match(/^\/api\/video\/file\/([\w-]+)$/);
  if (file && req.method === 'GET') return serveFile(req, env, file[1], url);
  await authorize(req, env);

  if (p === '/api/video/generate' && req.method === 'POST') {
    const raw = await req.text();
    if (raw.length > 8_000_000) throw new HttpError(413, 'too_large');
    let body; try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'invalid_request', 'Invalid JSON'); }
    const job = validate(body, provider.capabilities(env), env);
    await rateLimit(req, env);
    job.providerId = await provider.create(env, job);
    // Newest first in KV list order.
    Object.assign(job, { id: `${1e13 - Date.now()}-${crypto.randomUUID()}`, status: 'pending', progress: 0, created: Date.now() });
    delete job.image; delete job.finalPrompt;
    await save(env, job);
    return json(await publicJob(env, job), 202);
  }

  const status = p.match(/^\/api\/video\/status\/([\w-]+)$/);
  if (status && req.method === 'GET') {
    const j = await loadJob(env, status[1]);
    if (j.status === 'pending') { Object.assign(j, await provider.poll(env, j.providerId)); if (j.status !== 'pending') await save(env, j); }
    return json(await publicJob(env, j));
  }

  if (p === '/api/video/history' && req.method === 'GET') {
    const { keys } = await env.JOBS.list({ prefix: 'job:', limit: 30 });
    const jobs = await Promise.all(keys.map(k => env.JOBS.get(k.name, 'json')));
    return json({ jobs: await Promise.all(jobs.filter(Boolean).map(j => publicJob(env, j))) });
  }
  throw new HttpError(404, 'not_found');
}

export default {
  async fetch(req, env) {
    try { return await route(req, env); }
    catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      return json({ error: e.code || 'server_error', message: e instanceof HttpError ? e.message : 'Internal error' }, e.status || 500);
    }
  }
};
