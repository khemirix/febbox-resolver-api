import FebboxAPI from '../src/FebBoxApi.js';
import { normalizeTitleForMatch } from '../src/validation.js';

const SUPABASE_URL = required('SUPABASE_URL').replace(/\/$/, '');
const SUPABASE_KEY = String(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
if (!SUPABASE_KEY) throw new Error('Missing SUPABASE_SECRET_KEY or SUPABASE_SERVICE_ROLE_KEY');
const MOVIES_SHARE = process.env.FEBCLOUD_MOVIES_SHARE || 'HVbn4ZWC';
const TV_SHARE = process.env.FEBCLOUD_TV_SHARE || 'zvt3iF7k';
const api = new FebboxAPI();

function required(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}
function authHeaders(extra = {}) {
  const h = { apikey: SUPABASE_KEY, Accept: 'application/json', ...extra };
  if (!SUPABASE_KEY.startsWith('sb_secret_')) h.Authorization = `Bearer ${SUPABASE_KEY}`;
  return h;
}
async function supabase(path, options = {}) {
  const response = await fetch(SUPABASE_URL + path, {
    ...options,
    headers: authHeaders(options.headers || {}),
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) throw new Error(`Supabase HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  if (response.status === 204) return [];
  const text = await response.text();
  return text ? JSON.parse(text) : [];
}
function isDir(file) { return Number(file?.is_dir) === 1; }
function fid(file) {
  const value = String(file?.fid ?? '').trim();
  return /^\d+$/.test(value) && value !== '0' ? value : null;
}
function name(file) { return String(file?.file_name || file?.name || file?.filename || '').trim(); }
function isVideo(file) { return !isDir(file) && !!fid(file) && /\.(mp4|mkv|m4v|avi|mov|webm|ts)$/i.test(name(file)); }
function parseEpisode(value, seasonHint) {
  const text = String(value || '');
  let m = /\bs\s*0*(\d{1,3})\s*[-_. ]?e\s*0*(\d{1,4})\b/i.exec(text);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = /\b0*(\d{1,3})\s*[x×]\s*0*(\d{1,4})\b/i.exec(text);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = /\b(?:episode|ep|e)\s*[-_. ]?0*(\d{1,4})\b/i.exec(text);
  if (m && Number.isInteger(seasonHint)) return { season: seasonHint, episode: Number(m[1]) };
  return null;
}
function folderYear(value) {
  const m = /^\s*(19\d{2}|20\d{2})\s*$/.exec(String(value || ''));
  return m ? Number(m[1]) : null;
}
async function list(shareKey, parentId = 0) {
  return api.getFileList(shareKey, parentId);
}
async function loadCatalog() {
  const all = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await supabase('/rest/v1/movies?select=tmdb_id,title,year,media_type,normalized_title&order=tmdb_id.asc&limit=1000&offset=' + offset);
    all.push(...page);
    if (page.length < 1000) break;
  }
  const byKey = new Map();
  for (const row of all) {
    if (!row.tmdb_id || !row.title || !['movie', 'tv'].includes(row.media_type)) continue;
    const year = row.year == null ? '' : String(row.year);
    const key = [row.media_type, year, normalizeTitleForMatch(row.title)].join('|');
    if (!byKey.has(key)) byKey.set(key, row);
  }
  console.log(`Loaded ${byKey.size} TMDB catalog entries`);
  return byKey;
}
function matchTitle(catalog, mediaType, year, title) {
  const cleanedTitle = String(title || '').replace(/\\s*\\((?:19|20)\\d{2}\\)\\s*$/, '').trim();
  const normalized = normalizeTitleForMatch(cleanedTitle);
  if (!normalized) return null;
  return catalog.get([mediaType, String(year), normalized].join('|')) ||
    catalog.get([mediaType, '', normalized].join('|')) || null;
}
async function upsertRows(rows) {
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += 200) {
    const batch = rows.slice(i, i + 200);
    await supabase('/rest/v1/febcloud_library_files?on_conflict=share_key,file_id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(batch)
    });
  }
}
async function scanLibrary({ shareKey, libraryType, mediaType, catalog }) {
  console.log(`Scanning ${libraryType} share ${shareKey}`);
  const scanStartedAt = new Date().toISOString();
  const root = await list(shareKey);
  let discovered = 0, matched = 0, unmatched = 0;
  const rows = [];

  for (const yearFolder of root.filter((entry) => isDir(entry) && folderYear(name(entry)))) {
    const year = folderYear(name(yearFolder));
    const titleFolders = (await list(shareKey, fid(yearFolder))).filter(isDir);
    for (const titleFolder of titleFolders) {
      const title = name(titleFolder);
      const media = matchTitle(catalog, mediaType, year, title);
      if (!media) { unmatched++; continue; }
      const children = await list(shareKey, fid(titleFolder));
      const videoFiles = [];
      if (mediaType === 'movie') {
        videoFiles.push(...children.filter(isVideo).map((file) => ({ file, season: null, episode: null })));
      } else {
        for (const seasonFolder of children.filter(isDir)) {
          const seasonMatch = /(?:season|series|s)\s*0*(\d{1,3})/i.exec(name(seasonFolder));
          const season = seasonMatch ? Number(seasonMatch[1]) : null;
          if (season === null) continue;
          const episodes = await list(shareKey, fid(seasonFolder));
          for (const file of episodes.filter(isVideo)) {
            const parsed = parseEpisode(name(file), season);
            if (parsed) videoFiles.push({ file, season: parsed.season, episode: parsed.episode });
          }
        }
      }

      if (!videoFiles.length) { unmatched++; continue; }
      matched++;
      for (const item of videoFiles) {
        const fileId = fid(item.file);
        if (!fileId) continue;
        discovered++;
        rows.push({
          tmdb_id: Number(media.tmdb_id),
          media_type: mediaType,
          title: media.title,
          year: media.year == null ? year : Number(media.year),
          share_key: shareKey,
          folder_id: Number(fid(titleFolder)),
          file_id: Number(fileId),
          file_name: name(item.file),
          file_size: Number(item.file.file_size) || null,
          season_number: item.season,
          episode_number: item.episode,
          library_type: libraryType,
          scanned_at: new Date().toISOString()
        });
      }
    }
  }
  await upsertRows(rows);
  // Remove stale rows for this share only after the full traversal and upsert succeeded.
  await supabase('/rest/v1/febcloud_library_files?share_key=eq.' + encodeURIComponent(shareKey) +
    '&scanned_at=lt.' + encodeURIComponent(scanStartedAt), { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
  console.log(`${libraryType}: matched folders=${matched}, unmatched folders=${unmatched}, video files indexed=${discovered}`);
  return { matched, unmatched, discovered };
}

async function main() {
  if (!process.env.FEBBOX_SESSION_COOKIE) throw new Error('Missing FEBBOX_SESSION_COOKIE');
  const catalog = await loadCatalog();
  const movie = await scanLibrary({ shareKey: MOVIES_SHARE, libraryType: 'movies', mediaType: 'movie', catalog });
  const tv = await scanLibrary({ shareKey: TV_SHARE, libraryType: 'tv', mediaType: 'tv', catalog });
  console.log('FEBCloud scan complete', { movie, tv });
}
main().catch((error) => { console.error('FEBCloud scanner failed:', error.message); process.exitCode = 1; });
