import assert from 'node:assert/strict';
import { once } from 'node:events';
import app from '../src/server.js';

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

async function getJson(path) {
  const response = await fetch(base + path);
  const body = await response.json();
  if (!response.ok) {
    throw new Error(`${path} -> HTTP ${response.status}: ${body.error || 'unknown error'}`);
  }
  return body;
}

try {
  const search = await getJson('/api/search?type=movie&title=Ratatouille&year=2007');
  assert.ok(Array.isArray(search.list) && search.list.length === 1);

  const item = search.list[0];
  assert.match(item.id, /^[A-Za-z0-9_-]+$/);
  assert.equal(item.mid, item.id);
  assert.equal(item.box_type, 1);
  console.log(`search  -> shareKey ${item.id}`);

  const id = await getJson(`/api/febbox/id?id=${encodeURIComponent(item.id)}&type=1`);
  assert.equal(id.febBoxId, item.id);
  console.log('id      -> share key accepted');

  const files = await getJson(
    `/api/febbox/files?shareKey=${encodeURIComponent(item.id)}&parent_id=0`
  );
  assert.ok(Array.isArray(files) && files.length > 0);

  const video = files.find((file) => file && !Number(file.is_dir) && file.fid !== undefined);
  assert.ok(video, 'expected at least one video file in the share root');
  console.log(`files   -> ${files.length} entries; using fid ${video.fid}`);

  const links = await getJson(
    `/api/febbox/links?shareKey=${encodeURIComponent(item.id)}&fid=${encodeURIComponent(video.fid)}`
  );
  assert.ok(Array.isArray(links) && links.length > 0);
  assert.ok(links.every((link) => link && typeof link.url === 'string' && /^https?:/i.test(link.url)));
  const qualities = links.map((link) => link.quality || link.name || 'unknown');
  console.log(`links   -> ${links.length} qualities: ${qualities.join(', ')}`);
  console.log('LIVE FLOW OK');
} finally {
  server.close();
}
