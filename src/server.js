import express from 'express';
import cors from 'cors';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import FebboxAPI, { FEBBOX_AUTH_CONFIGURED } from './FebBoxApi.js';
import { findArabicSubtitle, fetchSubtitleFile } from './SubtitlesAPI.js';
import {
  DEFAULT_SEARCH_SERVICE_URL,
  DEFAULT_SEARCH_TIMEOUT_MS,
  findShareKey
} from './search.js';
import {
  isShareKey,
  normalizeTitle,
  normalizeYear,
  parseBoxType,
  parseMediaType,
  parseNumericId
} from './validation.js';

const app = express();
const febboxAPI = new FebboxAPI();

const port = Number(process.env.PORT) || 3000;
const searchServiceUrl = process.env.SEARCH_SERVICE_URL || DEFAULT_SEARCH_SERVICE_URL;
const searchTimeoutMs = readSearchTimeout();

function readSearchTimeout() {
  const value = Number(process.env.SEARCH_TIMEOUT_MS);
  if (!Number.isFinite(value) || value < 1000) return DEFAULT_SEARCH_TIMEOUT_MS;
  return Math.min(value, 60000);
}

app.use(cors());

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

function sendError(res, error) {
  const status = error && error.status ? error.status : 500;
  res.status(status).json({ error: (error && error.message) || 'Unknown error' });
}

app.get('/', (req, res) => {
  res.send('FebBox resolver API is working!');
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    febboxAuthConfigured: FEBBOX_AUTH_CONFIGURED
  });
});

app.get('/api/search', async (req, res) => {
  const media = parseMediaType(req.query.type);
  if (!media) {
    return res.status(400).json({ error: "Invalid or missing 'type'; expected 'movie' or 'tv'" });
  }

  const title = normalizeTitle(req.query.title);
  if (!title) {
    return res.status(400).json({ error: "Invalid or missing 'title'" });
  }

  const year = normalizeYear(req.query.year);

  try {
    const found = await findShareKey({
      title,
      year,
      serviceUrl: searchServiceUrl,
      timeoutMs: searchTimeoutMs
    });

    res.json({
      list: [
        {
          id: found.shareKey,
          mid: found.shareKey,
          title,
          year: year || '',
          box_type: media.boxType
        }
      ]
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/febbox/id', (req, res) => {
  const { id, type } = req.query;

  if (!isShareKey(id)) {
    return res.status(400).json({ error: "Invalid or missing 'id' share key" });
  }

  if (!parseBoxType(type)) {
    return res.status(400).json({ error: "Invalid or missing 'type'; expected '1' or '2'" });
  }

  res.json({ febBoxId: id });
});

app.get('/api/febbox/files', async (req, res) => {
  const { shareKey } = req.query;

  if (!isShareKey(shareKey)) {
    return res.status(400).json({ error: "Invalid or missing 'shareKey'" });
  }

  const parentId = parseNumericId(req.query.parent_id ?? 0);
  if (parentId === null) {
    return res.status(400).json({ error: "Invalid 'parent_id'" });
  }

  try {
    const files = await febboxAPI.getFileList(shareKey, parentId);
    res.json(files);
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/febbox/links', async (req, res) => {
  const { shareKey } = req.query;

  if (!isShareKey(shareKey)) {
    return res.status(400).json({ error: "Invalid or missing 'shareKey'" });
  }

  const fid = parseNumericId(req.query.fid, { allowZero: false });
  if (fid === null) {
    return res.status(400).json({ error: "Invalid or missing 'fid'" });
  }

  try {
    const links = await febboxAPI.getLinks(shareKey, fid);
    res.json(links);
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/subtitles/search', async (req, res) => {
  const { imdb, type, season, episode } = req.query;
  try {
    const subtitle = await findArabicSubtitle({ imdbId: imdb, type, season, episode });
    res.json({ subtitle });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/subtitles/file', async (req, res) => {
  try {
    const vtt = await fetchSubtitleFile(req.query.url);
    res.set('Content-Type', 'text/vtt; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(vtt);
  } catch (error) {
    sendError(res, error);
  }
});

const isDirectRun =
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  app.listen(port, '0.0.0.0', () => {
    console.log(`FebBox resolver API listening on 0.0.0.0:${port}`);
  });
}

export default app;
