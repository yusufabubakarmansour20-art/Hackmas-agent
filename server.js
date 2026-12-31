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
const BOX_FOLDER_ID = process.env.BOX_FOLDER_ID || '';   // the only Box folder the agent may list, read, or write
const BOX_BASE_URL = process.env.BOX_BASE_URL || '';      // Box connector gateway, e.g. http://sprite.internal/v1/gateway/box/<id>

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- Visitors: each browser gets private memory and chat history ----------

// The page sends a random ID it keeps in localStorage. Anything malformed becomes 'anon'.
function visitorOf(req) {
  const raw = String(req.headers['x-visitor-id'] || '');
  return /^[A-Za-z0-9-]{8,64}$/.test(raw) ? raw : 'anon';
}

function memFile(who) {
  return who === 'anon' ? MEM_FILE : path.join(DATA_DIR, `memories-${who}.json`);
}

function nsFor(who) {
  return who === 'anon' ? PINECONE_NAMESPACE : `${PINECONE_NAMESPACE}-${who.slice(0, 36)}`;
}

const conversations = new Map(); // visitor -> recent turns, kept in RAM
function convFor(who) {
  if (!conversations.has(who)) conversations.set(who, []);
  return conversations.get(who);
}

// ---------- Local memory (lives on the Sprite's durable disk) ----------

function loadMemories(who = 'anon') {
  try {
    return JSON.parse(fs.readFileSync(memFile(who), 'utf8'));
  } catch {
    return [];
  }
}

function saveMemories(list, who = 'anon') {
  fs.writeFileSync(memFile(who), JSON.stringify(list, null, 2));
}

function tokens(s) {
  return new Set(
    s.toLowerCase().split(/[^a-z0-9']+/).filter((w) => w.length > 2)
  );
}

// Simple keyword retrieval for local mode; Pinecone replaces this when configured.
function searchLocal(query, k = 5, who = 'anon') {
  const q = tokens(query);
  const all = loadMemories(who);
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

async function remember(text, who = 'anon') {
  const entry = { id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, text, ts: Date.now() };
  const all = loadMemories(who);
  all.push(entry);
  saveMemories(all, who);
  if (PINECONE_HOST) {
    // Documents API: the index embeds chunk_text on write (integrated embedding).
    try {
      await pineconeRequest('POST', `/namespaces/${nsFor(who)}/documents/upsert`, {
        documents: [{ _id: entry.id, chunk_text: entry.text, ts: entry.ts }],
      });
    } catch (err) {
      console.error('Pinecone save failed, kept in local memory:', err.message);
    }
  }
  return entry;
}

// One Pinecone search. mode 'embed' = meaning, 'text' = exact keywords (BM25).
async function pineconeSearch(mode, query, k, namespace = PINECONE_NAMESPACE) {
  const data = await pineconeRequest('POST', `/namespaces/${namespace}/documents/search`, {
    score_by: [{ type: mode, fields: ['chunk_text'], query }],
    top_k: k,
    include_fields: ['chunk_text', 'ts', 'file_id', 'file_name', 'chunk_index'],
  });
  const hits = data?.matches || data?.documents || data?.results || data?.hits || [];
  return hits
    .map((h) => {
      const f = h.fields || h;
      return { text: f.chunk_text || '', ts: f.ts || 0, file_id: f.file_id, file_name: f.file_name, chunk_index: f.chunk_index };
    })
    .filter((m) => m.text);
}

// Merge ranked lists with reciprocal rank fusion. key(m) identifies a result.
function fuse(lists, key, limit) {
  const scores = new Map();
  const items = new Map();
  for (const { list, weight } of lists) {
    list.forEach((m, rank) => {
      const id = key(m);
      scores.set(id, (scores.get(id) || 0) + weight / (60 + rank + 1));
      if (!items.has(id)) items.set(id, m);
    });
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => items.get(id));
}

// Hybrid recall: meaning search and keyword search, merged with reciprocal rank fusion (RRF).
// A memory that ranks well in either list rises to the top. Local keyword memory is merged in too,
// so a memory is found even before Pinecone finishes indexing it.
async function recall(query, k = 5, who = 'anon') {
  const local = searchLocal(query, k, who);
  if (!PINECONE_HOST) return local.map((m) => ({ text: m.text, ts: m.ts, via: ['local'] }));

  const [byMeaning, byKeyword] = await Promise.all([
    pineconeSearch('embed', query, k * 2, nsFor(who)).catch((err) => {
      console.error('Pinecone meaning search failed:', err.message);
      return [];
    }),
    pineconeSearch('text', query, k * 2, nsFor(who)).catch((err) => {
      console.error('Pinecone keyword search failed:', err.message);
      return [];
    }),
  ]);

  // Merge all three lists with reciprocal rank fusion, and remember which search found each memory.
  const found = new Map();
  const add = (list, via, weight) =>
    list.forEach((m, rank) => {
      const e = found.get(m.text) || { text: m.text, ts: m.ts, via: new Set(), score: 0 };
      e.score += weight / (60 + rank + 1);
      e.via.add(via);
      found.set(m.text, e);
    });
  add(byMeaning, 'meaning', 1);
  add(byKeyword, 'keyword', 1);
  add(local, 'local', 0.5);
  return [...found.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map((e) => ({ text: e.text, ts: e.ts, via: [...e.via] }));
}

// ---------- Model helper (used for answers about Box files) ----------

async function askModel(system, messages) {
  requireConfigured('LLM_BASE_URL', LLM_BASE_URL);
  requireConfigured('LLM_MODEL', LLM_MODEL);
  if (LLM_BASE_URL.includes('/gateway/gemini/')) {
    const res = await fetch(`${LLM_BASE_URL}/v1beta/models/${LLM_MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
      }),
    });
    if (!res.ok) throw new Error(`LLM ${res.status}: ${await res.text()}`);
    const data = await res.json();
    return data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim() || '(no reply)';
  }
  const res = await fetch(`${LLM_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(LLM_API_KEY ? { Authorization: `Bearer ${LLM_API_KEY}` } : {}),
    },
    body: JSON.stringify({
      model: LLM_MODEL,
      messages: [{ role: 'system', content: system }, ...messages],
    }),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content?.trim() || '(no reply)';
}

// ---------- Box (files via the Sprites Box connector) ----------

function requireBox() {
  if (!BOX_BASE_URL) throw new Error('Box is not connected to this Sprite yet.');
  if (!/^\d+$/.test(BOX_FOLDER_ID)) throw new Error('The Box demo folder is not set (BOX_FOLDER_ID).');
}

async function boxListFiles() {
  requireBox();
  const res = await fetch(`${BOX_BASE_URL}/2.0/folders/${BOX_FOLDER_ID}/items?limit=50&fields=id,name,type`);
  if (!res.ok) throw new Error(`Box list ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return (data.entries || []).map((e) => ({ id: e.id, name: e.name, type: e.type }));
}

async function boxReadFile(fileId, maxChars = 30000) {
  requireBox();
  if (!/^\d+$/.test(fileId)) throw new Error('That does not look like a Box file ID (digits only).');
  // Only files inside the demo folder may be read.
  const info = await fetch(`${BOX_BASE_URL}/2.0/files/${fileId}?fields=id,name,parent`);
  if (!info.ok) throw new Error(`Box lookup ${info.status}: ${await info.text()}`);
  const meta = await info.json();
  if (String(meta.parent?.id) !== BOX_FOLDER_ID) {
    throw new Error('That file is not in the Hackmas Demo folder, so I cannot read it.');
  }
  const res = await fetch(`${BOX_BASE_URL}/2.0/files/${fileId}/content`);
  if (!res.ok) throw new Error(`Box read ${res.status}: ${await res.text()}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.includes(0)) throw new Error('That looks like a binary file. Upload a plain text file (.txt or .md) to read it.');
  return { name: meta.name, text: buf.toString('utf8').slice(0, maxChars) };
}

async function boxSaveChat(who) {
  requireBox();
  const conversation = convFor(who);
  if (!conversation.length) throw new Error('There is no chat to save yet. Say something first.');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const body = [
    `Hack-mas agent chat, saved ${new Date().toISOString()}`,
    '',
    ...conversation.map((m) => `${m.role === 'user' ? 'You' : 'Agent'}: ${m.content}`),
    '',
  ].join('\n');
  const form = new FormData();
  // Attributes must come before the file part.
  form.append('attributes', JSON.stringify({ name: `hackmas-chat-${stamp}.txt`, parent: { id: BOX_FOLDER_ID } }));
  form.append('file', new Blob([body], { type: 'text/plain' }), `hackmas-chat-${stamp}.txt`);
  const res = await fetch(`${BOX_BASE_URL}/upload/files/content`, { method: 'POST', body: form });
  if (!res.ok) throw new Error(`Box upload ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const file = data.entries?.[0];
  return { id: file?.id, name: file?.name };
}

// ---------- Box files in Pinecone (hybrid search across many documents) ----------

const BOX_NAMESPACE = 'box-docs';

function requirePinecone() {
  if (!PINECONE_HOST) throw new Error('Pinecone is not connected to this Sprite yet.');
}

// Split text into chunks of about `size` characters, breaking on paragraphs where possible.
function chunkText(text, size = 900) {
  const paras = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let cur = '';
  for (const p of paras) {
    for (let i = 0; i < p.length; i += size) {
      const piece = p.slice(i, i + size);
      if (cur && (cur + '\n\n' + piece).length > size) {
        chunks.push(cur);
        cur = piece;
      } else {
        cur = cur ? cur + '\n\n' + piece : piece;
      }
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

async function boxIndexFile(fileId) {
  requireBox();
  requirePinecone();
  const { name, text } = await boxReadFile(fileId, 200000);
  const chunks = chunkText(text);
  if (!chunks.length) throw new Error('That file has no text to index.');
  // Upsert in batches (Pinecone caps embedded upserts at 96 documents).
  for (let i = 0; i < chunks.length; i += 50) {
    const documents = chunks.slice(i, i + 50).map((c, j) => ({
      _id: `box-${fileId}-${i + j}`,
      chunk_text: c,
      file_id: String(fileId),
      file_name: name,
      chunk_index: i + j,
    }));
    await pineconeRequest('POST', `/namespaces/${BOX_NAMESPACE}/documents/upsert`, { documents });
  }
  return { name, chunks: chunks.length };
}

async function boxAskIndexed(question) {
  requirePinecone();
  const [byMeaning, byKeyword] = await Promise.all([
    pineconeSearch('embed', question, 8, BOX_NAMESPACE).catch(() => []),
    pineconeSearch('text', question, 8, BOX_NAMESPACE).catch(() => []),
  ]);
  const top = fuse(
    [{ list: byMeaning, weight: 1 }, { list: byKeyword, weight: 1 }],
    (m) => `${m.file_id}-${m.chunk_index}`,
    4
  );
  if (!top.length) return "I couldn't find that in your indexed Box files. Index a file first with: index box file <id>.";
  const excerpts = top.map((m) => `[${m.file_name}]\n${m.text}`).join('\n\n');
  const system = [
    'Answer the question using only the Box excerpts below. Name the file you used, in brackets.',
    'If the answer is not in the excerpts, say so. Keep spoken answers short (1-3 sentences).',
    '',
    'Excerpts:',
    excerpts,
  ].join('\n');
  return await askModel(system, [{ role: 'user', content: question }]);
}

// Box commands typed in chat. Returns null when the message is not a Box command.
async function boxCommand(message, who) {
  const text = message.trim();
  if (/\b(save|store|upload|back ?up)\b.*\b(chat|conversation)\b.*\bbox\b/i.test(text)) {
    try {
      const saved = await boxSaveChat(who);
      return `Saved this chat to Box as "${saved.name}" (file ID ${saved.id}).`;
    } catch (err) {
      return `I could not save to Box: ${err.message}`;
    }
  }
  const index = text.match(/index\s+box\s+file\s+(\d+)/i);
  if (index) {
    try {
      const done = await boxIndexFile(index[1]);
      return `Indexed "${done.name}" into Pinecone (${done.chunks} ${done.chunks === 1 ? 'chunk' : 'chunks'}). You can now ask about it with: ask my box files: <question>`;
    } catch (err) {
      return `I could not index that Box file: ${err.message}`;
    }
  }
  const indexedAsk = text.match(/^(?:ask|search|query)\s+(?:my\s+)?box(?:\s+files?)?\s*[:,-]?\s*([\s\S]+)/i);
  if (indexedAsk) {
    try {
      return await boxAskIndexed(indexedAsk[1].trim());
    } catch (err) {
      return `I could not search your Box files: ${err.message}`;
    }
  }
  const ask = text.match(/box\s+file\s+(\d+)\s*[:,-]?\s*([\s\S]*)/i);
  if (ask) {
    try {
      const { text: fileText } = await boxReadFile(ask[1]);
      const question = ask[2].trim() || 'Summarize this file in three sentences.';
      const system = [
        'Answer the question using only the Box file text below. If the answer is not in the file, say so.',
        'Keep spoken answers short and natural (1-3 sentences).',
        '',
        'Box file text:',
        fileText,
      ].join('\n');
      return await askModel(system, [{ role: 'user', content: question }]);
    } catch (err) {
      return `I could not read that Box file: ${err.message}`;
    }
  }
  if (/\b(list|show|what)\b.*\bbox\b.*\b(files?|folder|items?|in)\b|\bmy box\b/i.test(text)) {
    try {
      const files = await boxListFiles();
      if (!files.length) return 'The Hackmas Demo folder in Box is empty.';
      return 'Files in the Hackmas Demo folder:\n' + files.map((f) => `- ${f.name} (ID ${f.id}, ${f.type})`).join('\n');
    } catch (err) {
      return `I could not list Box files: ${err.message}`;
    }
  }
  return null;
}

// Questions and requests are not memories. Only statements are stored.
function isStatement(text) {
  const t = text.trim();
  if (t.length < 8 || t.endsWith('?')) return false;
  return !/^(what|who|when|where|which|how|why|do|does|did|is|are|am|was|were|can|could|would|should|tell|show|list|remind|find|search)\b/i.test(t);
}

// ---------- Conversation ----------


function requireConfigured(name, value) {
  if (!value) throw new Error(`${name} is not set. Configure the connector and restart the agent.`);
}

async function chat(message, who = 'anon', mode = 'classic') {
  const conversation = convFor(who);
  const boxReply = await boxCommand(message, who);
  if (boxReply !== null) {
    conversation.push({ role: 'user', content: message });
    conversation.push({ role: 'assistant', content: boxReply });
    while (conversation.length > 12) conversation.shift();
    return { reply: boxReply, memoriesUsed: [], box: true };
  }
  requireConfigured('LLM_BASE_URL', LLM_BASE_URL);
  requireConfigured('LLM_MODEL', LLM_MODEL);

  const memories = await recall(message, 5, who);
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
    ...(mode === 'sweater'
      ? ['', 'Persona: you are a cheerfully over-the-top holiday agent wearing an ugly Christmas sweater.',
         'Open with a festive exclamation and include exactly one holiday pun in every reply.',
         'When you use a remembered fact, say you have stitched it into the sweater.',
         'Keep it to 1-3 short sentences so it reads well aloud. Stay accurate and never invent memories.']
      : []),
  ].join('\n');

  const history = [...conversation, { role: 'user', content: message }];

  let reply;
  if (LLM_BASE_URL.includes('/gateway/gemini/')) {
    // Sprites Gemini connector: native Gemini API. The gateway adds the key,
    // so no Authorization header is sent from the Sprite.
    const res = await fetch(`${LLM_BASE_URL}/v1beta/models/${LLM_MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: history.map((m) => ({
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
        messages: [{ role: 'system', content: system }, ...history],
      }),
    });
    if (!res.ok) throw new Error(`LLM ${res.status}: ${await res.text()}`);
    const data = await res.json();
    reply = data.choices?.[0]?.message?.content?.trim() || '(no reply)';
  }

  // Only save after a successful reply, so a failed call leaves no half-turn behind.
  conversation.push({ role: 'user', content: message });
  conversation.push({ role: 'assistant', content: reply });
  while (conversation.length > 12) conversation.shift();

  // Store statements the user made so they can be recalled later. Questions are not facts.
  // saved is set only when this message was stored in memory on this turn.
  const saved = isStatement(message) ? await remember(message, who) : null;

  return {
    reply,
    memoriesUsed: memories.map((m) => m.text),
    memoryDetails: memories.map((m) => ({ text: m.text, via: m.via })),
    saved: saved ? { id: saved.id, text: saved.text } : null,
  };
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
        box: Boolean(BOX_BASE_URL && BOX_FOLDER_ID),
        memories: loadMemories(visitorOf(req)).length,
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/memories') {
      // This visitor's own memories only, newest first. Used by the memory sweater.
      const list = loadMemories(visitorOf(req)).slice(-60).reverse().map((m) => ({ id: m.id, text: m.text, ts: m.ts }));
      return send(res, 200, { memories: list });
    }

    if (req.method === 'DELETE' && url.pathname === '/api/memories') {
      // Removes one memory for this visitor, from the local file and from Pinecone.
      const who = visitorOf(req);
      const id = url.searchParams.get('id') || '';
      if (!id) return send(res, 400, { error: 'id required' });
      const before = loadMemories(who);
      const after = before.filter((m) => m.id !== id);
      if (after.length === before.length) return send(res, 404, { error: 'memory not found' });
      saveMemories(after, who);
      // Also clear this visitor's recent chat, so the agent cannot repeat the forgotten fact.
      conversations.delete(who);
      if (PINECONE_HOST) {
        try {
          await pineconeRequest('POST', `/namespaces/${nsFor(who)}/documents/delete`, { ids: [id] });
        } catch (err) {
          console.error('Pinecone delete failed, removed from local memory:', err.message);
        }
      }
      return send(res, 200, { deleted: id, chatCleared: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const { message } = JSON.parse((await readBody(req)).toString() || '{}');
      if (!message || typeof message !== 'string') return send(res, 400, { error: 'message required' });
      const mode = req.headers['x-mode'] === 'sweater' ? 'sweater' : 'classic';
      return send(res, 200, await chat(message.slice(0, 4000), visitorOf(req), mode));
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

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`Hack-mas agent listening on http://${HOST}:${PORT}`);
  });
}

module.exports = { chunkText, isStatement, fuse, visitorOf, nsFor, searchLocal, remember, recall };
