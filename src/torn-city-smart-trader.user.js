// ==UserScript==
// @name         Torn City - Smart Trader
// @namespace    https://torn.com/
// @version      5.6.0
// @description  Bulk trader optimization for torn.com/item.php with live travel checks and explicit marketplace lookups.
// @author       MegaDongMan
// @license      MIT
// @match        https://www.torn.com/item.php*
// @match        https://www.torn.com/trade.php*
// @noframes
// @connect      api.torn.com
// @connect      weav3r.dev
// @connect      tornexchange.com
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @run-at       document-idle
// @downloadURL https://update.greasyfork.org/scripts/597470/Torn%20City%20-%20Smart%20Trader.user.js
// @updateURL https://update.greasyfork.org/scripts/597470/Torn%20City%20-%20Smart%20Trader.meta.js
// ==/UserScript==

(function () {
    'use strict';

    if (window.top !== window.self) return;

    const MARKETPLACE_TTL_MS = 5 * 60 * 1000;
    const WEAV3R_WINDOW_MS = 60 * 1000;
    const WEAV3R_WINDOW_LIMIT = 10;
    const TORN_STATUS_TIMEOUT_MS = 5000;
    const TORN_STATUS_DEADLINE_MS = 15000;
    const TORN_STATUS_CONCURRENCY = 4;
    const RUN_CLICK_DEBOUNCE_MS = 400;
    const DEFAULT_CONFIG = {
        apiKey: '',
        teApiKey: '',
        minProfitPct: 95,
        minRatingPct: 90,
        minUpvotes: 10,
        consolidationBoost: 10,
        activeOnly: true,
        lastActionMinutes: 120,
        teEnabled: true,
        maxOffers: 3
    };

    const selectedItems = new Map();
    const weav3rResults = new Map();
    const teListingsCache = new Map();
    const tornStatusCache = new Map();
    const activeTornRequests = new Set();
    const inMemoryKeyValues = new Map();
    let analysisGeneration = 0;
    let analysisRunning = false;
    let tornExchangeLoadPending = false;
    let lastRunClickTimestamp = 0;
    const weav3rRequestTimes = [];
    let activeWeav3rQueue = null;

    function normalizeString(value) {
        return typeof value === 'string' ? value : '';
    }

    function managerStorageAvailable() {
        return typeof GM_getValue === 'function' && typeof GM_setValue === 'function';
    }

    function readManagerValue(key, fallbackValue) {
        if (!managerStorageAvailable()) return fallbackValue;
        try {
            const value = GM_getValue(key, fallbackValue);
            return value === undefined ? fallbackValue : value;
        } catch {
            return fallbackValue;
        }
    }

    function writeManagerValue(key, value) {
        if (!managerStorageAvailable()) return false;
        try {
            GM_setValue(key, value);
            inMemoryKeyValues.set(key, value);
            return true;
        } catch {
            inMemoryKeyValues.set(key, value);
            return false;
        }
    }

    function readLegacyLocalSetting(key, fallbackValue) {
        try {
            const rawValue = localStorage.getItem(key);
            if (rawValue === null) return fallbackValue;
            try {
                return JSON.parse(rawValue);
            } catch {
                return rawValue;
            }
        } catch {
            return fallbackValue;
        }
    }

    function writeLocalSetting(key, value) {
        try {
            localStorage.setItem(key, JSON.stringify(value));
            return true;
        } catch {
            return false;
        }
    }

    function removeLocalSetting(key) {
        try {
            localStorage.removeItem(key);
        } catch {
            // Storage may be unavailable in a restricted browser environment.
        }
    }

    function normalizeBoolean(value, fallbackValue) {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'string') return value === 'true';
        return fallbackValue;
    }

    function normalizeNumber(value, fallbackValue) {
        const numberValue = Number(value);
        return Number.isFinite(numberValue) ? numberValue : fallbackValue;
    }

    function getConfig() {
        const tornKeyLegacy = 'tc_smart_trader_tc_torn_api_key';
        const teKeyLegacy = 'tc_smart_trader_tc_te_api_key';
        let apiKey = normalizeString(readManagerValue('tc_torn_api_key', DEFAULT_CONFIG.apiKey));
        let teApiKey = normalizeString(readManagerValue('tc_te_api_key', DEFAULT_CONFIG.teApiKey));

        if (!apiKey) {
            const legacyApiKey = normalizeString(readLegacyLocalSetting(tornKeyLegacy, ''));
            if (legacyApiKey) {
                apiKey = legacyApiKey;
                if (!writeManagerValue('tc_torn_api_key', apiKey)) {
                    inMemoryKeyValues.set('tc_torn_api_key', apiKey);
                }
            }
        }

        if (!teApiKey) {
            const legacyTeApiKey = normalizeString(readLegacyLocalSetting(teKeyLegacy, ''));
            if (legacyTeApiKey) {
                teApiKey = legacyTeApiKey;
                if (!writeManagerValue('tc_te_api_key', teApiKey)) {
                    inMemoryKeyValues.set('tc_te_api_key', teApiKey);
                }
            }
        }

        removeLocalSetting(tornKeyLegacy);
        removeLocalSetting(teKeyLegacy);

        if (inMemoryKeyValues.has('tc_torn_api_key')) {
            apiKey = normalizeString(inMemoryKeyValues.get('tc_torn_api_key'));
        }
        if (inMemoryKeyValues.has('tc_te_api_key')) {
            teApiKey = normalizeString(inMemoryKeyValues.get('tc_te_api_key'));
        }

        return {
            apiKey,
            teApiKey,
            minProfitPct: normalizeNumber(
                readManagerValue('tc_min_p_pct', readLocalSetting('tc_min_p_pct', DEFAULT_CONFIG.minProfitPct)),
                DEFAULT_CONFIG.minProfitPct
            ),
            minRatingPct: normalizeNumber(
                readManagerValue('tc_min_r_pct', readLocalSetting('tc_min_r_pct', DEFAULT_CONFIG.minRatingPct)),
                DEFAULT_CONFIG.minRatingPct
            ),
            minUpvotes: normalizeNumber(
                readManagerValue('tc_min_up', readLocalSetting('tc_min_up', DEFAULT_CONFIG.minUpvotes)),
                DEFAULT_CONFIG.minUpvotes
            ),
            consolidationBoost: normalizeNumber(
                readManagerValue('tc_cluster_b', readLocalSetting('tc_cluster_b', DEFAULT_CONFIG.consolidationBoost)),
                DEFAULT_CONFIG.consolidationBoost
            ),
            activeOnly: normalizeBoolean(
                readManagerValue('tc_active_only', readLocalSetting('tc_active_only', DEFAULT_CONFIG.activeOnly)),
                DEFAULT_CONFIG.activeOnly
            ),
            lastActionMinutes: normalizeNumber(
                readManagerValue('tc_last_act_min', readLocalSetting('tc_last_act_min', DEFAULT_CONFIG.lastActionMinutes)),
                DEFAULT_CONFIG.lastActionMinutes
            ),
            teEnabled: normalizeBoolean(
                readManagerValue('tc_te_enabled', readLocalSetting('tc_te_enabled', DEFAULT_CONFIG.teEnabled)),
                DEFAULT_CONFIG.teEnabled
            ),
            maxOffers: Math.max(
                1,
                Math.floor(
                    normalizeNumber(
                        readManagerValue('tc_max_offers', readLocalSetting('tc_max_offers', DEFAULT_CONFIG.maxOffers)),
                        DEFAULT_CONFIG.maxOffers
                    )
                )
            )
        };
    }

    function readLocalSetting(key, fallbackValue) {
        return readLegacyLocalSetting(`tc_smart_trader_${key}`, fallbackValue);
    }

    function saveConfig(cfg) {
        let success = true;
        const apiKey = cfg.apiKey === undefined ? undefined : normalizeString(cfg.apiKey).trim();
        const teApiKey = cfg.teApiKey === undefined ? undefined : normalizeString(cfg.teApiKey).trim();

        if (apiKey !== undefined) {
            inMemoryKeyValues.set('tc_torn_api_key', apiKey);
            if (!writeManagerValue('tc_torn_api_key', apiKey)) success = false;
        }
        if (teApiKey !== undefined) {
            inMemoryKeyValues.set('tc_te_api_key', teApiKey);
            if (!writeManagerValue('tc_te_api_key', teApiKey)) success = false;
        }

        const settings = [
            ['tc_min_p_pct', cfg.minProfitPct, 'tc_smart_trader_tc_min_p_pct'],
            ['tc_min_r_pct', cfg.minRatingPct, 'tc_smart_trader_tc_min_r_pct'],
            ['tc_min_up', cfg.minUpvotes, 'tc_smart_trader_tc_min_up'],
            ['tc_cluster_b', cfg.consolidationBoost, 'tc_smart_trader_tc_cluster_b'],
            ['tc_active_only', cfg.activeOnly, 'tc_smart_trader_tc_active_only'],
            ['tc_last_act_min', cfg.lastActionMinutes, 'tc_smart_trader_tc_last_act_min'],
            ['tc_te_enabled', cfg.teEnabled, 'tc_smart_trader_tc_te_enabled'],
            ['tc_max_offers', cfg.maxOffers, 'tc_smart_trader_tc_max_offers']
        ];

        settings.forEach(([managerKey, value, localKey]) => {
            if (value !== undefined) {
                const normalizedValue = typeof value === 'boolean' ? value : Number(value);
                if (managerStorageAvailable()) {
                    writeManagerValue(managerKey, normalizedValue);
                } else {
                    writeLocalSetting(localKey, normalizedValue);
                }
            }
        });
        return success;
    }

    function formatNum(value) {
        return Number(value || 0).toLocaleString('en-US');
    }

    function formatMoney(value) {
        return '$' + formatNum(value);
    }

    function getTraderId(trader) {
        const rawId = trader?.player_id ?? trader?.user_id ?? trader?.id ?? trader?.trader_id;
        const id = Number(rawId);
        return Number.isInteger(id) && id > 0 ? id : null;
    }

    function getTraderName(trader) {
        const name =
            typeof (trader?.player_name ?? trader?.name ?? trader?.username ?? trader?.trader) === 'string'
                ? String(trader.player_name ?? trader.name ?? trader.username ?? trader.trader).trim()
                : '';
        return name || `Trader #${getTraderId(trader) || '?'}`;
    }

    function getTraderKey(trader) {
        const id = getTraderId(trader);
        return id ? `id:${id}` : `name:${getTraderName(trader).toLowerCase()}`;
    }

    function getActivityStatus(trader, maxAgeSec = 7200) {
        const now = Math.floor(Date.now() / 1000);
        const candidates = [trader?.last_action, trader?.last_trade];
        let latest = 0;
        let hasTimestamp = false;

        candidates.forEach((value) => {
            if (value === undefined || value === null || value === '') return;
            const timestamp = Number(value);
            if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp > now) return;
            hasTimestamp = true;
            latest = Math.max(latest, timestamp);
        });

        if (!hasTimestamp) return 'unknown';
        if (now - latest <= Math.max(0, Number(maxAgeSec))) return 'active';
        return 'inactive';
    }

    function isTraderActive(trader, maxAgeSec = 7200) {
        return getActivityStatus(trader, maxAgeSec) === 'active';
    }

    function httpGet(url, provider = 'HTTP') {
        return new Promise((resolve, reject) => {
            let settled = false;
            const handle = GM_xmlhttpRequest({
                method: 'GET',
                url,
                timeout: 10000,
                onload(res) {
                    if (settled) return;
                    settled = true;
                    const status = Number(res.status);
                    if (!Number.isFinite(status) || status < 200 || status >= 300) {
                        reject(new Error(`${provider} HTTP ${status}`));
                        return;
                    }
                    try {
                        resolve(JSON.parse(res.responseText));
                    } catch {
                        reject(new Error(`${provider} returned invalid JSON`));
                    }
                },
                onerror() {
                    if (settled) return;
                    settled = true;
                    reject(new Error(`${provider} network error`));
                },
                ontimeout() {
                    if (settled) return;
                    settled = true;
                    reject(new Error(`${provider} request timed out`));
                }
            });
            if (handle && typeof handle.abort === 'function') {
                handle.__smartTraderUrl = url;
            }
        });
    }

    function normalizeTrader(trader, source) {
        const id = getTraderId(trader);
        const rawName = trader?.player_name ?? trader?.name ?? trader?.username ?? trader?.trader;
        const name = typeof rawName === 'string' ? rawName.trim() : '';
        const price = Number(trader?.price);
        if (!Number.isInteger(id) || id <= 0 || !Number.isFinite(price) || price <= 0) return null;

        let reputationKnown = true;
        let upvotes = 0;
        let downvotes = 0;
        let total = 0;
        if (source === 'tornexchange') {
            reputationKnown = false;
            upvotes = 0;
            downvotes = 0;
            total = 0;
        } else {
            const rating = trader?.rating;
            upvotes = Number(rating?.upvotes);
            downvotes = Number(rating?.downvotes ?? 0);
            total = Number(rating?.total);
            if (!Number.isFinite(upvotes) || upvotes < 0 || !Number.isFinite(total) || total <= 0 || upvotes > total) {
                reputationKnown = false;
                upvotes = 0;
                downvotes = 0;
                total = 0;
            } else {
                downvotes = Number.isFinite(downvotes) && downvotes >= 0 ? downvotes : 0;
                if (downvotes + upvotes !== total) {
                    reputationKnown = false;
                }
            }
        }

        const lastAction = normalizeNumber(trader?.last_action, 0);
        const lastTrade = normalizeNumber(trader?.last_trade, 0);
        return {
            player_id: id,
            player_name: name || `Trader #${id}`,
            price,
            rating: { upvotes, downvotes, total },
            reputationKnown,
            last_action: lastAction > 0 ? lastAction : 0,
            last_trade: lastTrade > 0 ? lastTrade : 0,
            source,
            vote_score: normalizeNumber(trader?.vote_score, 0),
            sponsored: Boolean(trader?.sponsored),
            pricelist_updated: normalizeNumber(trader?.pricelist_updated, 0)
        };
    }

    async function verifyTraderLiveStatus(playerId, apiKey, cacheOverride) {
        const id = Number(playerId);
        if (!Number.isInteger(id) || id <= 0) {
            return { state: 'unknown', error: 'Invalid Torn player ID' };
        }
        if (!normalizeString(apiKey).trim()) {
            return { state: 'unknown', error: 'Add a Torn Public API key to verify live status.' };
        }

        const cache = cacheOverride instanceof Map ? cacheOverride : tornStatusCache;
        const cacheEntry = cache.get(id);
        if (cacheEntry && Date.now() - cacheEntry.timestamp < 30000) return cacheEntry.result;

        const encodedKey = encodeURIComponent(normalizeString(apiKey).trim());
        const url = `https://api.torn.com/user/${id}?selections=profile&key=${encodedKey}`;
        let handle = null;
        return new Promise((resolve) => {
            const finish = (result) => {
                activeTornRequests.delete(handle);
                resolve(result);
            };
            try {
                handle = GM_xmlhttpRequest({
                    method: 'GET',
                    url,
                    timeout: TORN_STATUS_TIMEOUT_MS,
                    onload(res) {
                        if (Number(res.status) < 200 || Number(res.status) >= 300) {
                            finish({ state: 'unknown', error: `Torn API HTTP ${res.status}` });
                            return;
                        }
                        let payload;
                        try {
                            payload = JSON.parse(res.responseText);
                        } catch {
                            finish({ state: 'unknown', error: 'Torn API returned invalid JSON' });
                            return;
                        }
                        if (payload.error) {
                            finish({ state: 'unknown', error: 'Torn API returned an error' });
                            return;
                        }
                        const rawState = normalizeString(payload.status?.state).trim();
                        const lowerState = rawState.toLowerCase();
                        let state = 'unknown';
                        if (lowerState === 'okay' || lowerState === 'in_torn') state = 'in_torn';
                        if (lowerState === 'traveling' || lowerState === 'abroad') state = 'traveling';
                        if (state === 'unknown') {
                            finish({ state: 'unknown', error: 'Torn API did not return a valid player status' });
                            return;
                        }
                        const result = { state };
                        cache.set(id, { timestamp: Date.now(), result });
                        finish(result);
                    },
                    onerror() {
                        finish({ state: 'unknown', error: 'Torn API network error' });
                    },
                    ontimeout() {
                        finish({ state: 'unknown', error: 'Torn API status check timed out' });
                    },
                    onabort() {
                        finish({ state: 'unknown', error: 'Torn API status check cancelled' });
                    }
                });
                if (handle) activeTornRequests.add(handle);
            } catch {
                finish({ state: 'unknown', error: 'Torn API status check failed' });
            }
        });
    }

    function cancelActiveTornStatusRequests() {
        Array.from(activeTornRequests).forEach((handle) => {
            if (handle && typeof handle.abort === 'function') handle.abort();
        });
    }

    function isFreshMarketplaceResult(result) {
        if (!result || result.status !== 'success') return false;
        const now = Date.now();
        const timestamp = Number(result.timestamp);
        if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp > now || now - timestamp >= MARKETPLACE_TTL_MS) return false;
        if (result.generatedAt !== undefined) {
            const generatedAtMs = Number(result.generatedAt) * (Number(result.generatedAt) < 10000000000 ? 1000 : 1);
            if (generatedAtMs > 0 && (!Number.isFinite(generatedAtMs) || generatedAtMs > now || now - generatedAtMs >= MARKETPLACE_TTL_MS))
                return false;
        }
        return true;
    }

    function isLocallyFreshResult(result) {
        if (!result || result.status !== 'success') return false;
        const timestampAge = Date.now() - Number(result.timestamp);
        return Number.isFinite(timestampAge) && timestampAge >= 0 && timestampAge < MARKETPLACE_TTL_MS;
    }

    function mergeTraderSources(weav3rTraders, teTraders) {
        return [...weav3rTraders, ...teTraders];
    }

    async function fetchWeav3rTraders(itemId) {
        const id = Number(itemId);
        if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid item ID');
        const url = `https://weav3r.dev/api/marketplace/${id}/traders`;
        const response = await httpGet(url, 'Weav3r');
        if (!response || !Array.isArray(response.traders)) {
            throw new Error('Weav3r response did not include a traders list');
        }
        if (response.item_id !== undefined && Number(response.item_id) !== id) {
            throw new Error('Weav3r response was for a different item');
        }
        if (response.total_count !== undefined && (!Number.isInteger(response.total_count) || response.total_count < 0)) {
            throw new Error('Weav3r returned an invalid total count');
        }
        if (
            response.generated_at !== undefined &&
            (!Number.isFinite(Number(response.generated_at)) || Number(response.generated_at) <= 0)
        ) {
            throw new Error('Weav3r returned an invalid generation timestamp');
        }
        const traders = response.traders.map((trader) => normalizeTrader(trader, 'weav3r')).filter(Boolean);
        if (traders.length !== response.traders.length) {
            throw new Error('Weav3r returned an invalid trader record');
        }
        return {
            traders,
            totalCount: Number.isInteger(response.total_count) ? response.total_count : traders.length,
            generatedAt: normalizeNumber(response.generated_at, 0)
        };
    }

    function cancelWeav3rQueue() {
        if (!activeWeav3rQueue) return;
        activeWeav3rQueue.cancelled = true;
        if (activeWeav3rQueue.wake) activeWeav3rQueue.wake();
    }

    async function loadWeav3rForItem(itemId, itemName, button, statusElement) {
        const id = Number(itemId);
        if (!Number.isInteger(id) || id <= 0) {
            throw new Error('Invalid item ID');
        }
        if (button?.disabled) return;
        if (button) button.disabled = true;
        if (statusElement) statusElement.textContent = `Loading Weav3r offers for ${itemName || `Item #${id}`}...`;
        const previous = weav3rResults.get(id);
        try {
            const response = await fetchWeav3rTraders(id);
            const result = {
                status: 'success',
                timestamp: Date.now(),
                generatedAt: response.generatedAt,
                totalCount: response.totalCount,
                traders: response.traders
            };
            weav3rResults.set(id, result);
            if (statusElement) {
                statusElement.textContent =
                    response.traders.length === 0
                        ? 'Weav3r returned no offers'
                        : `${response.traders.length} Weav3r offer${response.traders.length === 1 ? '' : 's'} loaded`;
            }
            return result;
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Weav3r lookup failed';
            weav3rResults.set(id, {
                status: 'error',
                timestamp: Date.now(),
                traders: [],
                error: message,
                previous: previous?.status === 'success' ? previous : previous?.previous
            });
            if (statusElement) statusElement.textContent = message;
            return null;
        } finally {
            if (button) button.disabled = false;
        }
    }

    async function loadWeav3rForBasket(items, status, queue) {
        const missing = items.filter((item) => !isLocallyFreshResult(weav3rResults.get(Number(item.id))));
        const cachedCount = items.length - missing.length;
        const ids = missing.map((item) => item.id).join(', ');
        const oldestCached = items
            .map((item) => weav3rResults.get(Number(item.id)))
            .filter(isLocallyFreshResult)
            .reduce((oldest, entry) => Math.min(oldest, Number(entry.timestamp) || Infinity), Infinity);
        const cacheAge = cachedCount ? ` (oldest ${Math.floor((Date.now() - oldestCached) / 1000)}s)` : '';
        const summary = `${cachedCount} cached${cacheAge}; ${missing.length} Weav3r request(s)${ids ? ` for item IDs ${ids}` : ''}`;
        if (status) status.textContent = summary;

        for (const [index, item] of missing.entries()) {
            if (queue.cancelled) break;
            let now = Date.now();
            while (weav3rRequestTimes.length && now - weav3rRequestTimes[0] >= WEAV3R_WINDOW_MS) {
                weav3rRequestTimes.shift();
            }
            while (weav3rRequestTimes.length >= WEAV3R_WINDOW_LIMIT) {
                if (status) status.textContent = `${summary}. Waiting for Weav3r rate limit.`;
                await new Promise((resolve) => {
                    const timer = setTimeout(resolve, Math.max(1, WEAV3R_WINDOW_MS - (now - weav3rRequestTimes[0])));
                    queue.wake = () => {
                        clearTimeout(timer);
                        resolve();
                    };
                });
                queue.wake = null;
                if (queue.cancelled) break;
                now = Date.now();
                while (weav3rRequestTimes.length && now - weav3rRequestTimes[0] >= WEAV3R_WINDOW_MS) {
                    weav3rRequestTimes.shift();
                }
            }
            if (queue.cancelled) break;
            if (status) status.textContent = `${summary}. Loading ${index + 1}/${missing.length}: item ${item.id}.`;
            weav3rRequestTimes.push(Date.now());
            await loadWeav3rForItem(item.id, item.name, null, null);
            if (queue.cancelled) break;
            if (weav3rResults.get(Number(item.id))?.error === 'Weav3r HTTP 429') {
                return `${summary}. Weav3r throttled the search (HTTP 429); remaining items were not requested.`;
            }
        }
        return queue.cancelled ? `${summary}. Search cancelled.` : summary;
    }

    async function loadWeav3rForSelectedItem() {
        if (selectedItems.size !== 1) {
            const status = document.getElementById('tc-st-weav3r-status');
            if (status) status.textContent = 'Select exactly one inventory item';
            return;
        }
        const [item] = Array.from(selectedItems.values());
        const button = document.getElementById('tc-st-btn-weav3r-load');
        const status = document.getElementById('tc-st-weav3r-status');
        await loadWeav3rForItem(item.id, item.name, button, status);
    }

    function simpleCacheIdentity(value) {
        let hash = 2166136261;
        const text = normalizeString(value);
        for (let index = 0; index < text.length; index += 1) {
            hash ^= text.charCodeAt(index);
            hash = Math.imul(hash, 16777619);
        }
        return `identity-${(hash >>> 0).toString(16)}`;
    }

    function getTornExchangeTraders(listings, itemId) {
        const item = listings?.[itemId] ?? listings?.[String(itemId)];
        if (!item || !Array.isArray(item.traders)) return [];
        return item.traders
            .map((trader) =>
                normalizeTrader(
                    {
                        trader_id: trader.trader_id,
                        trader: trader.trader,
                        price: trader.price,
                        vote_score: trader.vote_score
                    },
                    'tornexchange'
                )
            )
            .filter(Boolean);
    }

    async function loadTornExchangeListingsFromButton(configOverride) {
        if (tornExchangeLoadPending) return;
        const button = document.getElementById('tc-st-btn-te-load');
        const status = document.getElementById('tc-st-te-status');
        const config = configOverride || getConfig();
        if (!normalizeString(config.teApiKey).trim()) {
            if (status) status.textContent = 'Add a TornExchange API key';
            return;
        }
        tornExchangeLoadPending = true;
        if (button) button.disabled = true;
        if (status) status.textContent = 'Loading TornExchange listings...';
        try {
            const key = normalizeString(config.teApiKey).trim();
            const url = `https://tornexchange.com/api/all_best_listings?key=${encodeURIComponent(key)}`;
            const response = await httpGet(url, 'TornExchange');
            if (
                !response ||
                response.status !== 'success' ||
                !response.data ||
                typeof response.data !== 'object' ||
                Array.isArray(response.data)
            ) {
                throw new Error('TornExchange response did not include listing data');
            }
            if (
                Object.values(response.data).some(
                    (entry) =>
                        !entry || !Array.isArray(entry.traders) || entry.traders.some((trader) => !normalizeTrader(trader, 'tornexchange'))
                )
            ) {
                throw new Error('TornExchange returned invalid listing data');
            }
            const identity = simpleCacheIdentity(key);
            teListingsCache.set(identity, {
                status: 'success',
                timestamp: Date.now(),
                data: response.data
            });
            const itemCount = Object.keys(response.data).length;
            if (status) status.textContent = `${itemCount} item listing(s) loaded`;
            return teListingsCache.get(identity);
        } catch (error) {
            const message = error instanceof Error ? error.message : 'TornExchange bulk request failed';
            const key = normalizeString(config.teApiKey).trim();
            const identity = simpleCacheIdentity(key);
            const previous = teListingsCache.get(identity);
            teListingsCache.set(identity, { ...previous, data: previous?.data || {}, status: 'error', error: message });
            if (status) status.textContent = message;
            return null;
        } finally {
            tornExchangeLoadPending = false;
            if (button) button.disabled = false;
        }
    }

    function getItemTraders(itemId, config = {}) {
        const id = Number(itemId);
        const result = weav3rResults.get(id);
        const traders = [];
        const staleOffers = [];
        const errors = [];
        const notes = [];

        if (result?.status === 'success') {
            const now = Date.now();
            const timestampAge = now - Number(result.timestamp);
            const generatedRaw = Number(result.generatedAt) || 0;
            const generatedAtMs = generatedRaw > 0 ? generatedRaw * (generatedRaw < 10000000000 ? 1000 : 1) : 0;
            const generatedAge = generatedAtMs > 0 ? now - generatedAtMs : 0;
            const locallyFresh = Number.isFinite(timestampAge) && timestampAge >= 0 && timestampAge < MARKETPLACE_TTL_MS;
            const providerFresh = generatedAtMs === 0 || (Number.isFinite(generatedAge) && generatedAge >= 0 && generatedAge < MARKETPLACE_TTL_MS);

            if (locallyFresh && providerFresh) {
                // Fully fresh - standard path.
                traders.push(...result.traders.map((trader) => normalizeTrader(trader, 'weav3r')).filter(Boolean));
                if (Number(result.totalCount) > result.traders.length) {
                    errors.push('Weav3r result was truncated');
                }
                if (result.traders.length === 0) {
                    notes.push('Weav3r returned no offers');
                }
            } else if (locallyFresh && !providerFresh) {
                // Provider-served cached data. We just fetched it, so it's the best we can get.
                // Use it with a warning instead of hiding it.
                traders.push(...result.traders.map((trader) => normalizeTrader(trader, 'weav3r')).filter(Boolean));
                if (Number(result.totalCount) > result.traders.length) {
                    errors.push('Weav3r result was truncated');
                }
                const ageMinutes = Math.max(1, Math.floor(generatedAge / 60000));
                notes.push(`Weav3r served cached data from ${ageMinutes}m ago; prices may have moved`);
                if (result.traders.length === 0) {
                    notes.push('Weav3r returned no offers');
                }
            } else {
                // Locally stale - needs a refetch.
                staleOffers.push(...result.traders);
                if (generatedAtMs > 0 && generatedAge >= MARKETPLACE_TTL_MS) {
                    const ageMinutes = Math.max(1, Math.floor(generatedAge / 60000));
                    errors.push(
                        `Weav3r provider generated this result at least five minutes old (provider generated ${ageMinutes}m ago); retry may return the same old data`
                    );
                } else {
                    errors.push('Loaded marketplace data expired; run Find Best Buyers again');
                }
            }
        } else if (result?.status === 'error') {
            const previous = result.previous;
            if (previous?.status === 'success') {
                const prevTimestampAge = Date.now() - Number(previous.timestamp);
                const prevLocallyFresh = Number.isFinite(prevTimestampAge) && prevTimestampAge >= 0 && prevTimestampAge < MARKETPLACE_TTL_MS;
                if (prevLocallyFresh) {
                    traders.push(...previous.traders.map((trader) => normalizeTrader(trader, 'weav3r')).filter(Boolean));
                    notes.push(`Weav3r refresh failed; using previous data`);
                } else {
                    staleOffers.push(...previous.traders);
                    errors.push('Weav3r refresh failed and previous data is stale');
                }
            } else {
                errors.push(result.error || 'Weav3r refresh failed');
            }
        }

        const teKey = normalizeString(config.teApiKey);
        if (config.teEnabled && teKey) {
            const cached = teListingsCache.get(simpleCacheIdentity(teKey));
            if (cached?.status === 'success') {
                if (isFreshMarketplaceResult(cached)) {
                    const teTraders = getTornExchangeTraders(cached.data, id);
                    traders.push(...teTraders);
                } else {
                    staleOffers.push(...getTornExchangeTraders(cached.data, id));
                    errors.push('TornExchange loaded data expired');
                }
            } else if (cached?.status === 'error') {
                staleOffers.push(...getTornExchangeTraders(cached.data, id));
                errors.push(cached.error || 'TornExchange refresh failed');
            }
        }

        const unique = mergeTraderSources(
            traders.filter((trader) => trader.source === 'weav3r'),
            traders.filter((trader) => trader.source === 'tornexchange')
        );
        return {
            traders: unique,
            staleOffers,
            errors,
            notes,
            bestObservedPrice: unique.reduce((best, trader) => Math.max(best, trader.price || 0), 0)
        };
    }

    function filterCandidate(trader, item, config, benchmarkPool) {
        if (!trader || trader.price <= 0) return false;
        const maxPrice = benchmarkPool.reduce((max, candidate) => Math.max(max, candidate.price || 0), 0);
        if (config.activeOnly) {
            if (!isTraderActive(trader, Number(config.lastActionMinutes || 120) * 60)) return false;
        }
        if ((trader.price / Math.max(maxPrice, 1)) * 100 < Number(config.minProfitPct || 0)) return false;
        const minUpvotes = Number(config.minUpvotes || 0);
        const minRatingPct = Number(config.minRatingPct || 0);
        if (trader.reputationKnown === false && (minUpvotes > 0 || minRatingPct > 0)) return false;
        if (minUpvotes > 0 || minRatingPct > 0) {
            const rating = trader.rating || {};
            const upvotes = Number(rating.upvotes);
            const total = Number(rating.total);
            if (!Number.isFinite(upvotes) || !Number.isFinite(total) || total <= 0) return false;
            if (upvotes < minUpvotes) return false;
            if ((upvotes / total) * 100 < minRatingPct) return false;
        }
        return true;
    }

    async function runStatusChecks(traderMap, config, shouldContinue = () => true) {
        const ids = new Set();
        Object.keys(traderMap).forEach((itemId) => {
            const entry = traderMap[itemId];
            const traders = Array.isArray(entry) ? entry : entry?.traders || [];
            traders.forEach((trader) => {
                const id = getTraderId(trader);
                if (id) ids.add(id);
            });
        });

        const uniqueIds = Array.from(ids);
        const states = new Map();
        const startedAt = Date.now();
        let statusErrors = [];
        let nextIndex = 0;

        while (nextIndex < uniqueIds.length) {
            if (!shouldContinue()) break;
            if (Date.now() - startedAt >= TORN_STATUS_DEADLINE_MS) {
                statusErrors.push('Torn status checks exceeded the analysis time limit');
                break;
            }
            const batch = uniqueIds.slice(nextIndex, nextIndex + TORN_STATUS_CONCURRENCY);
            nextIndex += batch.length;
            const responses = await Promise.all(
                batch.map(async (id) => ({
                    id,
                    result: await verifyTraderLiveStatus(id, config.apiKey)
                }))
            );
            responses.forEach(({ id, result }) => {
                states.set(id, result);
                if (result.error) statusErrors.push(result.error);
            });
        }
        statusErrors = Array.from(new Set(statusErrors));
        return { states, statusErrors };
    }

    async function groupTradesAsync(items, traderMap, config, onStatusUpdate, shouldContinue = () => true) {
        let statusErrors = [];
        let unknownActivityCount = 0;
        const maxAgeSec = Number(config.lastActivityMinutes ?? config.lastActionMinutes ?? 120) * 60;
        const eligibleByItem = {};
        const benchmarkByItem = {};
        const liveStates = new Map();

        items.forEach((item) => {
            const entry = traderMap[item.id];
            const traders = Array.isArray(entry) ? entry : entry?.traders || [];
            const normalized = traders
                .map((trader) => {
                    if (trader.source) return normalizeTrader(trader, trader.source);
                    return normalizeTrader(trader, 'weav3r');
                })
                .filter(Boolean);
            traders.forEach((trader) => {
                if (!getTraderId(trader)) statusErrors.push('Marketplace trader has no valid Torn player ID');
            });
            normalized.forEach((trader) => {
                if (trader.reputationKnown === false) statusErrors.push('Marketplace vote counts are incomplete or unavailable');
                if (!getTraderId(trader)) statusErrors.push('Marketplace trader has no valid Torn player ID');
            });

            const reputable = normalized.filter((trader) => {
                if (trader.reputationKnown === false) return false;
                const rating = trader.rating || {};
                const total = Number(rating.total);
                if (!Number.isFinite(total) || total <= 0) return false;
                const upvotes = Number(rating.upvotes);
                return upvotes >= Number(config.minUpvotes || 0) && (upvotes / total) * 100 >= Number(config.minRatingPct || 0);
            });
            const benchmarkPool = reputable.length > 0 ? reputable : normalized;
            benchmarkByItem[item.id] = benchmarkPool.reduce((max, candidate) => Math.max(max, candidate.price || 0), 0);

            const eligible = normalized.filter((trader) => {
                if (config.activeOnly && getActivityStatus(trader, maxAgeSec) === 'unknown') {
                    unknownActivityCount += 1;
                }
                return filterCandidate(trader, item, config, benchmarkPool);
            });
            eligibleByItem[item.id] = eligible;
        });

        if (config.activeOnly) {
            if (onStatusUpdate) onStatusUpdate('Checking travel status for eligible traders...');
            const statusResult = await runStatusChecks(eligibleByItem, config, shouldContinue);
            statusResult.statusErrors.forEach((error) => statusErrors.push(error));
            statusResult.states.forEach((value, key) => liveStates.set(key, value));

            Object.keys(eligibleByItem).forEach((itemId) => {
                eligibleByItem[itemId] = eligibleByItem[itemId].filter((trader) => {
                    const id = getTraderId(trader);
                    if (!id) return false;
                    const result = liveStates.get(id);
                    return result?.state === 'in_torn';
                });
            });
        }

        if (unknownActivityCount === 0 && statusErrors.length === 0) {
            statusErrors.push('');
        }
        statusErrors = statusErrors.filter(Boolean);

        const perItemTrades = [];
        let perItemTotal = 0;
        items.forEach((item) => {
            const eligible = eligibleByItem[item.id] || [];
            if (eligible.length === 0) return;
            const sorted = [...eligible].sort((a, b) => {
                if (b.price !== a.price) return b.price - a.price;
                return (getTraderId(a) || 0) - (getTraderId(b) || 0);
            });
            const best = sorted[0];
            perItemTrades.push({
                item,
                trader: best,
                total: best.price * item.sellQty
            });
            perItemTotal += best.price * item.sellQty;
        });

        const groupedMap = new Map();
        perItemTrades.forEach(({ item, trader }) => {
            const key = getTraderKey(trader);
            if (!groupedMap.has(key)) {
                groupedMap.set(key, { trader, items: [], total: 0 });
            }
            const trade = groupedMap.get(key);
            const benchmark = benchmarkByItem[item.id] || 0;
            const unitPrice = trader.price;
            const diffCashUnit = unitPrice - benchmark;
            const diffCashTotal = diffCashUnit * item.sellQty;
            const diffPct = benchmark > 0 ? (diffCashUnit / benchmark) * 100 : 0;
            const isBestFit = diffCashUnit >= 0 || Math.abs(diffPct) < 0.05;
            trade.items.push({
                item,
                unitPrice,
                maxPrice: benchmark,
                diffCashUnit,
                diffCashTotal,
                diffPct,
                isBestFit
            });
            trade.total += unitPrice * item.sellQty;
        });
        const grouped = Array.from(groupedMap.values()).sort((a, b) => {
            if (b.total !== a.total) return b.total - a.total;
            return (getTraderId(a.trader) || 0) - (getTraderId(b.trader) || 0);
        });

        const candidateIds = new Set();
        items.forEach((item) => {
            (eligibleByItem[item.id] || []).forEach((trader) => {
                const id = getTraderId(trader);
                if (id) candidateIds.add(id);
            });
        });

        const baskets = [];
        const partialBaskets = [];
        Array.from(candidateIds).forEach((id) => {
            const basketItems = [];
            let covered = true;
            let total = 0;
            items.forEach((item) => {
                const candidates = (eligibleByItem[item.id] || []).filter((trader) => getTraderId(trader) === id);
                if (candidates.length === 0) {
                    covered = false;
                    return;
                }
                const sorted = [...candidates].sort((a, b) => b.price - a.price);
                const best = sorted[0];
                const benchmark = benchmarkByItem[item.id] || 0;
                const diffCashUnit = best.price - benchmark;
                const diffCashTotal = diffCashUnit * item.sellQty;
                const diffPct = benchmark > 0 ? (diffCashUnit / benchmark) * 100 : 0;
                const isBestFit = diffCashUnit >= 0 || Math.abs(diffPct) < 0.05;
                basketItems.push({
                    item,
                    trader: best,
                    unitPrice: best.price,
                    totalPrice: best.price * item.sellQty,
                    maxPrice: benchmark,
                    diffCashUnit,
                    diffCashTotal,
                    diffPct,
                    isBestFit
                });
                total += best.price * item.sellQty;
            });
            if (basketItems.length > 0) {
                partialBaskets.push({
                    trader: basketItems[0].trader,
                    items: basketItems,
                    total
                });
            }
            if (covered) {
                baskets.push({
                    trader: basketItems[0].trader,
                    items: basketItems,
                    total
                });
            }
        });
        baskets.sort((a, b) => b.total - a.total || (getTraderId(a.trader) || 0) - (getTraderId(b.trader) || 0));
        partialBaskets.sort((a, b) => b.total - a.total || (getTraderId(a.trader) || 0) - (getTraderId(b.trader) || 0));

        const unassigned = items.filter((item) => !(eligibleByItem[item.id] || []).length);
        return {
            grouped,
            unassigned,
            statusErrors,
            unknownActivityCount,
            baskets,
            partialBaskets,
            perItemTotal
        };
    }

    function formatTimeAgo(timestamp) {
        if (!timestamp) return 'Unknown';
        const seconds = Math.max(0, Math.floor(Date.now() / 1000) - Number(timestamp));
        if (seconds < 60) return 'just now';
        if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
        if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
        return `${Math.floor(seconds / 86400)}d ago`;
    }

    function injectStyles() {
        const css = `
      #tc-native-smart-trader { background:#333 !important; border:1px solid #333; border-radius:4px; margin:8px 0 12px; padding:10px 14px; color:#ccc; box-sizing:border-box; font-family:Arial,Helvetica,sans-serif; }
      .tc-st-topbar,.tc-st-heading { display:flex; align-items:center; }
      .tc-st-topbar { justify-content:space-between; gap:8px; flex-wrap:wrap; }
      .tc-st-heading { gap:8px; font-size:13px; font-weight:bold; color:#fff; }
      .tc-st-actions { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
      .tc-st-pill { font-size:11px; font-weight:bold; background:#19385c; border:1px solid #28547f; color:#8bbcef; border-radius:10px; padding:1px 8px; }
      .tc-st-btn { border:1px solid #444 !important; background:#333 !important; color:#ccc !important; padding:4px 10px !important; border-radius:3px !important; font:bold 11px Arial,Helvetica,sans-serif !important; cursor:pointer; }
      .tc-st-btn:hover { background:#404040 !important; color:#fff !important; }
      .tc-st-btn-action { background:#669c04 !important; border-color:#58831c !important; color:#fff !important; }
      .tc-st-btn-action:hover { background:#7db828 !important; }
      .tc-st-settings-panel { display:none; background:#141414; border:1px solid #2e2e2e; border-radius:4px; padding:10px 12px; margin-top:8px; }
      .tc-st-settings-panel.open { display:block; }
      .tc-st-settings-header { display:flex; justify-content:space-between; align-items:center; font-weight:bold; font-size:12px; color:#fff; margin-bottom:8px; }
      .tc-st-settings-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr)); gap:12px; }
      .tc-st-settings-grid label,.tc-st-settings-grid span { display:block; color:#aaa; font-size:11px; margin-bottom:3px; }
      .tc-st-settings-grid span { font-size:10px; line-height:1.4; }
      .tc-st-settings-grid input[type="password"],.tc-st-settings-grid input[type="number"] { width:100%; height:22px; box-sizing:border-box; color:#fff; background:#0d0d0d; border:1px solid #333; border-radius:3px; padding:0 6px; }
      .tc-st-filters-bar { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,130px),1fr)); gap:12px; margin-top:8px; padding-top:8px; border-top:1px solid #2f2f2f; font-size:11px; color:#aaa; }
      .tc-st-filter-item { min-width:0; }
      .tc-st-filter-item label { display:flex; justify-content:space-between; align-items:center; gap:4px; margin-bottom:3px; color:#bbb; font-size:11px; }
      .tc-st-filter-item b { color:#85b922; }
      .tc-st-filter-item input[type="range"] { width:100%; height:4px; accent-color:#669c04; cursor:pointer; }
      .tc-st-filter-item input[type="checkbox"] { accent-color:#669c04; }
      .tc-st-warning { background:#4a1c1c !important; border:1px solid #7a2a2a !important; color:#e0a0a0 !important; padding:6px 10px !important; border-radius:3px !important; margin-top:6px !important; font-size:11px !important; line-height:1.4 !important; }
      #tc-st-results-container:not(:empty) { margin-top:10px; }
      .tc-st-results-status { font-size:12px; margin-bottom:8px; color:#79abdd; font-weight:bold; }
      .tc-st-results-status:empty { display:none; }
      .tc-st-section-title { font-size:12px; font-weight:bold; color:#ddd; margin:10px 0 6px; }
      .tc-st-section-title:first-child { margin-top:0; }
      .tc-st-section-note { font-size:10px; color:#888; font-weight:normal; margin-left:6px; }
      .tc-st-trade-card { background:#333; border:1px solid #252525; border-radius:4px; padding:10px 12px; margin-bottom:8px; box-sizing:border-box; max-width:100%; overflow-wrap:anywhere; }
      .tc-st-card-header,.tc-st-card-profile,.tc-st-card-actions { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
      .tc-st-card-header { justify-content:space-between; margin-bottom:8px; }
      .tc-st-trader-link { color:#fff; font-weight:bold; }
      .tc-st-badge-up { background:#1c3611; border:1px solid #32581c; color:#85b922; font-size:10px; padding:1px 5px; border-radius:3px; }
      .tc-st-badge-items { background:#18314a; border:1px solid #28547f; color:#79abdd; font-size:10px; padding:1px 5px; border-radius:3px; }
      .tc-st-activity { color:#888; font-size:10px; }
      .tc-st-card-item { display:flex; flex-wrap:wrap; justify-content:space-between; gap:4px; font-size:12px; }
      .tc-st-card-price,.tc-st-card-total strong { color:#85b922; font-weight:bold; }
      .tc-st-card-total { text-align:right; margin-top:6px; font-weight:bold; font-size:12px; }
      .tc-item-row-ctrl { display:inline-flex !important; flex-wrap:wrap !important; align-items:center !important; gap:3px !important; background:#1a1a1a !important; border:1px solid #333 !important; border-radius:3px !important; margin:0 0 0 6px !important; padding:2px 4px !important; height:auto !important; line-height:normal !important; vertical-align:middle !important; box-sizing:border-box !important; }
      .tc-item-row-ctrl input[type="checkbox"] { width:14px !important; height:14px !important; margin:0 !important; }
      .tc-item-row-ctrl input[type="number"] { width:52px !important; height:22px !important; margin:0 !important; padding:0 3px !important; color:#fff !important; background:#0d0d0d !important; border:1px solid #555 !important; box-sizing:border-box !important; }
      .tc-item-row-ctrl button { height:22px !important; padding:0 5px !important; color:#fff !important; background:#2a2a2a !important; border:1px solid #555 !important; border-radius:2px !important; cursor:pointer !important; }
      #tc-native-smart-trader :focus-visible,.tc-item-row-ctrl :focus-visible { outline:2px solid #8bbcef !important; outline-offset:2px !important; }
      @media (max-width:360px) { #tc-native-smart-trader { max-width:100%; overflow-x:hidden; } .tc-st-topbar > div { max-width:100%; flex-wrap:wrap; } }
    `;
        if (typeof GM_addStyle === 'function') {
            try {
                GM_addStyle(css);
                return;
            } catch {
                console.warn('[Smart Trader] Userscript style injection failed; using a style element.');
            }
        }
        const style = document.createElement('style');
        style.textContent = css;
        (document.head || document.documentElement).appendChild(style);
    }

    function makeTextElement(tagName, text, className) {
        const element = document.createElement(tagName);
        if (text !== undefined) element.textContent = text;
        if (className) element.className = className;
        return element;
    }

    function injectTopPanel() {
        if (document.getElementById('tc-native-smart-trader')) return;
        const contentTitle = document.querySelector('.content-title');
        const contentWrapper = document.querySelector('.content-wrapper');
        if (!contentWrapper) return;
        const config = getConfig();

        const panel = makeTextElement('div', undefined, '');
        panel.id = 'tc-native-smart-trader';

        const topbar = makeTextElement('div', undefined, 'tc-st-topbar');
        const heading = makeTextElement('div', '⚖️ Smart Trader', 'tc-st-heading');
        const counter = makeTextElement('span', '0 items selected', 'tc-st-pill');
        counter.id = 'tc-st-selected-counter';
        heading.appendChild(counter);
        topbar.appendChild(heading);

        const actions = makeTextElement('div', undefined, 'tc-st-actions');
        const settingsButton = makeTextElement('button', '⚙️');
        settingsButton.type = 'button';
        settingsButton.id = 'tc-st-btn-settings';
        settingsButton.setAttribute('aria-controls', 'tc-st-settings-box');
        settingsButton.setAttribute('aria-expanded', 'false');
        settingsButton.setAttribute('aria-label', 'Settings');
        const selectAllButton = makeTextElement('button', 'Select All Visible');
        selectAllButton.type = 'button';
        selectAllButton.id = 'tc-st-btn-sel-all';
        const clearButton = makeTextElement('button', 'Clear All');
        clearButton.type = 'button';
        clearButton.id = 'tc-st-btn-clear';
        const runButton = makeTextElement('button', '🚀 Find Best Buyers');
        runButton.type = 'button';
        runButton.id = 'tc-st-btn-run';
        [settingsButton, selectAllButton, clearButton, runButton].forEach((button) => {
            button.className = 'tc-st-btn';
            actions.appendChild(button);
        });
        runButton.className = 'tc-st-btn tc-st-btn-action';
        topbar.appendChild(actions);
        panel.appendChild(topbar);
        panel.appendChild(
            makeTextElement(
                'div',
                'Find Best Buyers sends selected item IDs to Weav3r and, if enabled with a key, requests TornExchange listings. Third-party review is required.'
            )
        );

        const apiKeyWarning = makeTextElement(
            'div',
            '⚠️ No Torn API key set. Live travel checks will be skipped, and "Active in Torn only" may filter out all traders.',
            'tc-st-warning'
        );
        apiKeyWarning.id = 'tc-st-api-key-warning';
        apiKeyWarning.style.display = config.apiKey.trim() ? 'none' : 'block';
        panel.appendChild(apiKeyWarning);

        const settingsBox = makeTextElement('div', undefined, 'tc-st-settings-panel');
        settingsBox.id = 'tc-st-settings-box';
        const settingsHeader = makeTextElement('div', undefined, 'tc-st-settings-header');
        const settingsTitle = makeTextElement('span', '⚙️ Settings');
        const closeButton = makeTextElement('button', '×', 'tc-st-btn');
        closeButton.type = 'button';
        closeButton.id = 'tc-st-settings-close';
        closeButton.setAttribute('aria-label', 'Close Settings');
        settingsHeader.appendChild(settingsTitle);
        settingsHeader.appendChild(closeButton);
        settingsBox.appendChild(settingsHeader);
        const settingsGrid = makeTextElement('div', undefined, 'tc-st-settings-grid');
        settingsBox.appendChild(settingsGrid);

        function addKeyInput(id, labelText, disclosureText, value) {
            const wrapper = makeTextElement('div');
            const label = makeTextElement('label', labelText);
            label.htmlFor = id;
            const input = document.createElement('input');
            input.type = 'password';
            input.id = id;
            input.value = value;
            input.setAttribute('autocomplete', 'off');
            const disclosure = makeTextElement('span', disclosureText);
            wrapper.appendChild(label);
            wrapper.appendChild(input);
            wrapper.appendChild(disclosure);
            settingsGrid.appendChild(wrapper);
        }

        addKeyInput(
            'tc-st-cfg-api-key',
            'Torn Public API Key',
            'Stored in userscript-manager storage or memory only. Sent only to Torn API for travel checks. Public access. Buyer search also sends item IDs to Weav3r and may request TornExchange listings.',
            config.apiKey
        );
        addKeyInput(
            'tc-st-cfg-te-key',
            'TornExchange API Key (optional)',
            'Stored in userscript-manager storage or memory only. Sent only to TornExchange for listings; terms and key access are provider-controlled.',
            config.teApiKey
        );

        const filters = makeTextElement('div', undefined, 'tc-st-filters-bar');
        [
            ['tc-st-min-profit', 'Price Rating', 'range', 0, 100, config.minProfitPct],
            ['tc-st-min-rating', 'Min Rating', 'range', 0, 100, config.minRatingPct],
            ['tc-st-min-upvotes', 'Min Upvotes', 'range', 0, Math.max(100, config.minUpvotes), config.minUpvotes],
            ['tc-st-cluster-bonus', 'Cluster Bonus', 'range', 0, 100, config.consolidationBoost],
            ['tc-st-last-action', 'Maximum inactivity (minutes)', 'number', 1, 1440, config.lastActionMinutes],
            ['tc-st-max-offers', 'Max offers shown per section', 'number', 1, 100, config.maxOffers],
            ['tc-st-active-only', 'Active in Torn only', 'checkbox', 0, 0, config.activeOnly],
            ['tc-st-te-enabled', 'Use TornExchange listings', 'checkbox', 0, 0, config.teEnabled]
        ].forEach(([id, labelText, type, min, max, value]) => {
            const wrapper = makeTextElement('div', undefined, type === 'range' || id === 'tc-st-active-only' ? 'tc-st-filter-item' : '');
            const label = makeTextElement('label', labelText);
            label.htmlFor = id;
            if (type === 'range') {
                const output = makeTextElement('b', `${value}${id === 'tc-st-min-upvotes' ? '' : '%'}`);
                output.id = `${id}-value`;
                label.appendChild(output);
            }
            const input = document.createElement('input');
            input.id = id;
            input.type = type;
            if (type === 'checkbox') input.checked = value;
            else {
                input.min = String(min);
                input.max = String(max);
                input.value = String(value);
            }
            wrapper.appendChild(label);
            if (id === 'tc-st-active-only') label.appendChild(input);
            else wrapper.appendChild(input);
            (type === 'range' || id === 'tc-st-active-only' ? filters : settingsGrid).appendChild(wrapper);
        });

        const resultsContainer = makeTextElement('div');
        resultsContainer.id = 'tc-st-results-container';
        const status = makeTextElement('div', '', 'tc-st-results-status');
        status.id = 'tc-st-results-status';
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        status.setAttribute('aria-atomic', 'true');
        const cards = makeTextElement('div');
        cards.id = 'tc-st-cards-deck';
        resultsContainer.appendChild(status);
        resultsContainer.appendChild(cards);
        panel.appendChild(settingsBox);
        panel.appendChild(filters);
        panel.appendChild(resultsContainer);

        if (contentTitle) contentTitle.insertAdjacentElement('afterend', panel);
        else contentWrapper.prepend(panel);
        bindPanelEvents();
    }

    function bindPanelEvents() {
        const settingsButton = document.getElementById('tc-st-btn-settings');
        const settingsBox = document.getElementById('tc-st-settings-box');
        const closeButton = document.getElementById('tc-st-settings-close');
        if (settingsButton && settingsBox) {
            settingsButton.addEventListener('click', () => {
                const isOpen = settingsBox.classList.contains('open');
                settingsBox.classList.toggle('open');
                settingsButton.setAttribute('aria-expanded', String(!isOpen));
            });
        }
        if (closeButton && settingsBox && settingsButton) {
            closeButton.addEventListener('click', () => {
                settingsBox.classList.remove('open');
                settingsButton.setAttribute('aria-expanded', 'false');
                settingsButton.focus();
            });
        }

        const apiKeyInput = document.getElementById('tc-st-cfg-api-key');
        const teKeyInput = document.getElementById('tc-st-cfg-te-key');
        const apiKeyWarning = document.getElementById('tc-st-api-key-warning');

        function updateApiKeyWarning() {
            if (apiKeyWarning) {
                apiKeyWarning.style.display = apiKeyInput?.value?.trim() ? 'none' : 'block';
            }
        }

        [apiKeyInput, teKeyInput].forEach((input) => {
            if (input) {
                input.addEventListener('input', () => {
                    saveCurrentConfig();
                    if (input === apiKeyInput) updateApiKeyWarning();
                });
            }
        });
        updateApiKeyWarning();

        function saveCurrentConfig() {
            saveConfig({
                apiKey: apiKeyInput?.value?.trim() || '',
                teApiKey: teKeyInput?.value?.trim() || ''
            });
            invalidateAnalysis();
        }
        [
            ['tc-st-min-profit', 'minProfitPct'],
            ['tc-st-min-rating', 'minRatingPct'],
            ['tc-st-min-upvotes', 'minUpvotes'],
            ['tc-st-cluster-bonus', 'consolidationBoost'],
            ['tc-st-last-action', 'lastActionMinutes'],
            ['tc-st-max-offers', 'maxOffers'],
            ['tc-st-active-only', 'activeOnly'],
            ['tc-st-te-enabled', 'teEnabled']
        ].forEach(([id, key]) => {
            const input = document.getElementById(id);
            if (!input) return;
            input.addEventListener(input.type === 'range' ? 'input' : 'change', () => {
                if (input.type === 'checkbox') {
                    saveConfig({ [key]: input.checked });
                } else {
                    const value = Number(input.value);
                    if (!input.value.trim() || !Number.isFinite(value) || value < Number(input.min) || value > Number(input.max)) {
                        input.setCustomValidity('Enter a value within the allowed range.');
                        input.reportValidity();
                        return;
                    }
                    input.setCustomValidity('');
                    const normalizedValue = key === 'maxOffers' ? Math.max(1, Math.floor(value)) : value;
                    saveConfig({ [key]: normalizedValue });
                    if (input.type === 'range') {
                        const output = document.getElementById(`${id}-value`);
                        if (output) output.textContent = `${value}${id === 'tc-st-min-upvotes' ? '' : '%'}`;
                    }
                }
                invalidateAnalysis();
            });
        });
        const selectAllButton = document.getElementById('tc-st-btn-sel-all');
        if (selectAllButton)
            selectAllButton.addEventListener('click', () => {
                document.querySelectorAll('.tc-item-row-ctrl input[type="checkbox"]').forEach((checkbox) => {
                    const row = checkbox.closest('li');
                    if (
                        row &&
                        row.offsetParent !== null &&
                        row.getBoundingClientRect().height > 0 &&
                        window.getComputedStyle(row).visibility !== 'hidden' &&
                        !checkbox.checked
                    ) {
                        checkbox.checked = true;
                        checkbox.dispatchEvent(new Event('change'));
                    }
                });
            });
        const clearButton = document.getElementById('tc-st-btn-clear');
        if (clearButton)
            clearButton.addEventListener('click', () => {
                invalidateAnalysis();
                selectedItems.clear();
                document.querySelectorAll('.tc-item-row-ctrl input[type="checkbox"]').forEach((checkbox) => {
                    checkbox.checked = false;
                });
                updateCounter();
            });
        const runButton = document.getElementById('tc-st-btn-run');
        if (runButton)
            runButton.addEventListener('click', () => {
                // Debounce rapid clicks (e.g. accidental double-click) so that
                // the second click does not immediately cancel the run that the
                // first click just started.
                const now = Date.now();
                if (now - lastRunClickTimestamp < RUN_CLICK_DEBOUNCE_MS) return;
                lastRunClickTimestamp = now;

                if (analysisRunning) {
                    if (activeWeav3rQueue) {
                        cancelWeav3rQueue();
                    } else {
                        cancelActiveTornStatusRequests();
                        analysisGeneration += 1;
                    }
                    runButton.disabled = true;
                    const status = document.getElementById('tc-st-results-status');
                    if (status) status.textContent = 'Stopping search after the current request...';
                    return;
                }
                return runBuyerAnalysis();
            });
    }

    function invalidateAnalysis() {
        analysisGeneration += 1;
        cancelWeav3rQueue();
        cancelActiveTornStatusRequests();
        const runButton = document.getElementById('tc-st-btn-run');
        const cards = document.getElementById('tc-st-cards-deck');
        const status = document.getElementById('tc-st-results-status');
        if (runButton && analysisRunning) runButton.disabled = true;
        if (cards) cards.replaceChildren();
        if (status) status.textContent = '';
    }

    function stripRowQuantityMarkers(name, quantity) {
        const amount = Number(quantity);
        if (!Number.isInteger(amount) || amount <= 0) return name;
        const marker = `(?:x\\s*${amount}|${amount}\\s*x)`;
        return name
            .replace(new RegExp(`^${marker}\\s+`, 'i'), '')
            .replace(new RegExp(`\\s+${marker}$`, 'i'), '')
            .trim();
    }

    function getRowItemName(row, itemId, quantity) {
        if (!row) return itemId ? `Item #${itemId}` : '';
        const selectors = ['.title', '.item-name', '.name', '.name-wrap', '.desc'];
        for (const selector of selectors) {
            const specific = row.querySelector(selector);
            if (specific) {
                const text = normalizeString(specific.textContent ?? specific.innerText)
                    .replace(/\s+/g, ' ')
                    .trim();
                const name = stripRowQuantityMarkers(text, quantity);
                if (name) return name;
            }
        }
        return itemId ? `Item #${itemId}` : '';
    }

    function injectRowControls() {
        const itemRows = document.querySelectorAll('ul.items-cont > li[data-item], .items-list li[data-item]');
        itemRows.forEach((row) => {
            if (row.closest?.('#loadout-wrap, .loadout-wrap, .loadout-wrapper, .loadout, .equipped')) return;
            if (row.querySelector?.('.tc-item-row-ctrl')) return;
            const rawId = row.getAttribute?.('data-item');
            const id = Number(rawId);
            if (!Number.isInteger(id) || id <= 0) return;
            let quantity = 1;
            const quantityElement = row.querySelector?.('.qty, .quantity, .amount, .count');
            if (quantityElement?.textContent) {
                const match = quantityElement.textContent.replace(/,/g, '').match(/\d+/);
                if (match) quantity = Math.max(1, Number(match[0]));
            } else {
                const match = (row.textContent || '').replace(/,/g, '').match(/x\s*(\d+)/i);
                if (match) quantity = Math.max(1, Number(match[1]));
            }
            const name = getRowItemName(row, id, quantity);

            const control = document.createElement('span');
            control.className = 'tc-item-row-ctrl';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.setAttribute('aria-label', `Select ${name}`);
            checkbox.setAttribute('data-st-id', String(id));
            checkbox.checked = selectedItems.has(id);
            const quantityLabel = makeTextElement('span', 'Sell:');
            const quantityInput = document.createElement('input');
            quantityInput.type = 'number';
            quantityInput.min = '1';
            quantityInput.max = String(quantity);
            quantityInput.value = String(Math.min(quantity, selectedItems.get(id)?.sellQty || quantity));
            quantityInput.setAttribute('aria-label', `Sell quantity for ${name}`);
            quantityInput.setAttribute('data-st-qty', String(id));
            const maxButton = makeTextElement('button', 'MAX');
            maxButton.type = 'button';
            maxButton.setAttribute('aria-label', `Set maximum quantity for ${name}`);
            maxButton.setAttribute('data-st-max', String(id));
            control.appendChild(checkbox);
            control.appendChild(quantityLabel);
            control.appendChild(quantityInput);
            control.appendChild(maxButton);
            control.addEventListener('click', (event) => event.stopPropagation());
            control.addEventListener('mousedown', (event) => event.stopPropagation());
            const titleTarget = row.querySelector?.('.name, .title, .item-name') || row;
            if (titleTarget !== row && titleTarget.insertAdjacentElement) titleTarget.insertAdjacentElement('afterend', control);
            else if (titleTarget.append) titleTarget.append(control);
            else titleTarget.appendChild(control);

            checkbox.addEventListener('change', () => {
                invalidateAnalysis();
                if (checkbox.checked) {
                    selectedItems.set(id, {
                        id,
                        name,
                        maxQty: quantity,
                        sellQty: Math.max(1, Math.min(quantity, Number(quantityInput.value) || 1))
                    });
                } else {
                    selectedItems.delete(id);
                }
                updateCounter();
            });
            quantityInput.addEventListener('input', () => {
                if (!selectedItems.has(id)) return;
                invalidateAnalysis();
                const value = Math.max(1, Math.min(quantity, Number(quantityInput.value) || 1));
                quantityInput.value = String(value);
                const item = selectedItems.get(id);
                selectedItems.set(id, { ...item, sellQty: value });
            });
            maxButton.addEventListener('click', () => {
                invalidateAnalysis();
                quantityInput.value = String(quantity);
                checkbox.checked = true;
                selectedItems.set(id, { id, name, maxQty: quantity, sellQty: quantity });
                updateCounter();
            });
        });
    }

    function updateCounter() {
        const counter = document.getElementById('tc-st-selected-counter');
        if (counter) {
            const count = selectedItems.size;
            counter.textContent = `${count} item${count === 1 ? '' : 's'} selected`;
        }
    }

    function buildItemBadge(entry) {
        if (entry.isBestFit) {
            const span = document.createElement('span');
            span.style.cssText = 'color:#85b922; font-size:10px; font-weight:bold; margin-left:4px;';
            span.title = 'Top offer across all sources';
            span.textContent = '(Best)';
            return span;
        }
        if (
            entry.isBestFit === false &&
            entry.diffPct !== undefined &&
            entry.maxPrice !== undefined &&
            entry.diffCashUnit !== undefined &&
            entry.diffCashTotal !== undefined
        ) {
            const unitLoss = formatMoney(Math.abs(entry.diffCashUnit));
            const totalLoss = formatMoney(Math.abs(entry.diffCashTotal));
            const topOffer = formatMoney(entry.maxPrice);
            const span = document.createElement('span');
            span.style.cssText = 'color:#e05252; font-size:10px; font-weight:bold; margin-left:4px;';
            span.title = `Cluster adjusted: -${unitLoss} each (-${totalLoss} total) vs top offer of ${topOffer}`;
            span.textContent = `(${entry.diffPct.toFixed(1)}%)`;
            return span;
        }
        return null;
    }

    function createTradeCard(trade) {
        const card = document.createElement('div');
        card.className = 'tc-st-trade-card';
        const header = makeTextElement('div', undefined, 'tc-st-card-header');
        const profileArea = makeTextElement('div', undefined, 'tc-st-card-profile');
        const traderId = getTraderId(trade.trader);
        if (traderId) {
            const link = makeTextElement('a', `${getTraderName(trade.trader)} [${traderId}]`);
            link.href = `https://www.torn.com/profiles.php?XID=${traderId}`;
            link.className = 'tc-st-trader-link';
            profileArea.appendChild(link);
        } else {
            profileArea.appendChild(makeTextElement('span', getTraderName(trade.trader)));
        }
        if (trade.trader.reputationKnown !== false && trade.trader.rating) {
            const { upvotes = 0, downvotes = 0 } = trade.trader.rating;
            profileArea.appendChild(makeTextElement('span', `👍 ${formatNum(upvotes)} / 👎 ${formatNum(downvotes)}`, 'tc-st-badge-up'));
        }
        if (trade.trader.sponsored) profileArea.appendChild(makeTextElement('span', 'Sponsored', 'tc-st-badge-items'));
        profileArea.appendChild(makeTextElement('span', `${trade.items.length} Item(s)`, 'tc-st-badge-items'));
        if (trade.trader.last_action)
            profileArea.appendChild(makeTextElement('span', `Active: ${formatTimeAgo(trade.trader.last_action)}`, 'tc-st-activity'));
        const actions = makeTextElement('div', undefined, 'tc-st-card-actions');
        const copyButton = createCopyNoteButton(trade);
        copyButton.className = 'tc-st-btn';
        actions.appendChild(copyButton);
        if (traderId) {
            const tradeLink = makeTextElement('a', 'Start Trade');
            const note = buildTradeNoteForTrade(trade);
            tradeLink.href = `https://www.torn.com/trade.php#step=start&userID=${traderId}&description=${encodeURIComponent(note)}`;
            tradeLink.className = 'tc-st-btn tc-st-btn-action';
            actions.appendChild(tradeLink);
        }
        header.appendChild(profileArea);
        header.appendChild(actions);
        card.appendChild(header);

        const itemsContainer = makeTextElement('div');
        trade.items.forEach((entry) => {
            const row = makeTextElement('div', undefined, 'tc-st-card-item');
            const { label, total } = formatTradeItem(entry.item.name, entry.item.sellQty, entry.unitPrice);
            const labelSpan = makeTextElement('span', label);
            const badge = buildItemBadge(entry);
            if (badge) {
                labelSpan.appendChild(document.createTextNode(' '));
                labelSpan.appendChild(badge);
            }
            row.appendChild(labelSpan);
            row.appendChild(makeTextElement('span', ` | ${total}`, 'tc-st-card-price'));
            itemsContainer.appendChild(row);
        });
        card.appendChild(itemsContainer);

        const subtotal = makeTextElement('div', 'Trade Subtotal: ', 'tc-st-card-total');
        subtotal.appendChild(makeTextElement('strong', formatMoney(trade.total)));
        card.appendChild(subtotal);
        return card;
    }

    function appendSectionTitle(container, title, total, shown) {
        const titleElement = makeTextElement('div', undefined, 'tc-st-section-title');
        titleElement.appendChild(document.createTextNode(title));
        if (total > shown) {
            const note = makeTextElement('span', `showing top ${shown} of ${total}`, 'tc-st-section-note');
            titleElement.appendChild(note);
        }
        container.appendChild(titleElement);
    }

    async function runBuyerAnalysis() {
        if (analysisRunning) return;
        const items = Array.from(selectedItems.values(), (item) => ({ ...item }));
        const runButton = document.getElementById('tc-st-btn-run');
        const resultsContainer = document.getElementById('tc-st-results-container');
        const status = document.getElementById('tc-st-results-status');
        const cards = document.getElementById('tc-st-cards-deck');
        if (items.length === 0) {
            if (status) status.textContent = 'Select at least one inventory item';
            return;
        }
        if (resultsContainer) resultsContainer.style.display = 'block';
        if (cards) cards.replaceChildren();

        analysisRunning = true;
        if (runButton) runButton.textContent = 'Stop Search';
        const runGeneration = ++analysisGeneration;
        const config = getConfig();
        const maxOffers = Math.max(1, Math.floor(Number(config.maxOffers) || 3));
        const queue = { cancelled: false, wake: null };
        activeWeav3rQueue = queue;
        try {
            const lookupSummary = await loadWeav3rForBasket(items, status, queue);
            activeWeav3rQueue = null;
            if (runGeneration !== analysisGeneration) return;
            if (queue.cancelled) {
                if (status) status.textContent = 'Search cancelled; click 🚀 Find Best Buyers to run again.';
                if (cards) cards.replaceChildren();
                return;
            }
            if (config.teEnabled && normalizeString(config.teApiKey).trim()) {
                const cached = teListingsCache.get(simpleCacheIdentity(config.teApiKey.trim()));
                if (!isFreshMarketplaceResult(cached)) {
                    if (status) status.textContent = `${lookupSummary}. Loading TornExchange listings...`;
                    await loadTornExchangeListingsFromButton(config);
                }
            }
            if (runGeneration !== analysisGeneration) return;
            const traderMap = {};
            let hasFreshData = false;
            let hasAnyData = false;
            const allErrors = [];

            items.forEach((item) => {
                const data = getItemTraders(item.id, config);
                if (data.traders.length > 0) hasFreshData = true;
                if (data.traders.length > 0 || data.staleOffers.length > 0) hasAnyData = true;
                allErrors.push(...data.errors.map((error) => `Item ${item.id}: ${error}`));
                allErrors.push(...data.notes.map((note) => `Item ${item.id}: ${note}`));
                traderMap[item.id] = data.traders;
            });

            const freshResults = items.map((item) => weav3rResults.get(Number(item.id))).filter(isFreshMarketplaceResult);
            const teResult = config.teEnabled && config.teApiKey ? teListingsCache.get(simpleCacheIdentity(config.teApiKey.trim())) : null;
            if (isFreshMarketplaceResult(teResult)) freshResults.push(teResult);
            if (runGeneration !== analysisGeneration) return;
            if (status) status.textContent = 'Analyzing loaded marketplace data...';
            const result = await groupTradesAsync(
                items,
                traderMap,
                config,
                (message) => {
                    if (runGeneration === analysisGeneration && status) status.textContent = message;
                },
                () => runGeneration === analysisGeneration && !queue.cancelled
            );
            if (runGeneration !== analysisGeneration) return;
            if (freshResults.some((entry) => !isFreshMarketplaceResult(entry))) {
                if (status) status.textContent = 'Displayed prices are now over five minutes old. Click 🚀 Find Best Buyers to refresh.';
                if (cards) cards.appendChild(makeTextElement('div', 'Displayed prices are now over five minutes old.'));
                return;
            }

            if (!hasFreshData) {
                const stale = items.some((item) => {
                    const data = getItemTraders(item.id, config);
                    return data.staleOffers.length > 0;
                });
                if (status)
                    status.textContent = stale
                        ? allErrors.join(' ') || 'Displayed prices are now over five minutes old. Click 🚀 Find Best Buyers to refresh.'
                        : allErrors.length > 0
                          ? allErrors.join(' ')
                          : 'No marketplace listings are available.';
                if (status) status.textContent = `${lookupSummary}. ${status.textContent}`;
                if (cards) {
                    cards.replaceChildren();
                    if (stale) {
                        let staleCount = 0;
                        const details = document.createElement('details');
                        details.open = false;
                        const offers = makeTextElement('div');
                        items.forEach((item) => {
                            const staleOffers = getItemTraders(item.id, config).staleOffers;
                            staleCount += staleOffers.length;
                            staleOffers.forEach((offer) => {
                                offers.appendChild(makeTextElement('div', `${getTraderName(offer)} @ ${formatMoney(offer.price)}`));
                            });
                        });
                        const summary = makeTextElement('summary', `${staleCount} stale offers excluded from recommendations`);
                        details.appendChild(summary);
                        details.appendChild(offers);
                        cards.appendChild(details);
                        cards.appendChild(makeTextElement('div', `${staleCount} stale offers excluded from recommendations. Click 🚀 Find Best Buyers to refresh.`));
                        cards.appendChild(makeTextElement('div', allErrors.join(' ')));
                    } else {
                        cards.appendChild(makeTextElement('div', 'No marketplace listings'));
                    }
                }
                setTimeout(() => {
                    if (runGeneration !== analysisGeneration) return;
                }, 0);
                return;
            }

            if (cards) {
                cards.replaceChildren();

                const baskets = result.baskets || [];
                if (baskets.length > 0) {
                    appendSectionTitle(cards, 'Full-basket buyers', baskets.length, Math.min(baskets.length, maxOffers));
                    baskets.slice(0, maxOffers).forEach((basket) => {
                        cards.appendChild(createTradeCard({ trader: basket.trader, items: basket.items, total: basket.total }));
                    });
                } else {
                    const noBasket = makeTextElement('div', 'No full-basket buyer');
                    cards.appendChild(noBasket);
                }

                const partialBaskets = (result.partialBaskets || []).filter((basket) => basket.items.length < items.length);
                if (partialBaskets.length > 0) {
                    appendSectionTitle(cards, 'Partial-basket buyers', partialBaskets.length, Math.min(partialBaskets.length, maxOffers));
                    partialBaskets.slice(0, maxOffers).forEach((basket) => {
                        cards.appendChild(createTradeCard({ trader: basket.trader, items: basket.items, total: basket.total }));
                    });
                }

                if (items.length > 1 && (result.grouped || []).length > 0) {
                    const grouped = result.grouped || [];
                    appendSectionTitle(cards, 'Per-item alternatives', grouped.length, Math.min(grouped.length, maxOffers));
                    grouped.slice(0, maxOffers).forEach((trade) => {
                        cards.appendChild(createTradeCard(trade));
                    });
                }

                const staleOffers = items.flatMap((item) => getItemTraders(item.id, config).staleOffers);
                if (staleOffers.length > 0) {
                    const details = document.createElement('details');
                    details.appendChild(makeTextElement('summary', `${staleOffers.length} stale offers excluded from recommendations`));
                    staleOffers.forEach((offer) => {
                        details.appendChild(makeTextElement('div', `${getTraderName(offer)} @ ${formatMoney(offer.price)}`));
                    });
                    cards.appendChild(details);
                }
                if (!hasAnyData) {
                    const noData = makeTextElement('div', 'No marketplace listings');
                    cards.appendChild(noData);
                }
            }

            if (status) {
                const basketCount = result.baskets?.length || 0;
                const yieldValue = result.perItemTotal || 0;
                status.textContent = `${basketCount} full-basket buyer${basketCount === 1 ? '' : 's'} found | $${formatNum(yieldValue)} per-item payout. ${lookupSummary}. ${[...allErrors, ...result.statusErrors].join(' ')}`;
            }

            const oldestFreshTimestamp = freshResults.reduce((oldest, entry) => {
                const generatedAt = Number(entry.generatedAt);
                const generatedAtMs = generatedAt > 0 ? generatedAt * (generatedAt < 10000000000 ? 1000 : 1) : entry.timestamp;
                return Math.min(oldest, entry.timestamp, generatedAtMs);
            }, Infinity);
            if (Number.isFinite(oldestFreshTimestamp)) {
                const expiresIn = Math.max(0, MARKETPLACE_TTL_MS - (Date.now() - oldestFreshTimestamp));
                setTimeout(
                    () => {
                        if (runGeneration !== analysisGeneration) return;
                        if (cards) {
                            cards.replaceChildren();
                            cards.appendChild(makeTextElement('div', 'Displayed prices are now over five minutes old.'));
                        }
                        if (status)
                            status.textContent =
                                'Displayed prices are now over five minutes old. Click 🚀 Find Best Buyers to refresh.';
                    },
                    expiresIn < 1000 ? 1000 : expiresIn
                );
            }
        } catch (error) {
            if (runGeneration === analysisGeneration && status) {
                status.textContent = `Buyer search failed: ${error instanceof Error ? error.message : 'Unexpected error'}`;
            }
        } finally {
            if (activeWeav3rQueue === queue) activeWeav3rQueue = null;
            analysisRunning = false;
            if (runButton) {
                runButton.disabled = false;
                runButton.textContent = '🚀 Find Best Buyers';
            }
        }
    }

    function formatTradeItem(name, quantity, unitPrice) {
        return {
            label: `${name} X ${formatNum(quantity)} @ ${formatMoney(unitPrice)}`,
            total: formatMoney(quantity * unitPrice)
        };
    }

    function buildTradeNote(entries) {
        const noteParts = entries
            .filter((entry) => Number(entry.quantity) > 0 && Number.isFinite(Number(entry.unitPrice)) && Number(entry.unitPrice) > 0)
            .map((entry) => {
                const quantity = Number(entry.quantity);
                const unitPrice = Number(entry.unitPrice);
                const { label, total } = formatTradeItem(entry.name, quantity, unitPrice);
                return `${label} | ${total}`;
            });
        return noteParts.join('; ');
    }

    function buildTradeNoteForTrade(trade) {
        return buildTradeNote(
            (trade?.items || []).map((entry) => ({
                quantity: entry.item.sellQty,
                name: entry.item.name,
                unitPrice: entry.unitPrice
            }))
        );
    }

    function takePendingTradeNote(traderId, now = Date.now()) {
        const key = 'tc_smart_trader_pendingTradeNote';
        const raw = managerStorageAvailable() ? readManagerValue(key, '') : readLegacyLocalSetting(key, '');
        if (!raw) return '';
        let pending;
        try {
            pending = typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch {
            return '';
        }
        if (!pending || Number(pending.traderId) !== Number(traderId)) return '';
        if (!Number.isFinite(Number(pending.createdAt)) || now - Number(pending.createdAt) >= 10 * 60 * 1000) {
            writeManagerValue(key, '');
            removeLocalSetting(key);
            return '';
        }
        writeManagerValue(key, '');
        removeLocalSetting(key);
        return normalizeString(pending.note);
    }

    function getTradeStartTarget(locationValue) {
        const hash = normalizeString(locationValue?.hash);
        const search = normalizeString(locationValue?.search);
        const combined = `${hash}${hash && search ? '&' : ''}${search}`;
        const stepMatch = combined.match(/(?:#|[?&])step=([^&#]+)/);
        if (!stepMatch || stepMatch[1] !== 'start') return null;
        const idMatch = combined.match(/(?:[?&]|&)userID=(\d+)/) || combined.match(/userID=(\d+)/);
        if (!idMatch) return null;
        const id = Number(idMatch[1]);
        return Number.isInteger(id) && id > 0 ? id : null;
    }

    function getTradeDescriptionFromLocation(locationValue) {
        const hash = normalizeString(locationValue?.hash).replace(/^#/, '');
        const search = normalizeString(locationValue?.search).replace(/^\?/, '');
        const params = new URLSearchParams(`${hash}&${search}`);
        return normalizeString(params.get('description'));
    }

    function findTradeDescriptionInput(root) {
        return root.querySelector('.init-trade .inputs textarea') || root.querySelector('.init-trade textarea');
    }

    function fillTradeDescription(input, note) {
        if (!input || input.value) return false;
        const maxLength = Number(input.maxLength);
        let value = normalizeString(note);
        if (Number.isInteger(maxLength) && maxLength >= 0) value = value.slice(0, maxLength);
        input.value = value;
        input.dispatchEvent(new FakeEventWrapper('input'));
        input.dispatchEvent(new FakeEventWrapper('change'));
        input.dispatchEvent(new FakeEventWrapper('keyup'));
        return true;
    }

    function FakeEventWrapper(type) {
        if (typeof Event === 'function') return new Event(type, { bubbles: true });
        return { type, bubbles: true };
    }

    function createCopyNoteButton(trade) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Copy Note';
        button.addEventListener('click', () => {
            const note = typeof trade === 'string' ? trade : buildTradeNoteForTrade(trade);
            if (navigator.clipboard?.writeText) navigator.clipboard.writeText(note);
            button.textContent = 'Copied';
        });
        return button;
    }

    const smartTraderTestExports = {
        cancelActiveTornStatusRequests,
        cancelWeav3rQueue,
        loadWeav3rForSelectedItem,
        loadTornExchangeListingsFromButton
    };
    void smartTraderTestExports;

    function init() {
        if (window.location?.pathname === '/trade.php') {
            const fillTradeNoteIfAvailable = () => {
                const traderId = getTradeStartTarget(window.location);
                if (!traderId) return false;
                const input = findTradeDescriptionInput(document);
                if (!input) return false;
                const note = getTradeDescriptionFromLocation(window.location) || takePendingTradeNote(traderId);
                if (note) fillTradeDescription(input, note);
                return true;
            };
            const observer = new MutationObserver(() => {
                if (fillTradeNoteIfAvailable()) observer.disconnect();
            });
            observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
            if (fillTradeNoteIfAvailable()) observer.disconnect();
            return;
        }
        injectStyles();
        injectTopPanel();
        injectRowControls();
        const observer = new MutationObserver(() => {
            injectTopPanel();
            injectRowControls();
        });
        const target = document.querySelector('.content-wrapper') || document.body;
        if (target) observer.observe(target, { childList: true, subtree: true });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();