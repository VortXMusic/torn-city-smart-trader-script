// ==UserScript==
// @name         Torn City - Smart Trader
// @namespace    https://torn.com/
// @version      5.5.0
// @description  Bulk trader optimization for torn.com/item.php with Price Rating, live travel checks, Weav3r API, and bulk TornExchange integration. Source badges (W3/TE) on every trade.
// @author       MegaDongMan
// @license      MIT
// @match        https://www.torn.com/item.php*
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

    // ==========================================
    // CONFIGURATION
    // ==========================================
    const DEFAULT_CONFIG = {
        minProfitPct: 95,
        minRatingPct: 90,
        minUpvotes: 10,
        consolidationBoost: 10,
        activeOnly: true,
        lastActionMinutes: 120,
        teApiKey: '',
        teEnabled: true
    };

    function getConfig() {
        return {
            apiKey: GM_getValue('tc_torn_api_key', DEFAULT_CONFIG.apiKey),
            minProfitPct: Number(GM_getValue('tc_min_p_pct', DEFAULT_CONFIG.minProfitPct)),
            minRatingPct: Number(GM_getValue('tc_min_r_pct', DEFAULT_CONFIG.minRatingPct)),
            minUpvotes: Number(GM_getValue('tc_min_up', DEFAULT_CONFIG.minUpvotes)),
            consolidationBoost: Number(GM_getValue('tc_cluster_b', DEFAULT_CONFIG.consolidationBoost)),
            activeOnly: Boolean(GM_getValue('tc_active_only', DEFAULT_CONFIG.activeOnly)),
            lastActionMinutes: Number(GM_getValue('tc_last_act_min', DEFAULT_CONFIG.lastActionMinutes)),
            teApiKey: GM_getValue('tc_te_api_key', DEFAULT_CONFIG.teApiKey),
            teEnabled: Boolean(GM_getValue('tc_te_enabled', DEFAULT_CONFIG.teEnabled))
        };
    }

    function saveConfig(cfg) {
        if (cfg.apiKey !== undefined) GM_setValue('tc_torn_api_key', cfg.apiKey);
        GM_setValue('tc_min_p_pct', Number(cfg.minProfitPct));
        GM_setValue('tc_min_r_pct', Number(cfg.minRatingPct));
        GM_setValue('tc_min_up', Number(cfg.minUpvotes));
        GM_setValue('tc_cluster_b', Number(cfg.consolidationBoost));
        GM_setValue('tc_active_only', Boolean(cfg.activeOnly));
        if (cfg.lastActionMinutes !== undefined) GM_setValue('tc_last_act_min', Number(cfg.lastActionMinutes));
        if (cfg.teApiKey !== undefined) GM_setValue('tc_te_api_key', cfg.teApiKey);
        if (cfg.teEnabled !== undefined) GM_setValue('tc_te_enabled', Boolean(cfg.teEnabled));
    }

    const selectedItems = new Map();
    const traderPriceCache = new Map();
    const traderTornStatusCache = new Map();
    const teBulkCache = new Map();
    const sleep = (ms) => new Promise(res => setTimeout(res, ms));

    function formatNum(n) { return Number(n || 0).toLocaleString('en-US'); }
    function formatMoney(n) { return '$' + Number(n || 0).toLocaleString('en-US'); }

    function getTraderId(t) {
        return t.player_id ?? t.user_id ?? t.id ?? t.trader_id ?? null;
    }

    function getTraderName(t) {
        return t.player_name ?? t.name ?? t.username ?? `Trader #${getTraderId(t) || '?'}`;
    }

    function getTraderKey(t) {
        const id = getTraderId(t);
        if (id) return String(id);
        return 'te:' + getTraderName(t).toLowerCase();
    }

    function formatTimeAgo(ts) {
        if (!ts) return 'Unknown';
        const now = Math.floor(Date.now() / 1000);
        const diff = Math.max(0, now - Number(ts));
        if (diff < 60) return 'just now';
        if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
        if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
        return `${Math.floor(diff / 86400)}d ago`;
    }

    function isTraderActive(trader, maxAgeSec = 7200) {
        const now = Math.floor(Date.now() / 1000);
        const lastAction = Number(trader.last_action || 0);
        const lastTrade = Number(trader.last_trade || 0);
        if (!lastAction && !lastTrade) return true;
        if (lastAction > 0 && (now - lastAction) <= maxAgeSec) return true;
        if (lastTrade > 0 && (now - lastTrade) <= maxAgeSec) return true;
        return false;
    }

    // ==========================================
    // HTTP CLIENT
    // ==========================================
    function httpGet(url) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url: url,
                timeout: 10000,
                onload: (res) => {
                    try {
                        resolve(JSON.parse(res.responseText));
                    } catch {
                        resolve({ rawHtml: res.responseText });
                    }
                },
                onerror: () => reject(new Error(`Network error on ${url}`)),
                ontimeout: () => reject(new Error(`Timeout on ${url}`))
            });
        });
    }

    // ==========================================
    // LIVE TORN VERIFICATION (TRAVEL DETECTION)
    // ==========================================
    async function verifyTraderLiveStatus(playerId, apiKey) {
        if (traderTornStatusCache.has(playerId)) {
            return traderTornStatusCache.get(playerId);
        }

        let isTraveling = false;

        if (apiKey) {
            try {
                const url = `https://api.torn.com/user/${playerId}?selections=profile&key=${apiKey}`;
                const res = await httpGet(url);
                if (res && !res.error) {
                    const state = res.status?.state;
                    if (state === 'Traveling' || state === 'Abroad') {
                        isTraveling = true;
                    }
                }
            } catch (err) {
                console.warn(`[Smart Trader] Failed Torn API travel check for #${playerId}:`, err);
            }
        } else {
            try {
                const profileUrl = `https://www.torn.com/profiles.php?XID=${playerId}`;
                const res = await httpGet(profileUrl);
                const html = res.rawHtml || '';
                if (html) {
                    const lowerHtml = html.toLowerCase();
                    if (lowerHtml.includes('traveling to') || lowerHtml.includes('abroad in') || lowerHtml.includes('in a plane')) {
                        isTraveling = true;
                    }
                }
            } catch (err) {
                console.warn(`[Smart Trader] Failed session travel check for #${playerId}:`, err);
            }
        }

        const result = { isTraveling };
        traderTornStatusCache.set(playerId, result);
        return result;
    }

    // ==========================================
    // WEAV3R API CLIENT
    // ==========================================
    async function fetchWeav3rTraders(itemId) {
        const url = `https://weav3r.dev/api/marketplace/${itemId}/traders`;
        try {
            const res = await httpGet(url);
            console.log(`[Weav3r API Response - Item #${itemId}]:`, JSON.stringify(res));
            const traders = (res && Array.isArray(res.traders)) ? res.traders : [];
            return traders.map(t => ({ ...t, _source: 'weav3r' }));
        } catch (err) {
            console.error(`[Weav3r API Error - Item #${itemId}]:`, err);
            return [];
        }
    }

    // ==========================================
    // TORNEXCHANGE BULK API CLIENT
    // ==========================================
    const TE_BULK_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

    async function fetchAllTornExchangeListings(teApiKey) {
        if (!teApiKey) return null;

        const cached = teBulkCache.get('__bulk__');
        if (cached && (Date.now() - cached.timestamp) < TE_BULK_CACHE_TTL) {
            return cached.data;
        }

        const url = `https://tornexchange.com/api/all_best_listings?key=${encodeURIComponent(teApiKey)}`;
        try {
            const res = await httpGet(url);
            if (!res || res.status !== 'success' || !res.data) {
                console.warn('[Smart Trader] TornExchange bulk endpoint returned unexpected data:', res);
                return null;
            }

            teBulkCache.set('__bulk__', { data: res.data, timestamp: Date.now() });
            console.log('[TornExchange Bulk Response] Loaded', Object.keys(res.data).length, 'items');
            return res.data;
        } catch (err) {
            console.error('[Smart Trader] TornExchange bulk API error:', err);
            return null;
        }
    }

    // ==========================================
    // MERGE TRADER SOURCES (WEAV3R + TORNEXCHANGE)
    // ==========================================
    function mergeTraderSources(weav3rTraders, teTraders) {
        const merged = [];
        const seen = new Set();

        for (const t of weav3rTraders) {
            const name = getTraderName(t).toLowerCase();
            const key = t.player_id ? String(t.player_id) : name;
            if (seen.has(key) || seen.has(name)) continue;
            seen.add(key);
            seen.add(name);
            merged.push(t);
        }

        for (const t of teTraders) {
            const id = getTraderId(t);
            const name = getTraderName(t).toLowerCase();
            if (id && seen.has(String(id))) continue;
            if (seen.has(name)) continue;
            if (id) seen.add(String(id));
            seen.add(name);
            merged.push(t);
        }

        return merged;
    }

    // ==========================================
    // UNIFIED ITEM TRADER FETCH (BULK TE EDITION)
    // ==========================================
    async function fetchItemTraders(itemId, teApiKey, teEnabled) {
        if (traderPriceCache.has(itemId)) return traderPriceCache.get(itemId);

        const weav3rTraders = await fetchWeav3rTraders(itemId);

        let teTraders = [];
        if (teApiKey && teEnabled) {
            const bulkData = await fetchAllTornExchangeListings(teApiKey);
            if (bulkData && bulkData[itemId]) {
                const itemData = bulkData[itemId];
                if (itemData.traders && Array.isArray(itemData.traders)) {
                    teTraders = itemData.traders.map(entry => {
                        const voteScore = Number(entry.vote_score) || 0;
                        // Map TE's net vote_score into the same rating shape Weav3r uses.
                        // vote_score > 0 → treated as N upvotes, 100% positive rating
                        // vote_score = 0 → 0/0 (treated as "no reviews" → fails minUpvotes)
                        // vote_score < 0 → treated as N downvotes, 0% positive rating
                        const upvotes = Math.max(voteScore, 0);
                        const downvotes = Math.max(-voteScore, 0);
                        const total = Math.abs(voteScore);
                        return {
                            player_id: entry.trader_id ? Number(entry.trader_id) : null,
                            player_name: entry.trader || 'Unknown TE trader',
                            price: Number(entry.price) || 0,
                            vote_score: voteScore,
                            rating: { upvotes, downvotes, total },
                            last_action: 0,
                            last_trade: 0,
                            _source: 'tornexchange'
                        };
                    });
                }
            }
        }

        const merged = mergeTraderSources(weav3rTraders, teTraders);
        traderPriceCache.set(itemId, merged);
        return merged;
    }

    // ==========================================
    // PRICE RATING & CLUSTERING ALGORITHM
    // ==========================================
    async function groupTradesAsync(items, traderMap, config, onStatusUpdate) {
        const trades = {};
        const unassigned = [];
        const maxAgeSec = (config.lastActionMinutes || 120) * 60;

        for (const item of items) {
            const available = traderMap[item.id] || [];

            // Benchmark pool: traders with price > 0, minUpvotes, minRatingPct.
            // Applies uniformly to Weav3r AND TornExchange entries.
            const reputableList = available.filter(t => {
                const up = t.rating?.upvotes || 0;
                const total = t.rating?.total || (up + (t.rating?.downvotes || 0));
                const pct = total > 0 ? (up / total) * 100 : 0;
                return t.price > 0 && up >= config.minUpvotes && pct >= config.minRatingPct;
            });
            const benchmarkPool = reputableList.length > 0 ? reputableList : available;
            const maxP = benchmarkPool.reduce((m, t) => Math.max(m, t.price || 0), 0);

            // Preliminary candidate filter — TE traders go through
            // the same upvote + rating % gates as Weav3r traders.
            const preliminaryCandidates = available.filter(t => {
                if (!t.price || t.price <= 0) return false;
                if (config.activeOnly && !isTraderActive(t, maxAgeSec)) return false;

                const priceRatingPct = maxP > 0 ? (t.price / maxP) * 100 : 0;
                if (priceRatingPct < config.minProfitPct) return false;

                // Min Upvote Filter (TE vote_score is mapped into rating.upvotes)
                const up = t.rating?.upvotes || 0;
                if (up < config.minUpvotes) return false;

                // Min Rating % Filter
                const total = t.rating?.total || (up + (t.rating?.downvotes || 0));
                const ratingPct = total > 0 ? (up / total) * 100 : 0;
                if (ratingPct < config.minRatingPct) return false;

                return true;
            });

            if (preliminaryCandidates.length === 0) {
                unassigned.push(item);
                continue;
            }

            preliminaryCandidates.forEach(trader => {
                const key = getTraderKey(trader);
                let eff = trader.price;
                if (trades[key]) {
                    eff *= (1 + (config.consolidationBoost / 100));
                }
                trader._effectivePrice = eff;
            });

            preliminaryCandidates.sort((a, b) => b._effectivePrice - a._effectivePrice);

            let bestTrader = null;

            for (const trader of preliminaryCandidates) {
                const tid = getTraderId(trader);
                if (!tid) {
                    bestTrader = trader;
                    break;
                }

                if (config.activeOnly) {
                    if (onStatusUpdate) onStatusUpdate(`Checking travel status for ${getTraderName(trader)}...`);
                    const liveStatus = await verifyTraderLiveStatus(tid, config.apiKey);
                    if (liveStatus.isTraveling) continue;
                }

                bestTrader = trader;
                break;
            }

            if (bestTrader) {
                const key = getTraderKey(bestTrader);
                if (!trades[key]) {
                    trades[key] = { trader: bestTrader, items: [], total: 0 };
                }
                const subtotal = bestTrader.price * item.sellQty;

                const diffCashUnit = bestTrader.price - maxP;
                const diffCashTotal = diffCashUnit * item.sellQty;
                const diffPct = maxP > 0 ? (diffCashUnit / maxP) * 100 : 0;
                const isBestFit = diffCashUnit >= 0 || Math.abs(diffPct) < 0.05;

                trades[key].items.push({
                    item,
                    unitPrice: bestTrader.price,
                    maxPrice: maxP,
                    diffCashUnit,
                    diffCashTotal,
                    diffPct,
                    isBestFit,
                    totalPrice: subtotal
                });
                trades[key].total += subtotal;
            } else {
                unassigned.push(item);
            }
        }

        return {
            grouped: Object.values(trades).sort((a, b) => b.total - a.total),
            unassigned
        };
    }

    // ==========================================
    // FLAT TORN NATIVE CSS
    // ==========================================
    function injectStyles() {
        GM_addStyle(`
            #tc-native-smart-trader {
                background: #333333 !important;
                border: 1px solid #333333 !important;
                border-radius: 4px !important;
                margin: 8px 0 12px 0 !important;
                padding: 10px 14px !important;
                font-family: Arial, Helvetica, sans-serif !important;
                color: #cccccc !important;
                box-sizing: border-box !important;
                width: 100% !important;
                box-shadow: none !important;
                position: relative !important;
            }
            .tc-st-topbar {
                display: flex !important;
                justify-content: space-between !important;
                align-items: center !important;
                flex-wrap: wrap !important;
                gap: 8px !important;
            }
            .tc-st-heading {
                font-size: 13px !important;
                font-weight: bold !important;
                color: #ffffff !important;
                display: flex !important;
                align-items: center !important;
                gap: 8px !important;
                font-family: Arial, Helvetica, sans-serif !important;
                text-shadow: none !important;
            }
            .tc-st-pill {
                background: #19385c !important;
                border: 1px solid #28547f !important;
                color: #8bbcef !important;
                font-size: 11px !important;
                padding: 1px 8px !important;
                border-radius: 10px !important;
                font-weight: bold !important;
            }
            .tc-st-btn {
                background: #333333 !important;
                border: 1px solid #444444 !important;
                border-radius: 3px !important;
                color: #cccccc !important;
                padding: 4px 10px !important;
                font-size: 11px !important;
                font-weight: bold !important;
                font-family: Arial, Helvetica, sans-serif !important;
                cursor: pointer !important;
                box-shadow: none !important;
                text-shadow: none !important;
                transition: background 0.1s, border-color 0.1s, color 0.1s !important;
            }
            .tc-st-btn:hover {
                background: #404040 !important;
                border-color: #555555 !important;
                color: #ffffff !important;
            }
            .tc-st-btn-action {
                background: #669c04 !important;
                border: 1px solid #58831c !important;
                color: #ffffff !important;
                box-shadow: none !important;
                text-shadow: none !important;
            }
            .tc-st-btn-action:hover {
                background: #7db828 !important;
                border-color: #6fa324 !important;
                color: #ffffff !important;
            }
            .tc-st-settings-panel {
                display: none;
                background: #141414 !important;
                border: 1px solid #2e2e2e !important;
                border-radius: 4px !important;
                padding: 10px 12px !important;
                margin-top: 8px !important;
            }
            .tc-st-settings-panel.open {
                display: block !important;
            }
            .tc-st-filters-bar {
                display: grid !important;
                grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)) !important;
                gap: 12px !important;
                margin-top: 8px !important;
                padding-top: 8px !important;
                border-top: 1px solid #2f2f2f !important;
                font-size: 11px !important;
                color: #aaaaaa !important;
                font-family: Arial, Helvetica, sans-serif !important;
            }
            .tc-st-filter-item label {
                display: flex !important;
                justify-content: space-between !important;
                align-items: center !important;
                margin-bottom: 3px !important;
                color: #bbbbbb !important;
                font-size: 11px !important;
                font-weight: normal !important;
            }
            .tc-st-filter-item b {
                color: #85b922 !important;
                font-weight: bold !important;
            }
            .tc-st-filter-item input[type="range"] {
                width: 100% !important;
                height: 4px !important;
                accent-color: #669c04 !important;
                cursor: pointer !important;
            }
            .tc-tooltip-wrap {
                position: relative !important;
                display: inline-flex !important;
                align-items: center !important;
                cursor: help !important;
                margin-left: 4px !important;
            }
            .tc-tooltip-icon {
                color: #777777 !important;
                font-size: 11px !important;
                font-weight: bold !important;
                display: inline-block !important;
            }
            .tc-tooltip-wrap:hover .tc-tooltip-icon {
                color: #8bbcef !important;
            }
            .tc-tooltip-content {
                visibility: hidden !important;
                opacity: 0 !important;
                position: absolute !important;
                bottom: 22px !important;
                left: 50% !important;
                transform: translateX(-50%) !important;
                width: 230px !important;
                background: #111111 !important;
                color: #cccccc !important;
                border: 1px solid #3a3a3a !important;
                border-radius: 4px !important;
                padding: 8px 10px !important;
                font-size: 11px !important;
                font-family: Arial, Helvetica, sans-serif !important;
                line-height: 1.35 !important;
                white-space: normal !important;
                box-shadow: 0 4px 12px rgba(0,0,0,0.8) !important;
                z-index: 999999 !important;
                pointer-events: none !important;
                transition: opacity 0.15s ease-in-out !important;
            }
            .tc-tooltip-wrap:hover .tc-tooltip-content {
                visibility: visible !important;
                opacity: 1 !important;
            }
            .tc-item-row-ctrl {
                display: inline-flex !important;
                align-items: center !important;
                gap: 3px !important;
                background: #1a1a1a !important;
                padding: 0 4px !important;
                border-radius: 3px !important;
                border: 1px solid #333333 !important;
                margin: 0 0 0 6px !important;
                height: 18px !important;
                max-height: 18px !important;
                line-height: 18px !important;
                vertical-align: middle !important;
                white-space: nowrap !important;
                box-sizing: border-box !important;
                font-family: Arial, Helvetica, sans-serif !important;
            }
            .tc-item-row-ctrl input[type="checkbox"] {
                cursor: pointer !important;
                margin: 0 !important;
                width: 12px !important;
                height: 12px !important;
                accent-color: #669c04 !important;
                vertical-align: middle !important;
            }
            .tc-item-row-ctrl input[type="number"] {
                width: 44px !important;
                height: 14px !important;
                line-height: 14px !important;
                background: #0d0d0d !important;
                border: 1px solid #333333 !important;
                color: #ffffff !important;
                font-size: 10px !important;
                font-family: Arial, Helvetica, sans-serif !important;
                border-radius: 2px !important;
                padding: 0 2px !important;
                text-align: right !important;
                box-sizing: border-box !important;
            }
            .tc-item-row-ctrl button {
                background: #2a2a2a !important;
                border: 1px solid #3a3a3a !important;
                color: #cccccc !important;
                padding: 0 4px !important;
                height: 14px !important;
                line-height: 12px !important;
                font-size: 9px !important;
                font-family: Arial, Helvetica, sans-serif !important;
                border-radius: 2px !important;
                cursor: pointer !important;
                font-weight: bold !important;
                box-sizing: border-box !important;
                box-shadow: none !important;
                text-shadow: none !important;
            }
            .tc-item-row-ctrl button:hover {
                background: #383838 !important;
                border-color: #4a4a4a !important;
                color: #ffffff !important;
            }
            #tc-st-results-container {
                display: none;
                margin-top: 10px !important;
                padding-top: 10px !important;
                border-top: 1px solid #2f2f2f !important;
            }
            .tc-st-trade-card {
                background: #333333 !important;
                border: 1px solid #252525 !important;
                border-radius: 4px !important;
                padding: 10px 12px !important;
                margin-bottom: 8px !important;
                font-family: Arial, Helvetica, sans-serif !important;
                box-shadow: none !important;
            }
            .tc-st-badge-up {
                background: #1c3611 !important;
                border: 1px solid #32581c !important;
                color: #85b922 !important;
                font-size: 10px !important;
                padding: 1px 5px !important;
                border-radius: 3px !important;
                font-weight: bold !important;
            }
            .tc-st-badge-items {
                background: #18314a !important;
                border: 1px solid #28547f !important;
                color: #79abdd !important;
                font-size: 10px !important;
                padding: 1px 5px !important;
                border-radius: 3px !important;
                font-weight: bold !important;
            }
            .tc-st-badge-te {
                background: #3a2a12 !important;
                border: 1px solid #6b4d1e !important;
                color: #e0a94a !important;
                font-size: 10px !important;
                padding: 1px 5px !important;
                border-radius: 3px !important;
                font-weight: bold !important;
                margin-left: 4px !important;
            }
            .tc-st-badge-w3 {
                background: #1e2a4a !important;
                border: 1px solid #3a5490 !important;
                color: #7fa8e8 !important;
                font-size: 10px !important;
                padding: 1px 5px !important;
                border-radius: 3px !important;
                font-weight: bold !important;
                margin-left: 4px !important;
            }
            .tc-st-trader-link {
                color: #ffffff !important;
                text-decoration: none !important;
                border-bottom: 1px dotted #666666 !important;
                transition: color 0.1s, border-color 0.1s !important;
            }
            .tc-st-trader-link:hover {
                color: #79abdd !important;
                border-bottom-color: #79abdd !important;
            }
        `);
    }

    // ==========================================
    // TOP PANEL COMPONENT
    // ==========================================
    function injectTopPanel() {
        if (document.getElementById('tc-native-smart-trader')) return;

        const contentTitle = document.querySelector('.content-title');
        const contentWrapper = document.querySelector('.content-wrapper');
        if (!contentWrapper) return;

        const cfg = getConfig();
        const panel = document.createElement('div');
        panel.id = 'tc-native-smart-trader';
        panel.innerHTML = `
            <div class="tc-st-topbar">
                <div class="tc-st-heading">
                    <span>⚖️ Smart Trader</span>
                    <span class="tc-st-pill" id="tc-st-selected-counter">0 items selected</span>
                </div>
                <div style="display:flex; gap:6px; align-items:center;">
                    <button type="button" class="tc-st-btn" id="tc-st-btn-settings" title="Open Settings (API Keys & Inactivity Window)">⚙️</button>
                    <button type="button" class="tc-st-btn" id="tc-st-btn-sel-all">Select All Visible</button>
                    <button type="button" class="tc-st-btn" id="tc-st-btn-clear">Clear All</button>
                    <button type="button" class="tc-st-btn tc-st-btn-action" id="tc-st-btn-run">🚀 Find Best Buyers</button>
                </div>
            </div>

            <div id="tc-st-settings-box" class="tc-st-settings-panel">
                <div style="font-weight:bold; color:#fff; font-size:12px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center;">
                    <span>⚙️ Settings</span>
                    <span id="tc-st-settings-close" style="cursor:pointer; color:#888; font-size:16px; line-height:1;" title="Close Settings">&times;</span>
                </div>
                <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap:12px;">
                    <div>
                        <label style="font-size:11px; color:#aaa; display:block; margin-bottom:3px;">Torn Public API Key</label>
                        <input type="password" id="tc-st-cfg-api-key" value="${cfg.apiKey}" placeholder="Paste API Key here..." style="width:100%; box-sizing:border-box; height:22px; background:#0d0d0d; border:1px solid #333; color:#fff; font-size:11px; padding:0 6px; border-radius:3px;" />
                        <span style="font-size:10px; color:#777; display:block; margin-top:2px;">Used to verify live travel status on Torn.</span>
                    </div>
                    <div>
                        <label style="font-size:11px; color:#aaa; display:block; margin-bottom:3px;">TornExchange API Key (optional)</label>
                        <input type="password" id="tc-st-cfg-te-key" value="${cfg.teApiKey}" placeholder="TE API key..." style="width:100%; box-sizing:border-box; height:22px; background:#0d0d0d; border:1px solid #333; color:#fff; font-size:11px; padding:0 6px; border-radius:3px;" />
                        <span style="font-size:10px; color:#777; display:block; margin-top:2px;">Enables TornExchange as an additional price source (one bulk request per run).</span>
                    </div>
                    <div>
                        <label style="font-size:11px; color:#aaa; display:block; margin-bottom:3px;">Max Inactivity Window (Minutes)</label>
                        <input type="number" id="tc-st-cfg-action-min" min="5" max="1440" value="${cfg.lastActionMinutes}" style="width:100%; box-sizing:border-box; height:22px; background:#0d0d0d; border:1px solid #333; color:#fff; font-size:11px; padding:0 6px; border-radius:3px;" />
                        <span style="font-size:10px; color:#777; display:block; margin-top:2px;">Default: 120 mins (2h). Filters out idle buyers.</span>
                    </div>
                    <div style="display:flex; flex-direction:column; justify-content:flex-end;">
                        <label style="cursor:pointer; display:flex; align-items:center; justify-content:space-between; font-size:11px; color:#bbbbbb;">
                            <span>Query TornExchange</span>
                            <input type="checkbox" id="tc-st-chk-te-enabled" ${cfg.teEnabled ? 'checked' : ''} style="cursor:pointer; width:13px; height:13px; accent-color:#669c04; margin:0;" />
                        </label>
                        <span style="font-size:10px; color:#777; display:block; margin-top:2px;">TE vote_score is mapped into the rating pipeline so Min Rating &amp; Min Upvotes apply uniformly.</span>
                    </div>
                </div>
            </div>

            <div class="tc-st-filters-bar">
                <!-- Price Rating -->
                <div class="tc-st-filter-item">
                    <label>
                        <span style="display:flex; align-items:center;">
                            Price Rating
                            <span class="tc-tooltip-wrap">
                                <span class="tc-tooltip-icon">ⓘ</span>
                                <span class="tc-tooltip-content">
                                    <b style="color:#85b922;">Price Rating % Calculation:</b><br>
                                    <span style="color:#999999;">(Buyer Offer ÷ Top Market Offer) × 100</span><br><br>
                                    Requires the buyer to offer at least this % of the best offer across all sources (Weav3r + TornExchange).
                                </span>
                            </span>
                        </span>
                        <b id="lbl-min-profit">${cfg.minProfitPct}%</b>
                    </label>
                    <input type="range" id="rng-min-profit" min="50" max="100" value="${cfg.minProfitPct}" />
                </div>

                <!-- Min Rating -->
                <div class="tc-st-filter-item">
                    <label>
                        <span style="display:flex; align-items:center;">
                            Min Rating
                            <span class="tc-tooltip-wrap">
                                <span class="tc-tooltip-icon">ⓘ</span>
                                <span class="tc-tooltip-content">
                                    <b style="color:#79abdd;">Min Rating % Calculation:</b><br>
                                    <span style="color:#999999;">Weav3r: (Upvotes ÷ Total Reviews) × 100</span><br>
                                    <span style="color:#999999;">TornExchange: vote_score &gt; 0 = 100%</span><br><br>
                                    Both sources are filtered by the same threshold. TE entries with vote_score ≤ 0 fail.
                                </span>
                            </span>
                        </span>
                        <b id="lbl-min-rating">${cfg.minRatingPct}%</b>
                    </label>
                    <input type="range" id="rng-min-rating" min="50" max="100" value="${cfg.minRatingPct}" />
                </div>

                <!-- Min Upvotes -->
                <div class="tc-st-filter-item">
                    <label>
                        <span style="display:flex; align-items:center;">
                            Min Upvotes
                            <span class="tc-tooltip-wrap">
                                <span class="tc-tooltip-icon">ⓘ</span>
                                <span class="tc-tooltip-content">
                                    <b style="color:#d4b106;">Min Upvotes Floor:</b><br>
                                    <span style="color:#999999;">Weav3r: upvote count</span><br>
                                    <span style="color:#999999;">TornExchange: vote_score</span><br><br>
                                    Both sources must meet this threshold. TE traders with 0 votes are filtered out.
                                </span>
                            </span>
                        </span>
                        <b id="lbl-min-up">${cfg.minUpvotes}</b>
                    </label>
                    <input type="range" id="rng-min-up" min="0" max="100" value="${cfg.minUpvotes}" />
                </div>

                <!-- Cluster Bonus -->
                <div class="tc-st-filter-item">
                    <label>
                        <span style="display:flex; align-items:center;">
                            Cluster Bonus
                            <span class="tc-tooltip-wrap">
                                <span class="tc-tooltip-icon">ⓘ</span>
                                <span class="tc-tooltip-content">
                                    <b style="color:#b292e0;">Cluster Bonus Calculation:</b><br>
                                    <span style="color:#999999;">Effective Price = Offer × (1 + Cluster%)</span><br><br>
                                    If a buyer is already selected for one of your items, their offer for other items gets this % boost to bundle multiple items into fewer trades.
                                </span>
                            </span>
                        </span>
                        <b id="lbl-cl-b">${cfg.consolidationBoost}%</b>
                    </label>
                    <input type="range" id="rng-cl-b" min="0" max="25" value="${cfg.consolidationBoost}" />
                </div>

                <!-- Active in Torn -->
                <div class="tc-st-filter-item" style="display:flex; flex-direction:column; justify-content:flex-end;">
                    <label style="cursor:pointer; display:flex; align-items:center; justify-content:space-between; margin-bottom:2px;">
                        <span style="display:flex; align-items:center; color:#bbbbbb;">
                            Active in Torn
                            <span class="tc-tooltip-wrap">
                                <span class="tc-tooltip-icon">ⓘ</span>
                                <span class="tc-tooltip-content">
                                    <b style="color:#669c04;">Active &amp; In Torn Filter:</b><br>
                                    Requires trader to have been active within your configured inactivity window and verifies live on Torn that they are not traveling or abroad. TornExchange traders have numeric IDs and are checked too.
                                </span>
                            </span>
                        </span>
                        <input type="checkbox" id="tc-st-chk-active" ${cfg.activeOnly ? 'checked' : ''} style="cursor:pointer; width:13px; height:13px; accent-color:#669c04; margin:0;" />
                    </label>
                    <div style="font-size:10px; color:#777777; margin-top:2px;">Active &lt; <span id="lbl-active-mins">${cfg.lastActionMinutes}</span>m (In Torn)</div>
                </div>
            </div>

            <div id="tc-st-results-container">
                <div id="tc-st-results-status" style="font-size:12px; margin-bottom:8px; color:#79abdd; font-weight:bold;"></div>
                <div id="tc-st-cards-deck"></div>
            </div>
        `;

        if (contentTitle) {
            contentTitle.insertAdjacentElement('afterend', panel);
        } else {
            contentWrapper.prepend(panel);
        }

        bindPanelEvents();
    }

    function bindPanelEvents() {
        const setupSlider = (id, lblId, suffix = '') => {
            const el = document.getElementById(id);
            const lbl = document.getElementById(lblId);
            el.addEventListener('input', () => {
                lbl.innerText = `${el.value}${suffix}`;
                saveCurrentConfig();
            });
        };

        setupSlider('rng-min-profit', 'lbl-min-profit', '%');
        setupSlider('rng-min-rating', 'lbl-min-rating', '%');
        setupSlider('rng-min-up', 'lbl-min-up');
        setupSlider('rng-cl-b', 'lbl-cl-b', '%');

        const btnSettings = document.getElementById('tc-st-btn-settings');
        const settingsBox = document.getElementById('tc-st-settings-box');
        const btnCloseSettings = document.getElementById('tc-st-settings-close');

        btnSettings.onclick = () => {
            settingsBox.classList.toggle('open');
        };
        btnCloseSettings.onclick = () => {
            settingsBox.classList.remove('open');
        };

        const chkActive = document.getElementById('tc-st-chk-active');
        chkActive.addEventListener('change', saveCurrentConfig);

        const chkTeEnabled = document.getElementById('tc-st-chk-te-enabled');
        if (chkTeEnabled) chkTeEnabled.addEventListener('change', saveCurrentConfig);

        const apiKeyInput = document.getElementById('tc-st-cfg-api-key');
        apiKeyInput.addEventListener('input', saveCurrentConfig);

        const teKeyInput = document.getElementById('tc-st-cfg-te-key');
        if (teKeyInput) teKeyInput.addEventListener('input', saveCurrentConfig);

        const actionMinInput = document.getElementById('tc-st-cfg-action-min');
        actionMinInput.addEventListener('input', () => {
            const val = Math.max(5, parseInt(actionMinInput.value) || 120);
            document.getElementById('lbl-active-mins').innerText = val;
            saveCurrentConfig();
        });

        function saveCurrentConfig() {
            saveConfig({
                apiKey: document.getElementById('tc-st-cfg-api-key').value.trim(),
                teApiKey: document.getElementById('tc-st-cfg-te-key').value.trim(),
                teEnabled: document.getElementById('tc-st-chk-te-enabled').checked,
                minProfitPct: document.getElementById('rng-min-profit').value,
                minRatingPct: document.getElementById('rng-min-rating').value,
                minUpvotes: document.getElementById('rng-min-up').value,
                consolidationBoost: document.getElementById('rng-cl-b').value,
                activeOnly: document.getElementById('tc-st-chk-active').checked,
                lastActionMinutes: Number(document.getElementById('tc-st-cfg-action-min').value) || 120
            });
        }

        document.getElementById('tc-st-btn-sel-all').onclick = () => {
            document.querySelectorAll('.tc-item-row-ctrl input[type="checkbox"]').forEach(cb => {
                const row = cb.closest('li');
                if (!row) return;
                const isVisible = row.offsetParent !== null &&
                                  row.getBoundingClientRect().height > 0 &&
                                  window.getComputedStyle(row).visibility !== 'hidden';
                if (isVisible && !cb.checked) {
                    cb.checked = true;
                    cb.dispatchEvent(new Event('change'));
                }
            });
        };

        document.getElementById('tc-st-btn-clear').onclick = () => {
            selectedItems.clear();
            document.querySelectorAll('.tc-item-row-ctrl input[type="checkbox"]').forEach(cb => {
                cb.checked = false;
            });
            updateCounter();
            document.getElementById('tc-st-results-container').style.display = 'none';
        };

        document.getElementById('tc-st-btn-run').onclick = runBuyerAnalysis;
    }

    function updateCounter() {
        const count = selectedItems.size;
        const pill = document.getElementById('tc-st-selected-counter');
        if (pill) {
            pill.innerText = `${count} item${count === 1 ? '' : 's'} selected`;
        }
    }

    // ==========================================
    // SEAMLESS IN-ROW INJECTION
    // ==========================================
    function injectRowControls() {
        const itemRows = document.querySelectorAll('ul.items-cont > li[data-item], .items-list li[data-item]');

        itemRows.forEach(row => {
            if (row.closest('#loadout-wrap, .loadout-wrap, .loadout-wrapper, .loadout, .equipped')) return;
            if (row.querySelector('.tc-item-row-ctrl')) return;

            const rawId = row.getAttribute('data-item');
            if (!rawId) return;

            const id = parseInt(rawId, 10);
            if (isNaN(id) || id <= 0) return;

            const nameEl = row.querySelector('.title, .item-name, .name, .name-wrap, .desc');
            const name = nameEl ? nameEl.innerText.trim() : `Item #${id}`;

            let qty = 1;
            const qtyEl = row.querySelector('.qty, .quantity, .amount, .count');
            if (qtyEl) {
                const m = qtyEl.innerText.replace(/,/g, '').match(/\d+/);
                if (m) qty = parseInt(m[0], 10);
            } else {
                const m = row.innerText.replace(/,/g, '').match(/x\s*(\d+)/i);
                if (m) qty = parseInt(m[1], 10);
            }

            const isChecked = selectedItems.has(id);
            const currentQty = isChecked ? selectedItems.get(id).sellQty : qty;

            const ctrl = document.createElement('span');
            ctrl.className = 'tc-item-row-ctrl';
            ctrl.innerHTML = `
                <input type="checkbox" data-st-id="${id}" ${isChecked ? 'checked' : ''} title="Select item to sell" />
                <span style="font-size:9px; color:#999999; line-height:14px;">Sell:</span>
                <input type="number" min="1" max="${qty}" value="${currentQty}" data-st-qty="${id}" />
                <button type="button" data-st-max="${id}">MAX</button>
            `;

            ctrl.addEventListener('click', (e) => e.stopPropagation());
            ctrl.addEventListener('mousedown', (e) => e.stopPropagation());

            const titleTarget = row.querySelector('.name, .title, .item-name');
            if (titleTarget) {
                titleTarget.insertAdjacentElement('afterend', ctrl);
            } else {
                const fallbackTarget = row.querySelector('.name-wrap, .cont-wrap, .details') || row;
                fallbackTarget.appendChild(ctrl);
            }

            const cb = ctrl.querySelector(`[data-st-id="${id}"]`);
            const num = ctrl.querySelector(`[data-st-qty="${id}"]`);
            const maxBtn = ctrl.querySelector(`[data-st-max="${id}"]`);

            cb.onchange = () => {
                if (cb.checked) {
                    selectedItems.set(id, { id, name, maxQty: qty, sellQty: parseInt(num.value, 10) || 1 });
                } else {
                    selectedItems.delete(id);
                }
                updateCounter();
            };

            num.oninput = () => {
                const val = Math.max(1, Math.min(qty, parseInt(num.value, 10) || 1));
                num.value = val;
                if (selectedItems.has(id)) {
                    selectedItems.get(id).sellQty = val;
                }
            };

            maxBtn.onclick = (e) => {
                e.stopPropagation();
                num.value = qty;
                cb.checked = true;
                selectedItems.set(id, { id, name, maxQty: qty, sellQty: qty });
                updateCounter();
            };
        });
    }

    // ==========================================
    // OPTIMIZATION EXECUTION & RENDER
    // ==========================================
    async function runBuyerAnalysis() {
        const items = Array.from(selectedItems.values());
        const resultsBox = document.getElementById('tc-st-results-container');
        const statusEl = document.getElementById('tc-st-results-status');
        const cardsDeck = document.getElementById('tc-st-cards-deck');

        if (items.length === 0) {
            alert('Please select at least one item using the checkboxes on your item rows.');
            return;
        }

        resultsBox.style.display = 'block';
        cardsDeck.innerHTML = '';

        const config = getConfig();
        const teActive = config.teEnabled && !!config.teApiKey;

        traderPriceCache.clear();

        statusEl.innerText = teActive
            ? `Fetching trader pricelists from Weav3r + TornExchange (bulk) for ${items.length} items...`
            : `Fetching Weav3r trader pricelists for ${items.length} items...`;

        const traderMap = {};
        let count = 0;

        for (const item of items) {
            count++;
            statusEl.innerText = `Querying APIs (${count}/${items.length}): ${item.name}...`;
            traderMap[item.id] = await fetchItemTraders(item.id, config.teApiKey, config.teEnabled);
            await sleep(120);
        }

        statusEl.innerText = 'Verifying live travel status...';

        const result = await groupTradesAsync(items, traderMap, config, (msg) => {
            statusEl.innerText = msg;
        });

        const totalYield = result.grouped.reduce((sum, g) => sum + g.total, 0);
        statusEl.innerHTML = `✅ Optimization Complete: <b>${result.grouped.length} Trade(s)</b> Recommended | Expected Revenue: <b style="color:#85b922;">${formatMoney(totalYield)}</b>`;

        if (result.grouped.length === 0) {
            const sources = teActive
                ? 'Weav3r + TornExchange'
                : 'Weav3r';
            cardsDeck.innerHTML = `<div style="color:#999999; padding:10px;">No buyers found matching your criteria across <b>${sources}</b>. Try unchecking "Active in Torn" or lowering Price Rating % / Min Rating % / Min Upvotes.</div>`;
            return;
        }

        result.grouped.forEach((trade, idx) => {
            const t = trade.trader;
            const tid = getTraderId(t);
            const tname = getTraderName(t);
            const isTe = t._source === 'tornexchange';

            const up = t.rating?.upvotes ?? 0;
            const down = t.rating?.downvotes ?? 0;
            const voteScore = t.vote_score ?? 0;

            const profileLink = tid
                ? `<a href="https://www.torn.com/profiles.php?XID=${tid}" target="_blank" class="tc-st-trader-link" title="View ${tname}'s Torn Profile">${tname} [${tid}]</a>`
                : `<span class="tc-st-trader-link" style="border-bottom-color:#555;">${tname}</span>`;

            // Source badge: TE traders get an orange TE tag (with raw vote score
            // tooltip); Weav3r traders get a blue W3 tag. The 👍/👎 rating badge
            // is shown for both, since TE vote_score is mapped into that shape.
            const ratingBadge = isTe
                ? `<span class="tc-st-badge-up" style="margin-left:6px;" title="Rating mapped from TornExchange vote_score">👍 ${formatNum(up)} / 👎 ${formatNum(down)}</span>
                   <span class="tc-st-badge-te" title="Price &amp; trader info fetched from TornExchange (raw vote_score: ${voteScore})">TE</span>`
                : `<span class="tc-st-badge-up" style="margin-left:6px;" title="Rating from Weav3r marketplace">👍 ${formatNum(up)} / 👎 ${formatNum(down)}</span>
                   <span class="tc-st-badge-w3" title="Price &amp; trader info fetched from Weav3r marketplace">W3</span>`;

            const actionButtons = tid
                ? `<button class="tc-st-btn" data-st-copy="${idx}">📋 Copy Items</button>
                   <a href="https://www.torn.com/trade.php#step=start&userID=${tid}" target="_blank" class="tc-st-btn tc-st-btn-action" style="text-decoration:none;">🤝 Start Trade</a>`
                : `<button class="tc-st-btn" data-st-copy="${idx}">📋 Copy Items</button>
                   <span class="tc-st-btn" style="opacity:0.45; cursor:not-allowed;">🤝 Start Trade</span>`;

            const card = document.createElement('div');
            card.className = 'tc-st-trade-card';
            card.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
                    <div>
                        <span style="font-size:13px; font-weight:bold; color:#ffffff;">
                            Trade ${idx + 1}: ${profileLink}
                        </span>
                        ${ratingBadge}
                        <span class="tc-st-badge-items" style="margin-left:4px;">${trade.items.length} Item(s)</span>
                        ${t.last_action ? `<span style="color:#888888; font-size:10px; margin-left:6px;">Active: ${formatTimeAgo(t.last_action)}</span>` : ''}
                    </div>
                    <div style="display:flex; gap:6px;">
                        ${actionButtons}
                    </div>
                </div>

                <div style="margin-top:8px; font-size:12px;">
                    ${trade.items.map(entry => {
                        let badgeHtml = '';
                        if (entry.isBestFit) {
                            badgeHtml = `<span style="color:#85b922; font-size:10px; font-weight:bold; margin-left:4px;" title="Top offer across all sources">(Best)</span>`;
                        } else {
                            const unitLoss = formatMoney(Math.abs(entry.diffCashUnit));
                            const totalLoss = formatMoney(Math.abs(entry.diffCashTotal));
                            const topOffer = formatMoney(entry.maxPrice);
                            badgeHtml = `<span style="color:#e05252; font-size:10px; font-weight:bold; margin-left:4px;" title="Cluster adjusted: -${unitLoss} each (-${totalLoss} total) vs top offer of ${topOffer}">(${entry.diffPct.toFixed(1)}%)</span>`;
                        }

                        return `
                            <div style="display:flex; justify-content:space-between; padding:3px 0; border-bottom:1px dotted #333333;">
                                <span>
                                    ${formatNum(entry.item.sellQty)}x <b>${entry.item.name}</b> @ ${formatMoney(entry.unitPrice)}
                                    ${badgeHtml}
                                </span>
                                <span style="color:#85b922; font-weight:bold;">${formatMoney(entry.totalPrice)}</span>
                            </div>
                        `;
                    }).join('')}
                </div>

                <div style="text-align:right; margin-top:6px; font-size:13px; font-weight:bold;">
                    Trade Subtotal: <span style="color:#85b922;">${formatMoney(trade.total)}</span>
                </div>
            `;

            const copyBtn = card.querySelector(`[data-st-copy="${idx}"]`);
            copyBtn.onclick = () => {
                const text = trade.items.map(e => `${formatNum(e.item.sellQty)}x ${e.item.name}`).join(', ');
                navigator.clipboard.writeText(text).then(() => {
                    copyBtn.innerText = '✓ Copied!';
                    setTimeout(() => {
                        copyBtn.innerText = '📋 Copy Items';
                    }, 1500);
                });
            };

            cardsDeck.appendChild(card);
        });

        if (result.unassigned.length > 0) {
            const unassignedBox = document.createElement('div');
            unassignedBox.style.marginTop = '10px';
            unassignedBox.innerHTML = `
                <span style="color:#e05252; font-size:11px; font-weight:bold;">⚠️ No buyers met filters for:</span>
                <span style="color:#999999; font-size:11px;">${result.unassigned.map(i => `${formatNum(i.sellQty)}x ${i.name}`).join(', ')}</span>
            `;
            cardsDeck.appendChild(unassignedBox);
        }
    }

    // ==========================================
    // INITIALIZATION & OBSERVER
    // ==========================================
    function init() {
        injectStyles();
        injectTopPanel();
        injectRowControls();

        let debounceTimer = null;
        const observer = new MutationObserver(() => {
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
                injectTopPanel();
                injectRowControls();
            }, 200);
        });

        const target = document.querySelector('.content-wrapper') || document.body;
        observer.observe(target, { childList: true, subtree: true });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();