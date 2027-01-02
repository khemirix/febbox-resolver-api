import { JSDOM } from 'jsdom';
import { getFebboxSessionCookie } from './febbox-auth.js';

export async function FEBBOX_AUTH_CONFIGURED() {
  return Boolean(await getFebboxSessionCookie());
}

class FebboxAPI {
    constructor() {
        this.baseUrl = 'https://www.febbox.com';
        this.headers = this._getDefaultHeaders();
    }

    _setAuthCookie(cookie) {
        if (!cookie) return this;
        const cookieValue = String(cookie).startsWith('ui=') ? String(cookie) : `ui=${cookie}`;
        this.headers.cookie = cookieValue;
        return this;
    }

    _getDefaultHeaders() {
        return {
            'x-requested-with': 'XMLHttpRequest',
            'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
        };
    }

    _setReferer(shareKey) {
        this.headers.referer = `${this.baseUrl}/share/${shareKey}`;
    }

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

            const location = response.headers?.get?.('location');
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
            if (headers.referer) {
                try {
                    const previousReferer = new URL(headers.referer);
                    if (allowedHosts.has(previousReferer.hostname.toLowerCase())) {
                        headers.referer = new URL(previousReferer.pathname + previousReferer.search, nextUrl.origin).href;
                    }
                } catch {}
            }
            currentUrl = nextUrl;
        }

        const error = new Error('Too many FebBox/FebCloud redirects');
        error.status = 502;
        error.redirectChain = redirects;
        throw error;
    }

    async _fetchJson(url, cookie = null) {
        const resolvedCookie = cookie || await getFebboxSessionCookie();
        const normalizedCookie = resolvedCookie
            ? (String(resolvedCookie).startsWith('ui=') ? String(resolvedCookie) : `ui=${resolvedCookie}`)
            : '';
        const headers = {
            ...this.headers,
            ...(normalizedCookie ? { cookie: normalizedCookie } : {})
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
        try { data = JSON.parse(text); } catch { data = null; }

        if (data && (data.login_required || data.code === -1)) {
            const error = new Error(`Febbox login required or session expired${data.msg ? `: ${data.msg}` : ''}.`);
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

    async getFileList(shareKey, parentId = 0, cookie = null) {
        const url = `${this.baseUrl}/file/file_share_list?share_key=${shareKey}&pwd=&parent_id=${parentId}&is_html=0`;
        this._setReferer(shareKey);
        const data = await this._fetchJson(url, cookie);
        if (!data || !data.data || !Array.isArray(data.data.file_list)) {
            const error = new Error('Febbox returned an invalid file list');
            error.status = 502;
            throw error;
        }
        return data.data.file_list;
    }

    async getLinks(shareKey, fid, cookie = null) {
        const url = `${this.baseUrl}/console/video_quality_list?fid=${fid}`;
        this._setReferer(shareKey);
        const data = await this._fetchJson(url, cookie);
        if (!data || typeof data !== 'object' || !data.html) {
            const error = new Error('Febbox returned no quality list HTML for this file');
            error.status = 502;
            throw error;
        }
        const dom = new JSDOM(data.html);
        const links = this._extractFileQualities(dom.window.document).filter((link) => Boolean(link.url));
        if (!links.length) {
            const error = new Error('No stream links found on Febbox. The FebBox session may be missing or expired.');
            error.status = 502;
            throw error;
        }
        return links;
    }

    _extractFileQualities(doc) {
        return Array.from(doc.querySelectorAll('.file_quality')).map(fileDiv => ({
            url: fileDiv.getAttribute('data-url'),
            quality: fileDiv.getAttribute('data-quality'),
            name: fileDiv.querySelector('.name')?.textContent.trim(),
            speed: fileDiv.querySelector('.speed span')?.textContent.trim(),
            size: fileDiv.querySelector('.size')?.textContent.trim()
        }));
    }
}

export default FebboxAPI;
