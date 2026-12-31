// Run with: npm test   (Node 18+, no installs needed)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Use a throwaway data folder and no connectors, so the tests never touch the network.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hackmas-test-'));
delete process.env.PINECONE_HOST;
delete process.env.BOX_BASE_URL;

const { chunkText, isStatement, fuse, visitorOf, nsFor, searchLocal, remember } = require('../server.js');

test('chunkText keeps every chunk under the size limit', () => {
  const para = 'Mama Put Catering delivers jollof rice for forty guests. '.repeat(40);
  const text = `${para}\n\n${para}`;
  const chunks = chunkText(text, 500);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= 500, `chunk too long: ${c.length}`);
});

test('chunkText returns nothing for empty text and one chunk for short text', () => {
  assert.deepEqual(chunkText(''), []);
  assert.equal(chunkText('Short note.').length, 1);
});

test('isStatement saves facts and skips questions and requests', () => {
  assert.equal(isStatement('My favourite colour is blue.'), true);
  assert.equal(isStatement('What is my favourite colour?'), false);
  assert.equal(isStatement('what time is it'), false);
  assert.equal(isStatement('Remind me tomorrow'), false);
  assert.equal(isStatement('ok'), false);
});

test('fuse ranks an item found by both searches above one found by a single search', () => {
  const meaning = [{ text: 'a' }, { text: 'b' }];
  const keyword = [{ text: 'b' }, { text: 'c' }];
  const out = fuse(
    [{ list: meaning, weight: 1 }, { list: keyword, weight: 1 }],
    (m) => m.text,
    3
  );
  assert.equal(out[0].text, 'b');
  assert.equal(out.length, 3);
});

test('visitorOf accepts a valid ID and falls back to anon for anything else', () => {
  const req = (v) => ({ headers: v === undefined ? {} : { 'x-visitor-id': v } });
  assert.equal(visitorOf(req('abcd1234-ef56-7890')), 'abcd1234-ef56-7890');
  assert.equal(visitorOf(req('../../etc/passwd')), 'anon');
  assert.equal(visitorOf(req('short')), 'anon');
  assert.equal(visitorOf(req(undefined)), 'anon');
});

test('each visitor gets a separate Pinecone namespace', () => {
  assert.equal(nsFor('anon'), nsFor('anon'));
  assert.notEqual(nsFor('visitor-one-1234'), nsFor('visitor-two-5678'));
  assert.notEqual(nsFor('visitor-one-1234'), nsFor('anon'));
});

test('local memory is private to each visitor', async () => {
  await remember('My dentist appointment is on Tuesday at three.', 'alice-visitor');
  const mine = searchLocal('dentist appointment', 5, 'alice-visitor');
  const theirs = searchLocal('dentist appointment', 5, 'bob-visitor');
  assert.equal(mine.length, 1);
  assert.equal(theirs.length, 0);
});
