import { JSDOM } from 'jsdom';

// The FebBox session cookie is read from the FEBBOX_SESSION_COOKIE environment
// variable on each instantiation. It is never bundled in source, never logged,
// never returned by the API, and never written to tests or docs.
// Accepts either a raw session token or a complete cookie string beginning with "ui=".
export function getFebboxSessionCookie() {
  return process.env.FEBBOX_SESSION_COOKIE || '';
}

export const FEBBOX_AUTH_CONFIGURED = () => Boolean(getFebboxSessionCookie());

class FebboxAPI {
    constructor() {
        // Keep the legacy entry point for compatibility; redirects are handled
        // manually so the session cookie is deliberately forwarded only within
        // the official FebBox/FebCloud domain family.
        this.baseUrl = 'https://www.febbox.com';
        this.headers = this._getDefaultHeaders();
        this._setAuthCookie(getFebboxSessionCookie());
    }

   // Set the auth cookie for requests
    _setAuthCookie(cookie) {
        if (!cookie) {
            return this;
        }

        const cookieValue = String(cookie).startsWith('ui=') ? String(cookie) : `ui=${cookie}`;
        this.headers.cookie = cookieValue;
        return this;
    }

    // Default headers used for all requests
    _getDefaultHeaders() {
        return {
            'x-requested-with': 'XMLHttpRequest',
            'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
        };
    }

    // Helper method to create the referer header for each request
    _setReferer(shareKey) {
        this.headers.referer = `${this.baseUrl}/share/${shareKey}`;
    }

    // Follow only official FebBox/FebCloud redirects. Native fetch strips
    // Cookie on cross-origin redirects; manual handling lets us preserve the
    // authenticated session across this provider-owned domain migration while
    // refusing to forward it to an unrelated host.
    async _fetchTrusted(url, headers) {
        const allowedHosts = new Set(['febbox.com', 'www.febbox.com', 'febcloud.com', 'www.febcloud.com']);
        let currentUrl = new URL(url);
        const redirects = [];

        for (let hop = 0; hop <= 5; hop++) {
            if (currentUrl.protocol !== 'https:' || !allowedHosts.has(currentUrl.hostname.toLowerCase())) {
                const error = new Error('Refusing FebBox redirect to an untrusted destination');
                error.status = 502;
                error.redirectChain = redirects;
                throw error;
            }

            const response = await fetch(currentUrl.href, {
                headers: { ...headers },
                redirect: 'manual',
                signal: AbortSignal.timeout(20000)
            });

            if (![301, 302, 303, 307, 308].includes(response.status)) {
                return { response, finalUrl: currentUrl, redirects };
            }

            const location = response.headers && response.headers.get
                ? response.headers.get('location')
                : null;
            if (!location) {
                const error = new Error('FebBox returned a redirect without a Location header');
                error.status = 502;
                error.upstreamHttpStatus = response.status;
                error.upstreamHost = currentUrl.hostname;
                error.redirectChain = redirects;
                throw error;
            }

            const nextUrl = new URL(location, currentUrl);
            if (nextUrl.protocol !== 'https:' || !allowedHosts.has(nextUrl.hostname.toLowerCase())) {
                const error = new Error('FebBox redirected outside the official FebBox/FebCloud domains');
                error.status = 502;
                error.upstreamHttpStatus = response.status;
                error.upstreamHost = currentUrl.hostname;
                error.redirectChain = redirects;
                throw error;
            }

            redirects.push({ status: response.status, from: currentUrl.hostname, to: nextUrl.hostname });
            // Keep the browser-like share referer on the canonical host too.
            if (headers.referer) {
                try {
                    const previousReferer = new URL(headers.referer);
                    if (allowedHosts.has(previousReferer.hostname.toLowerCase())) {
                        headers.referer = new URL(previousReferer.pathname + previousReferer.search, nextUrl.origin).href;
                    }
                } catch { /* retain the existing referer if it is malformed */ }
            }
            currentUrl = nextUrl;
        }

        const error = new Error('Too many FebBox/FebCloud redirects');
        error.status = 502;
        error.redirectChain = redirects;
        throw error;
    }

    // Fetch JSON data from a URL
    async _fetchJson(url, cookie = null) {
        const headers = {
            ...this.headers,
            ...(cookie ? { cookie: String(cookie).startsWith('ui=') ? String(cookie) : `ui=${cookie}` } : {})
        };

        const { response, finalUrl, redirects } = await this._fetchTrusted(url, headers);
        if (!response.ok) {
            const error = new Error(`Error fetching data from ${url}: ${response.statusText}`);
            error.status = response.status;
            error.upstreamHttpStatus = response.status;
            error.upstreamHost = finalUrl.hostname;
            error.redirectChain = redirects;
            throw error;
        }

        const text = await response.text();
        let data;
        try {
            data = JSON.parse(text);
        } catch (e) {
            data = null;
        }

        // Keep the real HTTP response status separate from the API-level status
        // we expose to our client. FebBox may return HTTP 200 with code=-1.
        if (data && (data.login_required || data.code === -1)) {
            const error = new Error(
                `Febbox login required or session expired${data.msg ? `: ${data.msg}` : ''}.`
            );
            error.status = 401;
            error.upstreamHttpStatus = response.status;
            error.upstreamHost = finalUrl.hostname;
            error.redirectChain = redirects;
            if (typeof data.code !== 'undefined') error.upstreamCode = data.code;
            if (typeof data.login_required !== 'undefined') error.upstreamLoginRequired = Boolean(data.login_required);
            throw error;
        }
        return data === null ? text : data;
    }

    // Get the list of files from a shared folder
    async getFileList(shareKey, parentId = 0 , cookie = null) {
        const url = `${this.baseUrl}/file/file_share_list?share_key=${shareKey}&pwd=&parent_id=${parentId}&is_html=0`;
        this._setReferer(shareKey);

        const data = await this._fetchJson(url , cookie);
        if (!data || !data.data || !Array.isArray(data.data.file_list)) {
            const error = new Error('Febbox returned an invalid file list');
            error.status = 502;
            throw error;
        }
        return data.data.file_list;
    }

    // Get video file qualities and links from a shared video
    async getLinks(shareKey, fid , cookie = null) {
        const url = `${this.baseUrl}/console/video_quality_list?fid=${fid}`;
        this._setReferer(shareKey);

        const data = await this._fetchJson(url, cookie);
        if (!data || typeof data !== 'object' || !data.html) {
            const error = new Error('Febbox returned no quality list HTML for this file');
            error.status = 502;
            throw error;
        }

        // Parse HTML response and extract file qualities
        const dom = new JSDOM(data.html);
        const doc = dom.window.document;
        const links = this._extractFileQualities(doc).filter((link) => Boolean(link.url));

        if (!links.length) {
            const error = new Error(
                'No stream links found on Febbox. The FebBox session may be missing or expired.'
            );
            error.status = 502;
            throw error;
        }
        return links;
    }

    // Extract file qualities from the parsed DOM
    _extractFileQualities(doc) {
        return Array.from(doc.querySelectorAll('.file_quality')).map(fileDiv => {
            const url = fileDiv.getAttribute('data-url');
            const quality = fileDiv.getAttribute('data-quality');
            const name = fileDiv.querySelector('.name')?.textContent.trim();
            const speed = fileDiv.querySelector('.speed span')?.textContent.trim();
            const size = fileDiv.querySelector('.size')?.textContent.trim();

            return { url, quality, name, speed, size };
        });
    }
}

export default FebboxAPI;
