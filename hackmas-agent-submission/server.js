// Hack-mas personal agent: voice + memory.
// Runs on a Fly.io Sprite. No npm dependencies (Node 18+ built-ins only).
//
// Provider keys are NOT stored here. Each provider is reached through a
// Sprites connector: the gateway adds credentials, so the key never enters
// the Sprite. Set the *_BASE_URL variables to the connector URLs shown in
// the Sprites dashboard.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 8080);
const HOST = '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const MEM_FILE = path.join(DATA_DIR, 'memories.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

// Connector base URLs (set these in the Sprite's environment).
const LLM_BASE_URL = process.env.LLM_BASE_URL || '';       // OpenAI-compatible chat API
const LLM_MODEL = process.env.LLM_MODEL || '';
const LLM_API_KEY = process.env.LLM_API_KEY || '';          // secret, set with `fly secrets set`
const DEEPGRAM_BASE_URL = process.env.DEEPGRAM_BASE_URL || ''; // e.g. Deepgram connector URL
const PINECONE_HOST = process.env.PINECONE_HOST || '';     // e.g. Pinecone index host via connector
const PINECONE_NAMESPACE = process.env.PINECONE_NAMESPACE || 'hackmas-memory';

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- Local memory (lives on the Sprite's durable disk) ----------

function loadMemories() {
  try {
    return JSON.parse(fs.readFileSync(MEM_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveMemories(list) {
  fs.writeFileSync(MEM_FILE, JSON.stringify(list, null, 2));
}

function tokens(s) {
  return new Set(
    s.toLowerCase().split(/[^a-z0-9']+/).filter((w) => w.length > 2)
  );
}

// Simple keyword retrieval for local mode; Pinecone replaces this when configured.
function searchLocal(query, k = 5) {
  const q = tokens(query);
  const all = loadMemories();
  return all
    .map((m) => {
      const overlap = [...tokens(m.text)].filter((w) => q.has(w)).length;
      return { ...m, score: overlap };
    })
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || b.ts - a.ts)
    .slice(0, k);
}

async function pineconeRequest(method, route, body) {
  // PINECONE_HOST is the connector gateway for one index, e.g.
  // http://sprite.internal/v1/gateway/pinecone/<id>/indexes/hackmas-memory
  const res = await fetch(`${PINECONE_HOST}${route}`, {
    method,
    headers: {
      'X-Pinecone-Api-Version': '2026-10',
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Pinecone ${res.status}: ${await res.text()}`);
  return res.json();
}

async function remember(text) {
  const entry = { id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, text, ts: Date.now() };
  const all = loadMemories();
  all.push(entry);
  saveMemories(all);
  if (PINECONE_HOST) {
    // Documents API: the index embeds chunk_text on write (integrated embedding).
    try {
      await pineconeRequest('POST', `/namespaces/${PINECONE_NAMESPACE}/documents/upsert`, {
        documents: [{ _id: entry.id, chunk_text: entry.text, ts: entry.ts }],
      });
    } catch (err) {
      console.error('Pinecone save failed, kept in local memory:', err.message);
    }
  }
  return entry;
}

async function recall(query, k = 5) {
  const local = searchLocal(query, k);
  if (!PINECONE_HOST) return local;
  let remote = [];
  try {
    const data = await pineconeRequest('POST', `/namespaces/${PINECONE_NAMESPACE}/documents/search`, {
      score_by: [{ type: 'embed', fields: ['chunk_text'], query }],
      top_k: k,
      include_fields: ['chunk_text', 'ts'],
    });
    const hits = data?.matches || data?.documents || data?.results || data?.hits || [];
    remote = hits.map((h) => {
      const f = h.fields || h;
      return { text: f.chunk_text || '', ts: f.ts || 0 };
    }).filter((m) => m.text);
  } catch (err) {
    console.error('Pinecone recall failed, using local memory:', err.message);
  }
  // Merge both sources so a memory is found even before Pinecone finishes indexing it.
  const seen = new Set();
  const merged = [];
  for (const m of [...remote, ...local]) {
    if (!seen.has(m.text)) {
      seen.add(m.text);
      merged.push(m);
    }
  }
  return merged.slice(0, k);
}

// ---------- Conversation ----------

const conversation = []; // recent turns, kept in RAM and trimmed

function requireConfigured(name, value) {
  if (!value) throw new Error(`${name} is not set. Configure the connector and restart the agent.`);
}

async function chat(message) {
  requireConfigured('LLM_BASE_URL', LLM_BASE_URL);
  requireConfigured('LLM_MODEL', LLM_MODEL);

  const memories = await recall(message, 5);
  const memoryBlock = memories.length
    ? memories
        .map((m) => `- (${new Date(m.ts).toISOString().slice(0, 10)}) ${m.text}`)
        .join('\n')
    : '(no relevant memories yet)';

  const system = [
    'You are a friendly personal agent. You remember things the user tells you across days.',
    'Use the memories below when relevant. Do not invent memories.',
    'Keep spoken answers short and natural (1-3 sentences) because they may be read aloud.',
    '',
    'Relevant memories:',
    memoryBlock,
  ].join('\n');

  conversation.push({ role: 'user', content: message });
  while (conversation.length > 12) conversation.shift();

  let reply;
  if (LLM_BASE_URL.includes('/gateway/gemini/')) {
    // Sprites Gemini connector: native Gemini API. The gateway adds the key,
    // so no Authorization header is sent from the Sprite.
    const res = await fetch(`${LLM_BASE_URL}/v1beta/models/${LLM_MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: conversation.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
      }),
    });
    if (!res.ok) throw new Error(`LLM ${res.status}: ${await res.text()}`);
    const data = await res.json();
    reply =
      data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim() || '(no reply)';
  } else {
    // OpenAI-compatible endpoint (for example, a direct provider with LLM_API_KEY).
    const res = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Set as a Fly secret (LLM_API_KEY), never in fly.toml or the code.
        ...(LLM_API_KEY ? { Authorization: `Bearer ${LLM_API_KEY}` } : {}),
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [{ role: 'system', content: system }, ...conversation],
      }),
    });
    if (!res.ok) throw new Error(`LLM ${res.status}: ${await res.text()}`);
    const data = await res.json();
    reply = data.choices?.[0]?.message?.content?.trim() || '(no reply)';
  }

  conversation.push({ role: 'assistant', content: reply });

  // Store what the user said as a memory so it can be recalled later.
  await remember(message);

  return { reply, memoriesUsed: memories.map((m) => m.text) };
}

// ---------- Voice (Deepgram via connector) ----------

async function transcribe(audio, contentType) {
  requireConfigured('DEEPGRAM_BASE_URL', DEEPGRAM_BASE_URL);
  const res = await fetch(`${DEEPGRAM_BASE_URL}/v1/listen?model=nova-3&smart_format=true`, {
    method: 'POST',
    headers: { 'Content-Type': contentType || 'audio/webm' },
    body: audio,
  });
  if (!res.ok) throw new Error(`Deepgram STT ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.results?.channels?.[0]?.alternatives?.[0]?.transcript || '';
}

async function speak(text) {
  requireConfigured('DEEPGRAM_BASE_URL', DEEPGRAM_BASE_URL);
  const res = await fetch(`${DEEPGRAM_BASE_URL}/v1/speak?model=aura-2-thalia-en`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`Deepgram TTS ${res.status}: ${await res.text()}`);
  return Buffer.from(await res.arrayBuffer());
}

// ---------- HTTP server ----------

function readBody(req, limit = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Request too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/api/status') {
      return send(res, 200, {
        llm: Boolean(LLM_BASE_URL && LLM_MODEL),
        voice: Boolean(DEEPGRAM_BASE_URL),
        pinecone: Boolean(PINECONE_HOST),
        memories: loadMemories().length,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const { message } = JSON.parse((await readBody(req)).toString() || '{}');
      if (!message || typeof message !== 'string') return send(res, 400, { error: 'message required' });
      return send(res, 200, await chat(message.slice(0, 4000)));
    }

    if (req.method === 'POST' && url.pathname === '/api/transcribe') {
      const text = await transcribe(await readBody(req), req.headers['content-type']);
      return send(res, 200, { text });
    }

    if (req.method === 'POST' && url.pathname === '/api/speak') {
      const { text } = JSON.parse((await readBody(req)).toString() || '{}');
      if (!text) return send(res, 400, { error: 'text required' });
      const audio = await speak(String(text).slice(0, 2000));
      return send(res, 200, audio, 'audio/mpeg');
    }

    if (req.method === 'GET') {
      const file = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
      const full = path.join(PUBLIC_DIR, path.normalize(file));
      if (full.startsWith(PUBLIC_DIR) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        return send(res, 200, fs.readFileSync(full), MIME[path.extname(full)] || 'application/octet-stream');
      }
    }

    send(res, 404, { error: 'not found' });
  } catch (err) {
    console.error(err);
    send(res, 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Hack-mas agent listening on http://${HOST}:${PORT}`);
});
