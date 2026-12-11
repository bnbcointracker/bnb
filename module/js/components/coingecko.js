// -------------------- RESILIENT COINGECKO CLIENT --------------------
// Makes api.coingecko.com calls dependable:
//  - request timeout (AbortController) so a hung request cannot stall the page
//  - automatic retries with exponential backoff, honouring Retry-After on 429
//  - global spacing between outgoing calls to stay under public rate limits
//  - localStorage cache with TTL, plus stale-cache fallback when the API fails
//  - concurrent identical requests are de-duplicated into one network call

(function (global) {
    'use strict';

    var BASE = 'https://api.coingecko.com/api/v3';
    var CACHE_PREFIX = 'cg_cache:';
    var MAX_CACHE_ENTRIES = 60;

    var DEFAULT_TIMEOUT = 12000;
    var MIN_CALL_GAP_MS = 1200;   // spacing between outgoing CoinGecko requests
    var MARKETS_TTL_MS = 60000;   // token prices/market stats: 1 minute
    var CHART_TTL_MS = 600000;    // 24h chart series: 10 minutes
    var RATE_LIMIT_COOLDOWN_MS = 45000;

    // Optional: paste a CoinGecko demo key here (https://www.coingecko.com/api/dashboard)
    // to raise the request ceiling far above the anonymous public tier.
    var API_KEY = '';

    var lastCallAt = 0;
    var pending = {};
    var cooldownUntil = 0;

    function delay(ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    function safeParse(text, fallback) {
        try { return JSON.parse(text); } catch (e) { return fallback; }
    }

    function readCache(key) {
        try {
            var raw = global.localStorage.getItem(CACHE_PREFIX + key);
            if (!raw) return null;
            var entry = safeParse(raw, null);
            if (!entry || typeof entry !== 'object' || typeof entry.t !== 'number') return null;
            return entry;
        } catch (e) {
            return null;
        }
    }

    function writeCache(key, data) {
        try {
            pruneCache();
            global.localStorage.setItem(CACHE_PREFIX + key, JSON.stringify({ t: Date.now(), d: data }));
        } catch (e) {
            /* storage full or unavailable: caching is best-effort */
        }
    }

    function pruneCache() {
        try {
            var entries = [];
            for (var i = 0; i < global.localStorage.length; i++) {
                var k = global.localStorage.key(i);
                if (k && k.indexOf(CACHE_PREFIX) === 0) {
                    var entry = safeParse(global.localStorage.getItem(k), null);
                    if (entry && typeof entry.t === 'number') entries.push({ key: k, t: entry.t });
                }
            }
            if (entries.length <= MAX_CACHE_ENTRIES) return;
            entries.sort(function (a, b) { return a.t - b.t; });
            var removeCount = entries.length - MAX_CACHE_ENTRIES;
            for (var j = 0; j < removeCount; j++) global.localStorage.removeItem(entries[j].key);
        } catch (e) {
            /* best-effort */
        }
    }

    function timedFetch(url, timeoutMs) {
        return new Promise(function (resolve, reject) {
            var done = false;
            var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            var timer = setTimeout(function () {
                if (done) return;
                done = true;
                if (ctrl) ctrl.abort();
                reject(new Error('CoinGecko request timed out'));
            }, timeoutMs);

            var init = { cache: 'no-store' };
            if (API_KEY) init.headers = { 'x-cg-demo-api-key': API_KEY };

            fetch(url, ctrl ? Object.assign({ signal: ctrl.signal }, init) : init)
                .then(function (response) {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    resolve(response);
                })
                .catch(function (err) {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    reject(err);
                });
        });
    }

    function run(url, cacheKey, opts) {
        var retries = opts.retries;
        var timeoutMs = opts.timeout;
        var backoffMs = 900;

        return (async function () {
            var lastError = null;

            for (var attempt = 0; attempt <= retries; attempt++) {
                // Global circuit breaker: once CoinGecko answers 429, stop hammering
                // it from every caller for a while and let the cache carry the page.
                if (Date.now() < cooldownUntil) {
                    await delay(cooldownUntil - Date.now());
                }
                var gap = Date.now() - lastCallAt;
                if (gap > 0 && gap < MIN_CALL_GAP_MS) await delay(MIN_CALL_GAP_MS - gap);
                lastCallAt = Date.now();

                try {
                    var response = await timedFetch(url, timeoutMs);

                    if (response.status === 429 || response.status >= 500) {
                        if (response.status === 429) {
                            cooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
                        }
                        var retryAfterHeader = response.headers.get('retry-after');
                        var retryAfterSec = Number(retryAfterHeader);
                        backoffMs = isNaN(retryAfterSec)
                            ? backoffMs
                            : Math.min(retryAfterSec * 1000, 30000);
                        throw new Error('CoinGecko HTTP ' + response.status);
                    }
                    if (!response.ok) {
                        throw new Error('CoinGecko HTTP ' + response.status);
                    }

                    var data = await response.json();
                    writeCache(cacheKey, data);
                    return data;
                } catch (err) {
                    lastError = err;
                    if (attempt >= retries) break;
                    await delay(backoffMs + Math.random() * 400);
                    backoffMs = Math.min(backoffMs * 2, 20000);
                }
            }

            throw (lastError || new Error('CoinGecko request failed'));
        })();
    }

    function get(path, options) {
        var opts = options || {};
        opts.retries = typeof opts.retries === 'number' ? opts.retries : 3;
        opts.timeout = typeof opts.timeout === 'number' ? opts.timeout : DEFAULT_TIMEOUT;
        var ttlMs = typeof opts.ttl === 'number' ? opts.ttl : MARKETS_TTL_MS;

        var url = path.indexOf('http') === 0 ? path : BASE + path;
        var cacheKey = path;

        // Fresh cache: serve immediately, no network at all.
        var cached = readCache(cacheKey);
        if (cached && !opts.force && (Date.now() - cached.t) < ttlMs) {
            return Promise.resolve(cached.d);
        }

        // While rate-limited, any cached snapshot is better than another 429.
        if (cached && Date.now() < cooldownUntil) {
            return Promise.resolve(cached.d);
        }

        // De-duplicate concurrent identical requests.
        if (pending[url]) return pending[url];

        var promise = run(url, cacheKey, opts).then(
            function (data) { return data; },
            function (err) {
                // Total failure: fall back to stale cache so the UI still renders.
                if (cached) return cached.d;
                throw err;
            }
        );

        pending[url] = promise;
        var clear = function () { if (pending[url] === promise) delete pending[url]; };
        promise.then(clear, clear);
        return promise;
    }

    global.CoinGeckoClient = {
        get: get,

        inRateLimitCooldown: function () { return Date.now() < cooldownUntil; },

        // Batched market stats (and optional 7-day sparklines) for every tracked
        // coin in ONE request. The sparkline powers all token charts, so chart
        // pages never need their own market_chart calls.
        markets: function (ids, withSparkline) {
            var list = Array.isArray(ids) ? ids.join(',') : String(ids);
            var query = '/coins/markets?vs_currency=usd&ids=' + encodeURIComponent(list) +
                '&price_change_percentage=24h' + (withSparkline ? '&sparkline=true' : '');
            return get(query, { ttl: MARKETS_TTL_MS, retries: 2 });
        },

        // 24h price series for one coin. Only used as a fallback when the
        // batched sparkline data is unavailable for a token.
        marketChart: function (coinId) {
            return get('/coins/' + encodeURIComponent(coinId) +
                '/market_chart?vs_currency=usd&days=1', { ttl: CHART_TTL_MS, retries: 1 });
        }
    };
})(window);
