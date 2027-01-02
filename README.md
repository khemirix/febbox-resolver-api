# FebBox Resolver API

A simplified replacement for the KTV Showbox backend. It finds the first FebBox
share result through the existing 4get Startpage service, then reuses the
existing FebBox file-list and quality-link logic.

## How it works

1. `GET /api/search` builds `site:febbox.com/share/ "TITLE" "YEAR"`.
2. It asks `SEARCH_SERVICE_URL` (`/api/v1/web?s=...&scraper=startpage`).
3. It inspects **only `web[0]`**. There is no fallback to later results.
4. It accepts only an exact `febbox.com` or `www.febbox.com` `/share/<key>` URL.
5. It returns the share key as both `id` and `mid`; no token system is used.
6. `/api/febbox/id` validates the share key and returns it as `febBoxId`.
7. `/api/febbox/files` and `/api/febbox/links` reuse the existing FebBox UI API
   logic, including the bundled session cookie and JSDOM link parsing.

## Endpoints

| Endpoint | Response |
| --- | --- |
| `GET /api/health` | `{ "ok": true, "febboxAuthConfigured": true }` |
| `GET /api/search?type=movie\|tv&title=TITLE&year=YEAR` | `{ "list": [{ "id", "mid", "title", "year", "box_type" }] }` |
| `GET /api/febbox/id?id=SHARE_KEY&type=1\|2` | `{ "febBoxId": "SHARE_KEY" }` |
| `GET /api/febbox/files?shareKey=SHARE_KEY&parent_id=0` | FebBox file array |
| `GET /api/febbox/links?shareKey=SHARE_KEY&fid=FILE_ID` | Array of `{url, quality, name, size, speed}` |
| `GET /api/subtitles/search?imdb=tt...&type=movie\|tv&season=&episode=` | `{ "subtitle": ... }` |
| `GET /api/subtitles/file?url=...` | WebVTT text |

Errors use `{ "error": "..." }` with a non-2xx status.

## Configuration

Server/search environment variables:

| Variable | Default |
| --- | --- |
| `PORT` | `3000` |
| `SEARCH_SERVICE_URL` | `https://febbox-search-searxng.onrender.com` |
| `SEARCH_TIMEOUT_MS` | `18000` (clamped to 1000-60000) |
| `SUPABASE_URL` + `SUPABASE_SECRET_KEY` / `SUPABASE_SERVICE_ROLE_KEY` | Used to read the shared `public.febbox_auth_settings` row (same Supabase project as the existing library tables). |
| `FEBBOX_COOKIE_FILE` | Optional local-only fallback file path; default `.secrets/febbox-cookie.txt`. |
| `FEBBOX_SESSION_COOKIE` | Legacy fallback only. Prefer the shared Supabase row. Never commit the actual value. |

Supabase (optional, primary search source; 4get remains fallback):

| Variable | Notes |
| --- | --- |
| `SUPABASE_URL` | Supabase project URL (same project as the key). |
| `SUPABASE_SECRET_KEY` | **Preferred.** New Supabase secret key (`sb_secret_...`). Sent as `apikey` header only (no `Authorization: Bearer`). |
| `SUPABASE_SERVICE_ROLE_KEY` | Legacy JWT service-role key (backward compatible). Sent as `apikey` + `Authorization: Bearer`. |
| `SUPABASE_KEY` / `SUPABASE_ANON_KEY` | Optional fallbacks supported by code. Legacy JWT-style keys also sent as `apikey` + `Authorization: Bearer`. |
| `SUPABASE_TIMEOUT_MS` | Optional. Default `8000` (clamped 500-30000). |

Key selection priority: `SUPABASE_SECRET_KEY` > `SUPABASE_SERVICE_ROLE_KEY` > `SUPABASE_KEY` > `SUPABASE_ANON_KEY`.

The FebBox session cookie is read from the shared Supabase row
`public.febbox_auth_settings` first, then from the optional local-only cookie
file, and finally from the legacy `FEBBOX_SESSION_COOKIE` environment fallback.
The resolver checks for updates every 15 seconds; changing the database row does
not require a service redeploy. The cookie is never logged or returned by the API.

Apply migration `202701020001_centralized_febbox_auth.sql` from the
`febcloud-library-worker` repository once, then set the shared row in the
Supabase SQL Editor. See that repository's README for the exact SQL.

## Run

```bash
npm install
npm start
```

## Tests

```bash
npm test        # offline unit and endpoint-shape tests
npm run test:live  # real 4get search -> shareKey -> files -> links
```

The live test prints only the share key, counts, and quality labels. It does not
print signed media URLs or the FebBox cookie.
