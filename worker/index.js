const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers }
});
const now = () => Math.floor(Date.now() / 1000);
const id = () => crypto.randomUUID();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/login' && request.method === 'POST') return login(request, env);
    const authenticated = await isAuthenticated(request, env);
    if (!authenticated) {
      if (url.pathname.startsWith('/api/')) return json({ error: 'unauthorized' }, 401);
      return loginPage();
    }
    if (url.pathname.startsWith('/api/')) return api(request, env, ctx, url);
    return env.ASSETS.fetch(request);
  }
};

async function api(request, env, ctx, url) {
  const path = url.pathname.slice(5);
  try {
    if (path === 'messages' && request.method === 'GET') return getMessages(env, url);
    if (path === 'poll' && request.method === 'GET') return poll(env, url);
    if (path === 'send' && request.method === 'POST') return send(request, env);
    if (path === 'stop' && request.method === 'POST') return stopGeneration(env);
    if (path === 'newchat' && request.method === 'POST') return newChat(request, env);
    if (path === 'chats' && request.method === 'GET') return chats(env, url);
    if (path === 'chats' && request.method === 'POST') return mutateChat(request, env);
    if (path === 'model' && request.method === 'GET') return json({ model: env.MODEL || '', effort: 'normal', configurable: false });
    if (path === 'model' && request.method === 'POST') return json({ error: 'model_is_deployment_configured', detail: '请通过 Cloudflare Variable MODEL 配置模型。' }, 405, { allow: 'GET' });
    if (path === 'context') return json({ ok: false, why: '当前中转接口没有提供可靠的上下文 token 用量。' });
    if (path === 'usage') return json({ ok: true, items: [] });
    if (path === 'status') return json({ alive: true, since: now() });
    if (path === 'authmode') return json({ mode: 'worker', base: env.BASE_URL || '' });
    return json({ error: 'not_found' }, 404);
  } catch (error) {
    console.error(error);
    return json({ error: 'server_error', detail: String(error?.message || error) }, 500);
  }
}

async function currentConversation(env, create = true) {
  const state = await env.DB.prepare("SELECT value FROM app_state WHERE key='current_conversation'").first();
  if (state) {
    const conversation = await env.DB.prepare('SELECT * FROM conversations WHERE id=?').bind(state.value).first();
    if (conversation) return conversation;
  }
  if (!create) return null;
  const conversation = { id: id(), name: 'Claude', archived: 0, created_at: now(), updated_at: now() };
  await env.DB.batch([
    env.DB.prepare('INSERT INTO conversations(id,name,created_at,updated_at) VALUES(?,?,?,?)').bind(conversation.id, conversation.name, conversation.created_at, conversation.updated_at),
    env.DB.prepare("INSERT INTO app_state(key,value) VALUES('current_conversation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(conversation.id)
  ]);
  return conversation;
}

async function getMessages(env, url) {
  const conversation = await currentConversation(env);
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 400, 1), 400);
  const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
  const rows = await env.DB.prepare('SELECT id,role,content,created_at FROM messages WHERE conversation_id=? AND id<? ORDER BY id DESC LIMIT ?')
    .bind(conversation.id, before, limit + 1).all();
  const selected = rows.results.slice(0, limit).reverse();
  const upto = await env.DB.prepare('SELECT COALESCE(MAX(id),0) AS n FROM events WHERE conversation_id=?').bind(conversation.id).first('n');
  return json({ msgs: selected.map(row => ({ seq: row.id, kind: row.role === 'user' ? 'me' : 'gu', text: row.content, at: row.created_at })), more: rows.results.length > limit, upto });
}

async function poll(env, url) {
  const conversation = await currentConversation(env);
  const since = Math.max(Number(url.searchParams.get('since')) || 0, 0);
  let rows = [];
  for (let attempt = 0; attempt < 10 && !rows.length; attempt++) {
    rows = (await env.DB.prepare('SELECT id,payload FROM events WHERE conversation_id=? AND id>? ORDER BY id LIMIT 100').bind(conversation.id, since).all()).results;
    if (!rows.length) await new Promise(resolve => setTimeout(resolve, 250));
  }
  return json({ events: rows.map(row => JSON.parse(row.payload)), next: rows.length ? rows.at(-1).id : since, ver: '1' });
}

async function emit(env, conversationId, payload) {
  await env.DB.prepare('INSERT INTO events(conversation_id,payload,created_at) VALUES(?,?,?)').bind(conversationId, JSON.stringify(payload), now()).run();
}

const generationStateKey = generationId => `generation:${generationId}`;

async function stopGeneration(env) {
  const activeGeneration = await env.DB.prepare("SELECT value FROM app_state WHERE key='active_generation'").first('value');
  // latest_generation also covers the narrow window where generation cleanup has
  // finished but its terminal event is still queued for the browser's next poll.
  const generationId = activeGeneration || await env.DB.prepare("SELECT value FROM app_state WHERE key='latest_generation'").first('value');
  if (!generationId) return json({ ok: true, stopped: false });

  // Conditional delete ensures this stop only cancels the generation it observed.
  if (activeGeneration) await env.DB.prepare("DELETE FROM app_state WHERE key='active_generation' AND value=?").bind(generationId).run();

  // This is a completion handshake, not a timing delay: streamCompletion writes
  // "done" only after cancellation and all persistence/event decisions finish.
  const stateKey = generationStateKey(generationId);
  while (await env.DB.prepare('SELECT value FROM app_state WHERE key=?').bind(stateKey).first('value') !== 'done') {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return json({ ok: true, stopped: Boolean(activeGeneration), generation: generationId });
}

async function send(request, env) {
  if (!env.API_KEY) return json({ error: 'API_KEY secret is not configured' }, 503);
  if (!env.MODEL) return json({ error: 'MODEL variable is not configured' }, 503);
  const body = await request.json();
  const text = String(body.text || '').trim();
  if (!text) return json({ error: 'text_required' }, 400);
  const armed = await env.DB.prepare("SELECT value FROM app_state WHERE key='new_chat_armed'").first('value');
  let conversation = await currentConversation(env);
  if (armed === '1') {
    const t = now(); conversation = { id: id(), name: 'Claude', created_at: t, updated_at: t };
    await env.DB.batch([
      env.DB.prepare('INSERT INTO conversations(id,name,created_at,updated_at) VALUES(?,?,?,?)').bind(conversation.id, conversation.name, t, t),
      env.DB.prepare("INSERT INTO app_state(key,value) VALUES('current_conversation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(conversation.id),
      env.DB.prepare("DELETE FROM app_state WHERE key='new_chat_armed'")
    ]);
  }
  const generationId = id();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO messages(conversation_id,role,content,created_at) VALUES(?,?,?,?)').bind(conversation.id, 'user', text, now()),
    env.DB.prepare('UPDATE conversations SET updated_at=? WHERE id=?').bind(now(), conversation.id),
    env.DB.prepare("INSERT INTO app_state(key,value) VALUES('active_generation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(generationId),
    env.DB.prepare("INSERT INTO app_state(key,value) VALUES('latest_generation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(generationId),
    env.DB.prepare("INSERT INTO app_state(key,value) VALUES(?,'running') ON CONFLICT(key) DO UPDATE SET value='running'").bind(generationStateKey(generationId))
  ]);
  await emit(env, conversation.id, { type: 'echo', text, generation_id: generationId });
  // Keep /api/send's response stream open for the whole upstream generation. Unlike
  // waitUntil, Worker request lifetime is then tied to the HTTP response and is not
  // subject to the post-response grace period. Chat deltas still travel through D1/poll.
  const encoder = new TextEncoder();
  const bodyStream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('accepted\n'));
      streamCompletion(env, conversation.id, generationId, () => controller.enqueue(encoder.encode('.')))
        .catch(error => console.error(error))
        .finally(() => controller.close());
    }
  });
  return new Response(bodyStream, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

async function streamCompletion(env, conversationId, generationId, heartbeat) {
  let complete = '';
  let cancelled = false;
  try {
    const history = await env.DB.prepare('SELECT role,content FROM messages WHERE conversation_id=? ORDER BY id').bind(conversationId).all();
    const base = String(env.BASE_URL || 'https://api2.68886868.xyz/v1').replace(/\/+$/, '');
    const response = await fetch(base + '/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env.API_KEY}`, accept: 'text/event-stream' },
      body: JSON.stringify({ model: env.MODEL, messages: history.results, stream: true, ...(env.SYSTEM_PROMPT ? { messages: [{ role: 'system', content: env.SYSTEM_PROMPT }, ...history.results] } : {}) })
    });
    if (!response.ok || !response.body) throw new Error(`upstream ${response.status}: ${(await response.text()).slice(0, 500)}`);
    const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
    let pendingRead = reader.read();
    while (true) {
      const active = await env.DB.prepare("SELECT value FROM app_state WHERE key='active_generation'").first('value');
      if (active !== generationId) { cancelled = true; await reader.cancel(); break; }
      const raced = await Promise.race([
        pendingRead.then(result => ({ result })),
        new Promise(resolve => setTimeout(() => resolve({ tick: true }), 500))
      ]);
      if (raced.tick) { heartbeat(); continue; }
      const { done, value } = raced.result; if (done) break;
      pendingRead = reader.read();
      heartbeat();
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/); buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim(); if (!data || data === '[DONE]') continue;
        let chunk; try { chunk = JSON.parse(data); } catch { continue; }
        const delta = chunk.choices?.[0]?.delta?.content;
        const text = typeof delta === 'string' ? delta : Array.isArray(delta) ? delta.map(x => x.text || '').join('') : '';
        if (text) { complete += text; await emit(env, conversationId, { type: 'stream_event', generation_id: generationId, event: { delta: { type: 'text_delta', text } } }); }
      }
    }
    // Close the race where stop arrives after the last upstream chunk but before
    // persistence. A cancelled partial is intentionally discarded in this version.
    if (!cancelled) {
      const active = await env.DB.prepare("SELECT value FROM app_state WHERE key='active_generation'").first('value');
      cancelled = active !== generationId;
    }
    if (!cancelled) {
      if (complete) await env.DB.batch([
        env.DB.prepare('INSERT INTO messages(conversation_id,role,content,created_at) VALUES(?,?,?,?)').bind(conversationId, 'assistant', complete, now()),
        env.DB.prepare('UPDATE conversations SET updated_at=? WHERE id=?').bind(now(), conversationId)
      ]);
      await emit(env, conversationId, { type: 'assistant', generation_id: generationId, message: { content: [{ type: 'text', text: complete }] } });
      await emit(env, conversationId, { type: 'result', generation_id: generationId, is_error: false });
    }
  } catch (error) {
    const active = await env.DB.prepare("SELECT value FROM app_state WHERE key='active_generation'").first('value');
    cancelled = active !== generationId;
    if (!cancelled) await emit(env, conversationId, { type: 'result', generation_id: generationId, is_error: true, result: String(error?.message || error) });
  } finally {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM app_state WHERE key='active_generation' AND value=?").bind(generationId),
      env.DB.prepare("UPDATE app_state SET value='done' WHERE key=?").bind(generationStateKey(generationId))
    ]);
  }
}

async function newChat(request, env) {
  const { arm } = await request.json();
  if (arm) await env.DB.prepare("INSERT INTO app_state(key,value) VALUES('new_chat_armed','1') ON CONFLICT(key) DO UPDATE SET value='1'").run();
  else await env.DB.prepare("DELETE FROM app_state WHERE key='new_chat_armed'").run();
  return json({ ok: true, armed: Boolean(arm) });
}

async function chats(env, url) {
  const current = await currentConversation(env);
  const archived = url.searchParams.get('scope') === 'box' ? 1 : 0;
  const rows = await env.DB.prepare(`SELECT c.*, (SELECT content FROM messages m WHERE m.conversation_id=c.id ORDER BY id DESC LIMIT 1) preview FROM conversations c WHERE archived=? ORDER BY updated_at DESC`).bind(archived).all();
  return json({ items: rows.results.map(row => ({ id: row.id, name: row.name, archived: !!row.archived, created: row.created_at, last: row.updated_at, preview: row.preview, current: row.id === current.id })) });
}

async function mutateChat(request, env) {
  const body = await request.json(); const current = await currentConversation(env);
  const target = body.id === 'CURRENT' ? current.id : String(body.id || '');
  if (body.action === 'rename') await env.DB.prepare('UPDATE conversations SET name=?,updated_at=? WHERE id=?').bind(String(body.name || 'Claude').slice(0, 100), now(), target).run();
  else if (body.action === 'archive') {
    await env.DB.prepare('UPDATE conversations SET archived=?,updated_at=? WHERE id=?').bind(body.on ? 1 : 0, now(), target).run();
    if (target === current.id && body.on) await env.DB.prepare("DELETE FROM app_state WHERE key='current_conversation'").run();
  } else if (body.action === 'switch') {
    const targetRow = await env.DB.prepare('SELECT id FROM conversations WHERE id=? AND archived=0').bind(target).first();
    if (!targetRow) return json({ error: 'conversation_not_found' }, 404);
    await env.DB.prepare("INSERT INTO app_state(key,value) VALUES('current_conversation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(target).run();
  } else return json({ error: 'invalid_action' }, 400);
  return json({ ok: true });
}

async function isAuthenticated(request, env) {
  if (!env.ACCESS_PASSWORD || !env.SESSION_SECRET) return false;
  const token = request.headers.get('cookie')?.match(/(?:^|;\s*)dwell_auth=([^;]+)/)?.[1];
  if (!token) return false;
  const [expires, signature] = token.split('.');
  if (!expires || Number(expires) < now()) return false;
  return timingSafeEqual(signature, await sign(expires, env.SESSION_SECRET));
}

async function login(request, env) {
  const form = await request.formData();
  if (!env.ACCESS_PASSWORD || !env.SESSION_SECRET) return loginPage('请先配置 ACCESS_PASSWORD 与 SESSION_SECRET。', 503);
  if (!timingSafeEqual(String(form.get('password') || ''), env.ACCESS_PASSWORD)) return loginPage('密码不对。', 401);
  const expires = String(now() + 60 * 60 * 24 * 30); const signature = await sign(expires, env.SESSION_SECRET);
  return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': `dwell_auth=${expires}.${signature}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000` } });
}

async function sign(value, secret) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value)));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function timingSafeEqual(a, b) {
  const aa = new TextEncoder().encode(a), bb = new TextEncoder().encode(b); let diff = aa.length ^ bb.length;
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) diff |= (aa[i % (aa.length || 1)] || 0) ^ (bb[i % (bb.length || 1)] || 0);
  return diff === 0;
}
function loginPage(error = '', status = 200) {
  return new Response(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Dwell</title><style>body{margin:0;background:#faf9f5;color:#2b2a27;font:16px system-ui;display:grid;place-items:center;min-height:100vh}.box{width:min(320px,calc(100% - 40px));background:#fff;padding:28px;border-radius:24px;box-shadow:0 12px 40px #0001}h1{font-family:Georgia,serif}input,button{width:100%;box-sizing:border-box;padding:13px;border-radius:12px;border:1px solid #e8e5dc;font:inherit}button{margin-top:12px;background:#c96442;color:white;border:0}.err{color:#c0392b;margin-bottom:12px}</style><form class="box" method="post" action="/login"><h1>Dwell</h1><p>回家之前，先说暗号。</p>${error ? `<div class="err">${error}</div>` : ''}<input name="password" type="password" autocomplete="current-password" required autofocus><button>进去</button></form></html>`, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}
