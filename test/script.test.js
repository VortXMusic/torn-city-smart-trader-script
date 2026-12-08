'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.join(__dirname, '..', 'src', 'torn-city-smart-trader.user.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const hookMarker = "  if (document.readyState === 'loading') {";
const testHook = `    globalThis.__smartTraderTestApi = {
        getActivityStatus,
        httpGet,
        verifyTraderLiveStatus,
        cancelActiveTornStatusRequests,
        fetchWeav3rTraders,
        cancelWeav3rQueue,
        loadWeav3rForSelectedItem,
        loadWeav3rForItem,
        loadTornExchangeListingsFromButton,
        groupTradesAsync,
        getConfig,
        saveConfig,
        getItemTraders,
        mergeTraderSources,
        getTornExchangeTraders,
        normalizeTrader,
        isFreshMarketplaceResult,
        getRowItemName,
        injectTopPanel,
        injectRowControls,
        runBuyerAnalysis,
        buildTradeNote,
        takePendingTradeNote,
        getTradeStartTarget,
        findTradeDescriptionInput,
        fillTradeDescription,
        createCopyNoteButton,
        selectedItems,
        weav3rResults,
    };
`;

assert.ok(source.includes(hookMarker), 'userscript initialization marker should exist');

class FakeEvent {
    constructor(type, init = {}) {
        this.type = type;
        this.bubbles = Boolean(init.bubbles);
    }
}

class FakeTextControl {
    constructor(tagName = 'TEXTAREA', maxLength = -1) {
        this.tagName = tagName;
        this.maxLength = maxLength;
        this.value = '';
        this.events = [];
    }

    dispatchEvent(event) {
        this.events.push(event);
        return true;
    }
}

function createHarness(storageEntries = {}, elements = {}, reviewApproved = false) {
    const storage = new Map(Object.entries(storageEntries));
    const clipboardWrites = [];
    const document = {
        readyState: 'loading',
        addEventListener() {},
        createElement(tagName) {
            return {
                tagName: tagName.toUpperCase(),
                textContent: '',
                style: {},
                children: [],
                listeners: {},
                addEventListener(type, listener) {
                    this.listeners[type] = listener;
                },
                setAttribute(name, value) {
                    this[name] = String(value);
                },
                append(...children) {
                    this.children.push(...children);
                },
                appendChild(child) {
                    this.children.push(child);
                },
                replaceChildren() {
                    this.children = [];
                },
                prepend(child) {
                    this.children.unshift(child);
                }
            };
        },
        createTextNode(text) {
            return { textContent: text };
        },
        getElementById(id) {
            return elements[id] ?? null;
        }
    };
    const window = {};
    window.top = window;
    window.self = window;
    const timers = new Map();
    let nextTimerId = 0;

    const context = {
        console: {
            error() {},
            warn() {},
            log() {}
        },
        document,
        localStorage: {
            getItem(key) {
                return storage.get(key) ?? null;
            },
            setItem(key, value) {
                storage.set(key, value);
            },
            removeItem(key) {
                storage.delete(key);
            }
        },
        URL,
        URLSearchParams,
        Event: FakeEvent,
        KeyboardEvent: FakeEvent,
        HTMLInputElement: FakeTextControl,
        HTMLTextAreaElement: FakeTextControl,
        navigator: { clipboard: { writeText: async (text) => clipboardWrites.push(text) } },
        clipboardWrites,
        timers,
        setTimeout(callback, delay) {
            const id = (nextTimerId += 1);
            timers.set(id, { callback, delay });
            return id;
        },
        clearTimeout(id) {
            timers.delete(id);
        },
        window
    };
    const reviewedSource = reviewApproved
        ? source.replace('const WEAV3R_MULTI_ITEM_REVIEWED = false;', 'const WEAV3R_MULTI_ITEM_REVIEWED = true;')
        : source;
    const instrumentedSource = reviewedSource.replace(hookMarker, `${testHook}${hookMarker}`);
    vm.runInNewContext(instrumentedSource, context, { filename: sourcePath });

    return { api: context.__smartTraderTestApi, context };
}

function configureUserscriptStorage(context, entries = {}) {
    const storage = new Map(Object.entries(entries));
    context.GM_getValue = (key, fallbackValue) => (storage.has(key) ? storage.get(key) : fallbackValue);
    context.GM_setValue = (key, value) => storage.set(key, value);
    return storage;
}

function makeElement() {
    return {
        disabled: false,
        textContent: '',
        style: {},
        children: [],
        appendChild(child) {
            this.children.push(child);
        },
        replaceChildren() {
            this.children = [];
        },
        prepend(child) {
            this.children.unshift(child);
        }
    };
}

function makeAnalysisElements() {
    return {
        'tc-st-btn-run': makeElement(),
        'tc-st-results-container': makeElement(),
        'tc-st-results-status': makeElement(),
        'tc-st-cards-deck': makeElement(),
        'tc-st-weav3r-status': makeElement(),
        'tc-st-btn-cancel-weav3r': makeElement()
    };
}

test('buyer search fetches a missing item and reuses a fresh empty response', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements);
    api.selectedItems.set(42, { id: 42, name: 'Test item', sellQty: 1 });
    const urls = [];
    context.GM_xmlhttpRequest = (options) => {
        urls.push(options.url);
        options.onload({ status: 200, responseText: JSON.stringify({ item_id: 42, total_count: 0, traders: [] }) });
    };

    await api.runBuyerAnalysis();
    await api.runBuyerAnalysis();

    assert.deepEqual(urls, ['https://weav3r.dev/api/marketplace/42/traders']);
    assert.match(elements['tc-st-results-status'].textContent, /cached.*no offers/i);
});

test('buyer search loads and caches enabled TornExchange listings', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false', tc_smart_trader_tc_te_enabled: 'true' }, elements);
    configureUserscriptStorage(context, { tc_te_api_key: 'te-key' });
    api.selectedItems.set(42, { id: 42, name: 'Test item', sellQty: 1 });
    const urls = [];
    context.GM_xmlhttpRequest = (options) => {
        urls.push(options.url);
        const response = options.url.includes('weav3r') ? { item_id: 42, traders: [] } : { status: 'success', data: {} };
        options.onload({ status: 200, responseText: JSON.stringify(response) });
    };
    await api.runBuyerAnalysis();
    await api.runBuyerAnalysis();
    assert.equal(urls.length, 2);
    assert.match(urls[0], /weav3r/);
    assert.match(urls[1], /tornexchange/);
});

test('buyer search analyzes multiple loaded items without marketplace requests', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements);
    api.selectedItems.set(42, { id: 42, name: 'First', sellQty: 1 });
    api.selectedItems.set(43, { id: 43, name: 'Second', sellQty: 1 });
    const trader = api.normalizeTrader({ player_id: 1, player_name: 'Buyer', price: 100, rating: { upvotes: 20, total: 20 } }, 'weav3r');
    [42, 43].forEach((id) => api.weav3rResults.set(id, { status: 'success', timestamp: Date.now(), traders: [trader], totalCount: 1 }));
    let requests = 0;
    context.GM_xmlhttpRequest = () => {
        requests += 1;
    };

    await api.runBuyerAnalysis();

    assert.equal(requests, 0);
    assert.match(elements['tc-st-results-status'].textContent, /1 full-basket buyer found/i);
});

test('one search loads missing items sequentially and retains partial recommendations on throttling', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements);
    [42, 43, 44].forEach((id) => api.selectedItems.set(id, { id, name: `Item ${id}`, sellQty: 1 }));
    const requests = [];
    context.GM_xmlhttpRequest = (options) => requests.push(options);

    const pending = api.runBuyerAnalysis();
    assert.equal(requests.length, 1);
    assert.match(elements['tc-st-results-status'].textContent, /42, 43, 44/);
    requests[0].onload({
        status: 200,
        responseText: JSON.stringify({ traders: [{ player_id: 1, price: 100, rating: { upvotes: 20, total: 20 } }] })
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 2);
    requests[1].onload({ status: 429, responseText: '{}' });
    await pending;

    assert.equal(requests.length, 2);
    assert.equal(api.weav3rResults.get(42).status, 'success');
    assert.equal(api.weav3rResults.get(43).status, 'error');
    assert.match(elements['tc-st-results-status'].textContent, /429.*remaining items were not requested/i);
    assert.ok(elements['tc-st-cards-deck'].children.some((child) => child.className === 'tc-st-trade-card'));
});

test('search respects its rolling request budget and cancellation stops queued requests', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements);
    for (let id = 1; id <= 11; id += 1) api.selectedItems.set(id, { id, name: `Item ${id}`, sellQty: 1 });
    let requests = 0;
    context.GM_xmlhttpRequest = (options) => {
        requests += 1;
        options.onload({ status: 200, responseText: JSON.stringify({ traders: [] }) });
    };

    const pending = api.runBuyerAnalysis();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests, 10);
    assert.match(elements['tc-st-results-status'].textContent, /waiting/i);
    api.cancelWeav3rQueue();
    await pending;
    assert.equal(requests, 10);
    assert.match(elements['tc-st-results-status'].textContent, /cancelled/i);
});

test('a queued search resumes when its rolling request window expires', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements);
    let now = 1700000000000;
    context.Date = { now: () => now };
    for (let id = 1; id <= 11; id += 1) api.selectedItems.set(id, { id, name: `Item ${id}`, sellQty: 1 });
    let requests = 0;
    context.GM_xmlhttpRequest = (options) => {
        requests += 1;
        options.onload({ status: 200, responseText: JSON.stringify({ traders: [] }) });
    };
    const pending = api.runBuyerAnalysis();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests, 10);
    const timer = [...context.timers.values()].find((entry) => entry.delay === 60000);
    assert.ok(timer);
    now += 60000;
    timer.callback();
    await pending;
    assert.equal(requests, 11);
});

test('cancelling an in-flight lookup does not start Torn status checks', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({}, elements);
    configureUserscriptStorage(context, { tc_torn_api_key: '1234567890abcdef' });
    api.selectedItems.set(42, { id: 42, name: 'Item', sellQty: 1 });
    const requests = [];
    context.GM_xmlhttpRequest = (options) => requests.push(options);
    const pending = api.runBuyerAnalysis();
    api.cancelWeav3rQueue();
    requests[0].onload({
        status: 200,
        responseText: JSON.stringify({
            traders: [{ player_id: 1, price: 100, last_action: Math.floor(Date.now() / 1000), rating: { upvotes: 20, total: 20 } }]
        })
    });
    await pending;
    assert.equal(requests.length, 1);
    assert.match(elements['tc-st-results-status'].textContent, /cancelled/i);
    assert.equal(
        elements['tc-st-cards-deck'].children.some((child) => child.className === 'tc-st-trade-card'),
        false
    );
});

test('failed and empty item results stay distinct while successful items are recommended', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements);
    [42, 43, 44].forEach((id) => api.selectedItems.set(id, { id, name: `Item ${id}`, sellQty: 1 }));
    context.GM_xmlhttpRequest = (options) => {
        const id = Number(options.url.match(/marketplace\/(\d+)\//)[1]);
        if (id === 43) return options.onload({ status: 503, responseText: '{}' });
        const traders = id === 42 ? [{ player_id: 1, price: 100, rating: { upvotes: 20, total: 20 } }] : [];
        return options.onload({ status: 200, responseText: JSON.stringify({ item_id: id, traders }) });
    };
    await api.runBuyerAnalysis();
    assert.equal(api.weav3rResults.get(43).status, 'error');
    assert.equal(api.weav3rResults.get(44).status, 'success');
    assert.match(elements['tc-st-results-status'].textContent, /Item 43: Weav3r HTTP 503/);
    assert.match(elements['tc-st-results-status'].textContent, /Item 44: Weav3r returned no offers/);
    assert.ok(elements['tc-st-cards-deck'].children.some((child) => child.className === 'tc-st-trade-card'));
});

test('invalid TornExchange listing data is reported without losing Weav3r results', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements);
    configureUserscriptStorage(context, { tc_te_api_key: 'te-key' });
    api.selectedItems.set(42, { id: 42, name: 'Item', sellQty: 1 });
    context.GM_xmlhttpRequest = (options) => {
        const payload = options.url.includes('weav3r')
            ? { traders: [{ player_id: 1, price: 100, rating: { upvotes: 20, total: 20 } }] }
            : { status: 'success', data: { 42: { traders: 'invalid' } } };
        options.onload({ status: 200, responseText: JSON.stringify(payload) });
    };
    await api.runBuyerAnalysis();
    assert.match(elements['tc-st-results-status'].textContent, /TornExchange returned invalid listing data/);
    assert.ok(elements['tc-st-cards-deck'].children.some((child) => child.className === 'tc-st-trade-card'));
});

test('panel has no provider buttons and only buyer search requests listings', async () => {
    const elements = {};
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements);
    const rows = [];
    context.window.getComputedStyle = () => ({ visibility: 'visible' });
    context.document.createElement = (tagName) => {
        const element = {
            tagName: tagName.toUpperCase(),
            style: {},
            children: [],
            listeners: {},
            classList: { contains: () => false, toggle() {}, remove() {} },
            setCustomValidity() {},
            setAttribute(name, value) {
                this[name] = String(value);
            },
            addEventListener(type, listener) {
                this.listeners[type] = listener;
            },
            appendChild(child) {
                this.children.push(child);
            },
            replaceChildren() {
                this.children = [];
            },
            dispatchEvent(event) {
                return this.listeners[event.type]?.(event);
            }
        };
        Object.defineProperty(element, 'id', {
            set(value) {
                elements[value] = element;
            },
            get() {
                return Object.keys(elements).find((key) => elements[key] === element);
            }
        });
        return element;
    };
    const wrapper = {
        prepend(panel) {
            this.panel = panel;
        }
    };
    context.document.querySelector = (selector) => (selector === '.content-wrapper' ? wrapper : null);
    context.document.querySelectorAll = () => rows;
    api.injectTopPanel();

    const requestUrls = [];
    const storage = configureUserscriptStorage(context, { tc_te_api_key: 'te-key' });
    context.GM_xmlhttpRequest = (options) => {
        requestUrls.push(options.url);
        const response = options.url.includes('weav3r') ? { traders: [] } : { status: 'success', data: {} };
        options.onload({ status: 200, responseText: JSON.stringify(response) });
    };
    const slider = elements['tc-st-min-profit'];
    assert.equal(slider.type, 'range');
    slider.value = '90';
    slider.dispatchEvent(new FakeEvent('input'));
    assert.equal(elements['tc-st-min-profit-value'].textContent, '90%');
    assert.equal(storage.get('tc_min_p_pct'), 90);
    assert.equal(requestUrls.length, 0);
    elements['tc-st-cfg-te-key'].value = 'te-key';
    elements['tc-st-cfg-api-key'].value = '1234567890abcdef';
    elements['tc-st-cfg-api-key'].dispatchEvent(new FakeEvent('input'));
    assert.equal(requestUrls.length, 0);
    const checkbox = {
        checked: false,
        closest: () => ({ offsetParent: {}, getBoundingClientRect: () => ({ height: 20 }) }),
        dispatchEvent() {
            api.selectedItems.set(42, { id: 42, name: 'Item', sellQty: 1 });
        }
    };
    rows.push(checkbox);
    elements['tc-st-btn-sel-all'].dispatchEvent(new FakeEvent('click'));
    assert.equal(checkbox.checked, true);
    assert.equal(api.selectedItems.size, 1);
    assert.equal(elements['tc-st-btn-weav3r-load'], undefined);
    assert.equal(elements['tc-st-btn-te-load'], undefined);
    assert.equal(requestUrls.length, 0);
    await elements['tc-st-btn-run'].dispatchEvent(new FakeEvent('click'));
    assert.equal(requestUrls.length, 2);
    assert.match(elements['tc-st-results-status'].textContent, /no offers/i);
    api.weav3rResults.delete(42);
    let pendingRequest;
    context.GM_xmlhttpRequest = (options) => {
        pendingRequest = options;
    };
    const pending = elements['tc-st-btn-run'].dispatchEvent(new FakeEvent('click'));
    assert.equal(elements['tc-st-btn-run'].textContent, 'Stop Search');
    elements['tc-st-btn-run'].dispatchEvent(new FakeEvent('click'));
    pendingRequest.onload({ status: 200, responseText: JSON.stringify({ traders: [] }) });
    await pending;
    assert.match(elements['tc-st-results-status'].textContent, /cancelled/i);
    assert.match(elements['tc-st-btn-run'].textContent, /Find Best Buyers/);
    elements['tc-st-btn-clear'].dispatchEvent(new FakeEvent('click'));
    assert.equal(checkbox.checked, false);
    assert.equal(api.selectedItems.size, 0);
    assert.equal(elements['tc-st-selected-counter'].textContent, '0 items selected');
});

test('row item name prefers the specific name element over the outer wrapper', () => {
    const { api } = createHarness();
    const createRow = (textBySelector) => ({
        querySelector: (selector) => (selector in textBySelector ? { textContent: textBySelector[selector] } : null)
    });

    const wrappedRow = createRow({ '.name-wrap': 'Xanax x5 $830,000', '.name': '  Xanax\n  Pack  ' });
    assert.equal(api.getRowItemName(wrappedRow, 206), 'Xanax Pack');

    const duplicatedQuantityRow = createRow({ '.name': 'x16 Opium x16' });
    assert.equal(api.getRowItemName(duplicatedQuantityRow, 533, 16), 'Opium');

    const emptyNameRow = createRow({ '.name': '   ', '.desc': 'Feathery Hotel Coupon' });
    assert.equal(api.getRowItemName(emptyNameRow, 367), 'Feathery Hotel Coupon');

    assert.equal(api.getRowItemName(createRow({}), 42), 'Item #42');
});

test('repeated inventory row controls omit the Weav3r lookup button', () => {
    const { api, context } = createHarness();
    let insertedControls;
    let insertPosition;
    const title = {
        insertAdjacentElement(position, controls) {
            insertPosition = position;
            insertedControls = controls;
        }
    };
    const row = {
        textContent: 'Test item x 17',
        closest: () => null,
        getAttribute: () => '42',
        querySelector(selector) {
            if (selector === '.tc-item-row-ctrl' || selector === '.qty, .quantity, .amount, .count') return null;
            if (selector === '.name') return { textContent: 'Test item' };
            if (selector === '.name, .title, .item-name') return title;
            return null;
        }
    };
    context.document.querySelectorAll = () => [row];

    api.injectRowControls();

    assert.equal(insertPosition, 'afterend');
    assert.equal(insertedControls.children.find((child) => child.type === 'number').value, '17');
    assert.deepEqual(
        insertedControls.children.filter((child) => child.type === 'button').map((button) => button.textContent),
        ['MAX']
    );
});

test('shared Weav3r lookup button requires exactly one selected item', async () => {
    const button = makeElement();
    const status = makeElement();
    const { api, context } = createHarness(
        {},
        {
            'tc-st-btn-weav3r-load': button,
            'tc-st-weav3r-status': status,
            'tc-st-results-status': makeElement()
        }
    );
    const requestedUrls = [];
    context.GM_xmlhttpRequest = (options) => {
        requestedUrls.push(options.url);
        options.onload({ status: 200, responseText: JSON.stringify({ traders: [] }) });
    };

    await api.loadWeav3rForSelectedItem();
    assert.match(status.textContent, /Select exactly one inventory item/);
    assert.equal(requestedUrls.length, 0);

    api.selectedItems.set(42, { id: 42, name: 'Test item', sellQty: 1 });
    await api.loadWeav3rForSelectedItem();
    assert.deepEqual(requestedUrls, ['https://weav3r.dev/api/marketplace/42/traders']);
    assert.match(status.textContent, /no offers/);

    api.selectedItems.set(43, { id: 43, name: 'Another item', sellQty: 1 });
    await api.loadWeav3rForSelectedItem();
    assert.equal(requestedUrls.length, 1);
    assert.match(status.textContent, /Select exactly one inventory item/);
});

test('activity filter treats missing and future timestamps as unknown', () => {
    const { api } = createHarness();
    const now = Math.floor(Date.now() / 1000);

    assert.equal(api.getActivityStatus({}, 7200), 'unknown');
    assert.equal(api.getActivityStatus({ last_action: now + 60 }, 7200), 'unknown');
    assert.equal(api.getActivityStatus({ last_trade: now - 60 }, 7200), 'active');
    assert.equal(api.getActivityStatus({ last_action: now - 9000 }, 7200), 'inactive');
});

test('Torn status failures remain unknown and are not cached across analyses', async () => {
    const { api, context } = createHarness();
    let requestCount = 0;
    context.GM_xmlhttpRequest = (options) => {
        requestCount += 1;
        options.onload({
            status: 200,
            responseText: JSON.stringify({ status: {} })
        });
    };

    const first = await api.verifyTraderLiveStatus(123, '1234567890abcdef', new Map());
    const second = await api.verifyTraderLiveStatus(123, '1234567890abcdef', new Map());

    assert.equal(first.state, 'unknown');
    assert.equal(second.state, 'unknown');
    assert.equal(requestCount, 2);
});

test('unrecognized Torn status fails closed instead of treating a trader as present', async () => {
    const { api, context } = createHarness();
    context.GM_xmlhttpRequest = (options) =>
        options.onload({ status: 200, responseText: JSON.stringify({ status: { state: 'Unexpected' } }) });

    const result = await api.verifyTraderLiveStatus(123, '1234567890abcdef', new Map());
    assert.equal(result.state, 'unknown');
    assert.match(result.error, /valid player status/);
});

test('missing Torn API key does not trigger a request', async () => {
    const { api, context } = createHarness();
    let requestCount = 0;
    context.GM_xmlhttpRequest = () => {
        requestCount += 1;
    };

    const result = await api.verifyTraderLiveStatus(123, '', new Map());

    assert.equal(result.state, 'unknown');
    assert.match(result.error, /Add a Torn Public API key/);
    assert.equal(requestCount, 0);
});

test('Torn status success is reused from the short-lived cache', async () => {
    const { api, context } = createHarness();
    let requestCount = 0;
    context.GM_xmlhttpRequest = (options) => {
        requestCount += 1;
        options.onload({
            status: 200,
            responseText: JSON.stringify({ status: { state: 'Okay' } })
        });
    };

    const cache = new Map();
    const first = await api.verifyTraderLiveStatus(123, '1234567890abcdef', cache);
    const second = await api.verifyTraderLiveStatus(123, '1234567890abcdef', cache);

    assert.equal(first.state, 'in_torn');
    assert.equal(second.state, 'in_torn');
    assert.equal(requestCount, 1);
});

test('Torn status checks use bounded concurrency and stop at the analysis deadline', async () => {
    const { api, context } = createHarness();
    let currentTime = 1_700_000_000_000;
    context.Date = { now: () => currentTime };
    let requestCount = 0;
    let activeCount = 0;
    let maximumConcurrency = 0;
    context.GM_xmlhttpRequest = (options) => {
        requestCount += 1;
        activeCount += 1;
        maximumConcurrency = Math.max(maximumConcurrency, activeCount);
        const playerId = Number(new URL(options.url).pathname.split('/').pop());
        assert.ok(options.timeout > 0 && options.timeout <= 5000);
        queueMicrotask(() => {
            activeCount -= 1;
            if (playerId === 4) currentTime += 16_000;
            const state = playerId <= 4 ? 'traveling' : 'Okay';
            options.onload({
                status: 200,
                responseText: JSON.stringify({ status: { state } })
            });
        });
        return { abort() {} };
    };
    const traders = Array.from({ length: 5 }, (_, index) => ({
        player_id: index + 1,
        player_name: `Trader ${index + 1}`,
        price: 100,
        last_action: Math.floor(currentTime / 1000),
        rating: { upvotes: 20, downvotes: 0, total: 20 }
    }));

    const result = await api.groupTradesAsync(
        [{ id: 42, name: 'Test item', sellQty: 1 }],
        { 42: { traders } },
        {
            activeOnly: true,
            apiKey: '1234567890abcdef',
            lastActionMinutes: 120,
            minProfitPct: 50,
            minUpvotes: 0,
            minRatingPct: 0,
            consolidationBoost: 0
        }
    );

    assert.equal(maximumConcurrency, 4);
    assert.equal(requestCount, 4);
    assert.equal(result.grouped.length, 0);
    assert.match(result.statusErrors.join(' '), /exceeded the analysis time limit/);
});

test('active Torn status requests can be aborted when analysis becomes stale', async () => {
    const { api, context } = createHarness();
    let abortCount = 0;
    context.GM_xmlhttpRequest = (options) => ({
        abort() {
            abortCount += 1;
            options.onabort();
        }
    });

    const statusRequest = api.verifyTraderLiveStatus(123, '1234567890abcdef', new Map());
    api.cancelActiveTornStatusRequests();
    const result = await statusRequest;

    assert.equal(abortCount, 1);
    assert.equal(result.state, 'unknown');
});

test('HTTP errors do not expose credentials embedded in request URLs', async () => {
    const { api, context } = createHarness();
    const secret = 'secret-token-value';
    context.GM_xmlhttpRequest = (options) => {
        options.onload({ status: 500, responseText: secret });
    };

    await assert.rejects(api.httpGet(`https://example.test/data?key=${secret}`, 'Provider'), (error) => {
        assert.match(error.message, /HTTP 500/);
        assert.equal(error.message.includes(secret), false);
        return true;
    });
});

test('a Weav3r item lookup sends one request and distinguishes an empty result', async () => {
    const { api, context } = createHarness();
    const button = makeElement();
    const status = makeElement();
    let requestCount = 0;
    context.GM_xmlhttpRequest = (options) => {
        requestCount += 1;
        assert.match(options.url, /marketplace\/42\/traders$/);
        options.onload({
            status: 200,
            responseText: JSON.stringify({ traders: [] })
        });
    };

    await api.loadWeav3rForItem(42, 'Test item', button, status);

    assert.equal(requestCount, 1);
    assert.equal(button.disabled, false);
    assert.match(status.textContent, /no offers/);
    assert.equal(api.weav3rResults.get(42).status, 'success');
    assert.deepEqual(Array.from(api.weav3rResults.get(42).traders), []);
});

test('Weav3r lookup normalizes trader identifiers, prices, and ratings', async () => {
    const { api, context } = createHarness();
    context.GM_xmlhttpRequest = (options) => {
        assert.equal(options.method, 'GET');
        assert.equal(options.url, 'https://weav3r.dev/api/marketplace/42/traders');
        options.onload({
            status: 200,
            responseText: JSON.stringify({
                traders: [
                    {
                        user_id: '123',
                        name: '  Trader  ',
                        price: '1250',
                        rating: { upvotes: '20', downvotes: '2', total: '22' },
                        last_action: '1700000000'
                    }
                ]
            })
        });
    };

    const { traders } = await api.fetchWeav3rTraders(42);

    assert.equal(traders.length, 1);
    assert.equal(traders[0].player_id, 123);
    assert.equal(traders[0].player_name, 'Trader');
    assert.equal(traders[0].price, 1250);
    assert.equal(traders[0].rating.upvotes, 20);
    assert.equal(traders[0].rating.downvotes, 2);
    assert.equal(traders[0].rating.total, 22);
    assert.equal(traders[0].last_action, 1700000000);
    assert.equal(traders[0].source, 'weav3r');
});

test('Weav3r rejects invalid item IDs without starting a request', async () => {
    const { api, context } = createHarness();
    let requestCount = 0;
    context.GM_xmlhttpRequest = () => {
        requestCount += 1;
    };

    for (const itemId of [0, -1, 1.5, 'invalid']) {
        await assert.rejects(api.fetchWeav3rTraders(itemId), /Invalid item ID/);
    }
    assert.equal(requestCount, 0);
});

test('Weav3r lookup reports HTTP, JSON, response shape, and trader record failures', async () => {
    const cases = [
        { response: { status: 503, responseText: '{}' }, error: /HTTP 503/ },
        { response: { status: 200, responseText: '{' }, error: /invalid JSON/ },
        { response: { status: 200, responseText: '{}' }, error: /traders list/ },
        { response: { status: 200, responseText: '{"traders":[{"id":123,"price":0}]}' }, error: /invalid trader record/ }
    ];

    for (const { response, error } of cases) {
        const { api, context } = createHarness();
        const button = makeElement();
        const status = makeElement();
        api.weav3rResults.set(42, { status: 'success', traders: [{ price: 99 }] });
        context.GM_xmlhttpRequest = (options) => options.onload(response);

        await api.loadWeav3rForItem(42, 'Test item', button, status);

        assert.equal(button.disabled, false);
        assert.equal(api.weav3rResults.get(42).status, 'error');
        assert.equal(api.weav3rResults.get(42).traders.length, 0);
        assert.match(status.textContent, error);
    }
});

test('Weav3r lookup prevents duplicate clicks while pending and permits retry after timeout', async () => {
    const { api, context } = createHarness();
    const button = makeElement();
    const status = makeElement();
    let requestCount = 0;
    let pendingRequest;
    context.GM_xmlhttpRequest = (options) => {
        requestCount += 1;
        pendingRequest = options;
    };

    const first = api.loadWeav3rForItem(42, 'Test item', button, status);
    assert.equal(button.disabled, true);
    await api.loadWeav3rForItem(42, 'Test item', button, status);
    assert.equal(requestCount, 1);
    pendingRequest.ontimeout();
    await first;
    assert.equal(button.disabled, false);
    assert.match(status.textContent, /timed out/);
    assert.equal(api.weav3rResults.get(42).status, 'error');

    const retry = api.loadWeav3rForItem(42, 'Test item', button, status);
    pendingRequest.onload({
        status: 200,
        responseText: JSON.stringify({ traders: [{ id: 123, name: 'Trader', price: 100 }] })
    });
    await retry;
    assert.equal(requestCount, 2);
    assert.equal(button.disabled, false);
    assert.equal(api.weav3rResults.get(42).status, 'success');
    assert.match(status.textContent, /1 Weav3r offer/);
});

test('Weav3r recommendations apply reputation, price, and activity filters before status checks', async () => {
    const { api, context } = createHarness();
    const now = Math.floor(Date.now() / 1000);
    const trader = (id, price, upvotes, downvotes, lastAction) => ({
        player_id: id,
        player_name: `Trader ${id}`,
        price,
        last_action: lastAction,
        rating: { upvotes, downvotes, total: upvotes + downvotes },
        source: 'weav3r'
    });
    const traders = [
        trader(1, 100, 20, 0, now - 9000),
        trader(2, 95, 10, 0, now - 60),
        trader(3, 94, 20, 0, now - 60),
        trader(4, 500, 9, 0, now - 60),
        trader(5, 600, 10, 10, now - 60),
        trader(6, 100, 20, 0, 0)
    ];
    const requestedIds = [];
    context.GM_xmlhttpRequest = (options) => {
        requestedIds.push(Number(new URL(options.url).pathname.split('/').pop()));
        options.onload({ status: 200, responseText: JSON.stringify({ status: { state: 'Okay' } }) });
    };

    const result = await api.groupTradesAsync(
        [{ id: 42, name: 'Test item', sellQty: 3 }],
        { 42: { traders } },
        {
            activeOnly: true,
            apiKey: '1234567890abcdef',
            lastActionMinutes: 120,
            minProfitPct: 95,
            minUpvotes: 10,
            minRatingPct: 90,
            consolidationBoost: 0
        }
    );

    assert.deepEqual(requestedIds, [2]);
    assert.equal(result.unknownActivityCount, 1);
    assert.equal(result.grouped.length, 1);
    assert.equal(result.grouped[0].trader.player_id, 2);
    assert.equal(result.grouped[0].total, 285);
    assert.equal(result.grouped[0].items[0].diffCashUnit, -5);
    assert.equal(result.grouped[0].items[0].diffCashTotal, -15);
});

test('a loaded Weav3r offer produces a trade recommendation without another marketplace request', async () => {
    const cardsDeck = makeElement();
    const analysisStatus = makeElement();
    const { api, context } = createHarness(
        {
            tc_smart_trader_tc_active_only: 'false'
        },
        {
            'tc-st-btn-run': makeElement(),
            'tc-st-results-container': makeElement(),
            'tc-st-results-status': analysisStatus,
            'tc-st-cards-deck': cardsDeck
        }
    );
    const lookupButton = makeElement();
    const lookupStatus = makeElement();
    api.selectedItems.set(42, { id: 42, name: 'Test item', sellQty: 3 });
    let requestCount = 0;
    context.GM_xmlhttpRequest = (options) => {
        requestCount += 1;
        options.onload({
            status: 200,
            responseText: JSON.stringify({
                traders: [
                    {
                        player_id: 123,
                        player_name: 'Trader',
                        price: 100,
                        rating: { upvotes: 20, downvotes: 0, total: 20 }
                    }
                ]
            })
        });
    };

    await api.loadWeav3rForItem(42, 'Test item', lookupButton, lookupStatus);
    await api.runBuyerAnalysis();

    assert.equal(requestCount, 1);
    assert.match(lookupStatus.textContent, /1 Weav3r offer/);
    assert.match(analysisStatus.textContent, /1 full-basket buyer.*\$300/);
    const card = cardsDeck.children.find((child) => child.className === 'tc-st-trade-card');
    assert.equal(
        card.children[0].children[1].children.find((child) => child.href).href,
        'https://www.torn.com/trade.php#step=start&userID=123&description=Test%20item%20X%203%20%40%20%24100%20%7C%20%24300'
    );
    assert.equal(card.children[2].textContent, 'Trade Subtotal: ');
    assert.equal(card.children[2].children[0].textContent, '$300');
    const tradeCards = cardsDeck.children.filter((child) => child.className === 'tc-st-trade-card');
    assert.equal(tradeCards.length, 1);
    assert.equal(
        cardsDeck.children.some((child) => child.textContent === 'Per-item alternatives'),
        false
    );
    tradeCards.forEach((tradeCard) => {
        assert.equal(tradeCard.children[1].children[0].children[1].textContent, ' | $300');
    });
});

test('TornExchange bulk loading is a separate single-request action', async () => {
    const button = makeElement();
    const status = makeElement();
    const { api, context } = createHarness(
        {
            tc_smart_trader_tc_te_enabled: 'true'
        },
        {
            'tc-st-btn-te-load': button,
            'tc-st-te-status': status
        }
    );
    configureUserscriptStorage(context, { tc_te_api_key: 'te-secret' });
    let requestCount = 0;
    context.GM_xmlhttpRequest = (options) => {
        requestCount += 1;
        assert.match(options.url, /^https:\/\/tornexchange\.com\/api\/all_best_listings\?/);
        options.onload({
            status: 200,
            responseText: JSON.stringify({ status: 'success', data: {} })
        });
    };

    await api.loadTornExchangeListingsFromButton();

    assert.equal(requestCount, 1);
    assert.equal(button.disabled, false);
    assert.match(status.textContent, /item listing\(s\) loaded/);
});

test('buyer analysis reports provider failure when no data is loaded', async () => {
    const runButton = makeElement();
    const resultsBox = makeElement();
    const status = makeElement();
    const cardsDeck = makeElement();
    const { api, context } = createHarness(
        {},
        {
            'tc-st-btn-run': runButton,
            'tc-st-results-container': resultsBox,
            'tc-st-results-status': status,
            'tc-st-cards-deck': cardsDeck
        }
    );
    let requestCount = 0;
    context.GM_xmlhttpRequest = (options) => {
        requestCount += 1;
        options.onload({ status: 503, responseText: '{}' });
    };
    api.selectedItems.set(42, { id: 42, name: 'Test item', sellQty: 1 });

    await api.runBuyerAnalysis();

    assert.equal(requestCount, 1);
    assert.match(status.textContent, /HTTP 503/i);
    assert.match(cardsDeck.children[0].textContent, /No fresh marketplace listings/);
});

test('API keys use userscript storage and never persist to page localStorage', () => {
    const { api, context } = createHarness();
    const userscriptStorage = configureUserscriptStorage(context);
    const config = api.getConfig();
    config.apiKey = 'torn-secret';
    config.teApiKey = 'te-secret';

    assert.equal(api.saveConfig(config), true);
    assert.equal(userscriptStorage.get('tc_torn_api_key'), 'torn-secret');
    assert.equal(userscriptStorage.get('tc_te_api_key'), 'te-secret');
    assert.equal(context.localStorage.getItem('tc_smart_trader_tc_torn_api_key'), null);
    assert.equal(context.localStorage.getItem('tc_smart_trader_tc_te_api_key'), null);
    assert.equal(api.getConfig().apiKey, 'torn-secret');
    assert.equal(api.getConfig().teApiKey, 'te-secret');
});

test('legacy API keys migrate to userscript storage when available', () => {
    const { api, context } = createHarness({
        tc_smart_trader_tc_torn_api_key: JSON.stringify('legacy-torn-secret'),
        tc_smart_trader_tc_te_api_key: JSON.stringify('legacy-te-secret')
    });
    const userscriptStorage = configureUserscriptStorage(context);
    const config = api.getConfig();

    assert.equal(config.apiKey, 'legacy-torn-secret');
    assert.equal(config.teApiKey, 'legacy-te-secret');
    assert.equal(userscriptStorage.get('tc_torn_api_key'), 'legacy-torn-secret');
    assert.equal(userscriptStorage.get('tc_te_api_key'), 'legacy-te-secret');
    assert.equal(context.localStorage.getItem('tc_smart_trader_tc_torn_api_key'), null);
    assert.equal(context.localStorage.getItem('tc_smart_trader_tc_te_api_key'), null);
});

test('userscript storage failures keep API keys in memory without a localStorage fallback', () => {
    const { api, context } = createHarness();
    context.GM_getValue = (key, fallbackValue) => fallbackValue;
    context.GM_setValue = () => {
        throw new Error('userscript storage unavailable');
    };
    const config = api.getConfig();
    config.apiKey = 'torn-secret';
    config.teApiKey = 'te-secret';

    assert.equal(api.saveConfig(config), false);
    assert.equal(api.getConfig().apiKey, 'torn-secret');
    assert.equal(api.getConfig().teApiKey, 'te-secret');
    assert.equal(context.localStorage.getItem('tc_smart_trader_tc_torn_api_key'), null);
    assert.equal(context.localStorage.getItem('tc_smart_trader_tc_te_api_key'), null);
});

test('legacy API keys are removed from page storage and use memory only without manager storage', () => {
    const { api, context } = createHarness({
        tc_smart_trader_tc_torn_api_key: JSON.stringify('legacy-torn-secret'),
        tc_smart_trader_tc_te_api_key: JSON.stringify('legacy-te-secret')
    });
    const config = api.getConfig();

    assert.equal(config.apiKey, 'legacy-torn-secret');
    assert.equal(config.teApiKey, 'legacy-te-secret');
    assert.equal(context.localStorage.getItem('tc_smart_trader_tc_torn_api_key'), null);
    assert.equal(context.localStorage.getItem('tc_smart_trader_tc_te_api_key'), null);

    config.apiKey = 'new-torn-secret';
    config.teApiKey = 'new-te-secret';
    assert.equal(api.saveConfig(config), false);
    assert.equal(api.getConfig().apiKey, 'new-torn-secret');
    assert.equal(api.getConfig().teApiKey, 'new-te-secret');
    assert.equal(context.localStorage.getItem('tc_smart_trader_tc_torn_api_key'), null);
    assert.equal(context.localStorage.getItem('tc_smart_trader_tc_te_api_key'), null);

    const reloaded = createHarness().api.getConfig();
    assert.equal(reloaded.apiKey, '');
    assert.equal(reloaded.teApiKey, '');
});

test('item analysis retains separate offers for the same trader across providers', async () => {
    const { api, context } = createHarness(
        {
            tc_smart_trader_tc_te_enabled: 'true'
        },
        {
            'tc-st-btn-te-load': makeElement(),
            'tc-st-te-status': makeElement()
        }
    );
    configureUserscriptStorage(context, { tc_te_api_key: 'te-key' });
    api.weav3rResults.set(42, {
        status: 'success',
        timestamp: Date.now(),
        traders: [{ player_id: 123, player_name: 'Trader', price: 90 }]
    });
    context.GM_xmlhttpRequest = (options) =>
        options.onload({
            status: 200,
            responseText: JSON.stringify({
                status: 'success',
                data: { 42: { traders: [{ trader_id: 123, trader: 'Trader', price: 110, vote_score: 10 }] } }
            })
        });
    await api.loadTornExchangeListingsFromButton();
    const itemData = api.getItemTraders(42, { teEnabled: true, teApiKey: 'te-key' });
    assert.equal(itemData.traders.length, 2);
    assert.equal(itemData.bestObservedPrice, 110);
});

test('source observations remain distinct and only independently eligible quotes can win', async () => {
    const { api } = createHarness();
    const good = api.normalizeTrader({ player_id: 1, player_name: 'Same', price: 90, rating: { upvotes: 20, total: 20 } }, 'weav3r');
    const higher = api.getTornExchangeTraders({ 42: { traders: [{ trader_id: 1, trader: 'Same', price: 110, vote_score: 20 }] } }, 42)[0];
    const other = { ...good, player_id: 2 };
    const missingId = { ...good, player_id: null, price: 120 };
    const traders = api.mergeTraderSources([good, other, missingId], [higher]);
    assert.equal(traders.length, 4);
    assert.equal(higher.rating.upvotes, 0, 'net score is not an upvote count');
    assert.equal(higher.reputationKnown, false);
    const config = { activeOnly: false, minProfitPct: 0, minRatingPct: 90, minUpvotes: 10, consolidationBoost: 0 };
    const result = await api.groupTradesAsync([{ id: 42, name: 'A', sellQty: 1 }], { 42: { traders } }, config);
    assert.equal(result.baskets.length, 2, 'same display name must not collapse distinct player IDs');
    assert.equal(result.perItemTotal, 90, 'higher quote cannot borrow the other source reputation');
    const unfiltered = await api.groupTradesAsync(
        [{ id: 42, name: 'A', sellQty: 1 }],
        { 42: { traders } },
        { ...config, minUpvotes: 0, minRatingPct: 0 }
    );
    assert.equal(unfiltered.perItemTotal, 110);
    assert.equal(unfiltered.baskets[0].items[0].trader.source, 'tornexchange');
    assert.match(result.statusErrors.join(' '), /vote counts/);
    assert.match(result.statusErrors.join(' '), /no valid Torn player ID/);
});

test('incomplete reputation cannot fabricate an eligible rating', async () => {
    const { api } = createHarness();
    const incomplete = api.normalizeTrader({ player_id: 1, price: 110, rating: { upvotes: 20 } }, 'weav3r');
    const invalidTotal = api.normalizeTrader({ player_id: 2, price: 105, rating: { upvotes: 20, total: 0 } }, 'weav3r');
    const complete = api.normalizeTrader({ player_id: 3, price: 100, rating: { upvotes: 20, total: 20 } }, 'weav3r');
    const config = { activeOnly: false, minProfitPct: 0, minRatingPct: 90, minUpvotes: 10, consolidationBoost: 0 };
    const result = await api.groupTradesAsync(
        [{ id: 42, name: 'A', sellQty: 1 }],
        { 42: { traders: [incomplete, invalidTotal, complete] } },
        config
    );

    assert.equal(incomplete.reputationKnown, false);
    assert.equal(invalidTotal.reputationKnown, false);
    assert.equal(result.baskets.length, 1);
    assert.equal(result.baskets[0].trader.player_id, 3);
    assert.match(result.statusErrors.join(' '), /vote counts/);
});

test('item results preserve provider metadata and distinguish truncation from an empty success', async () => {
    const { api, context } = createHarness();
    context.GM_xmlhttpRequest = (options) =>
        options.onload({
            status: 200,
            responseText: JSON.stringify({
                item_id: 42,
                total_count: 7,
                generated_at: Math.floor(Date.now() / 1000),
                traders: [{ player_id: 123, price: 100, sponsored: 1, pricelist_updated: 1700000000 }]
            })
        });
    await api.loadWeav3rForItem(42, 'A', makeElement(), makeElement());
    const data = api.getItemTraders(42, {});
    assert.equal(data.traders[0].sponsored, true);
    assert.equal(data.traders[0].pricelist_updated, 1700000000);
    assert.equal(api.weav3rResults.get(42).totalCount, 7);
    assert.match(data.errors.join(' '), /truncated/);
    api.weav3rResults.set(43, { status: 'success', timestamp: Date.now(), traders: [], totalCount: 0 });
    assert.equal(api.getItemTraders(43, {}).errors.length, 0);
    assert.match(api.getItemTraders(43, {}).notes.join(' '), /returned no offers/);
    context.GM_xmlhttpRequest = (options) => options.onload({ status: 200, responseText: '{"item_id":99,"traders":[]}' });
    await assert.rejects(api.fetchWeav3rTraders(42), /different item/);
});

test('five-minute freshness excludes expired and failed-refresh data but retains visible estimates', async () => {
    const { api, context } = createHarness();
    const now = 1700000000000;
    context.Date = { now: () => now };
    const success = {
        status: 'success',
        traders: [{ player_id: 1, player_name: 'A', price: 100 }],
        timestamp: now - 299999,
        totalCount: 1
    };
    api.weav3rResults.set(42, success);
    assert.equal(api.getItemTraders(42, {}).traders.length, 1);
    api.weav3rResults.set(42, { ...success, timestamp: now - 300000 });
    assert.equal(api.getItemTraders(42, {}).traders.length, 0);
    assert.equal(api.getItemTraders(42, {}).staleOffers.length, 1);
    assert.match(api.getItemTraders(42, {}).errors.join(' '), /run Find Best Buyers again/i);
    assert.equal(api.isFreshMarketplaceResult({ ...success, timestamp: now + 1 }), false);
    assert.equal(api.isFreshMarketplaceResult({ ...success, generatedAt: (now - 301000) / 1000 }), false);
    api.weav3rResults.set(42, { ...success, generatedAt: (now - 300000) / 1000 });
    assert.match(api.getItemTraders(42, {}).errors.join(' '), /at least five minutes old/i);
    api.weav3rResults.set(42, success);
    context.GM_xmlhttpRequest = (options) => options.onload({ status: 503, responseText: '' });
    await api.loadWeav3rForItem(42, 'A', makeElement(), makeElement());
    const data = api.getItemTraders(42, {});
    assert.equal(data.traders.length, 0);
    assert.equal(data.staleOffers[0].price, 100);
    assert.equal(api.weav3rResults.get(42).status, 'error');
    assert.match(data.errors.join(' '), /HTTP 503/);
});

test('full-basket eligibility checks all candidate IDs once, within the existing status concurrency', async () => {
    const { api, context } = createHarness();
    const ids = [];
    context.GM_xmlhttpRequest = (options) => {
        ids.push(Number(new URL(options.url).pathname.split('/').pop()));
        queueMicrotask(() => options.onload({ status: 200, responseText: '{"status":{"state":"Okay"}}' }));
        return { abort() {} };
    };
    const quote = (id, price) => ({
        player_id: id,
        player_name: `Trader ${id}`,
        price,
        last_action: Math.floor(Date.now() / 1000),
        rating: { upvotes: 20, downvotes: 0, total: 20 },
        source: 'weav3r'
    });
    const result = await api.groupTradesAsync(
        [
            { id: 1, name: 'A', sellQty: 1 },
            { id: 2, name: 'B', sellQty: 1 }
        ],
        { 1: { traders: [quote(1, 100), quote(1, 95), quote(2, 90)] }, 2: { traders: [quote(2, 100), quote(1, 90)] } },
        { activeOnly: true, apiKey: '1234567890abcdef', minProfitPct: 0, minRatingPct: 0, minUpvotes: 0, consolidationBoost: 0 }
    );
    assert.deepEqual(ids, [1, 2]);
    assert.equal(result.baskets.length, 2);
});

test('TornExchange refresh failures retain only stale observations and do not masquerade as an empty success', async () => {
    const { api, context } = createHarness(
        {
            tc_smart_trader_tc_te_enabled: 'true'
        },
        {
            'tc-st-btn-te-load': makeElement(),
            'tc-st-te-status': makeElement()
        }
    );
    configureUserscriptStorage(context, { tc_te_api_key: 'te-key' });
    context.GM_xmlhttpRequest = (options) =>
        options.onload({
            status: 200,
            responseText: JSON.stringify({
                status: 'success',
                data: { 42: { traders: [{ trader_id: 1, trader: 'Buyer', price: 100, vote_score: 10 }] } }
            })
        });
    await api.loadTornExchangeListingsFromButton();
    context.GM_xmlhttpRequest = (options) => options.onload({ status: 429, responseText: '' });
    await api.loadTornExchangeListingsFromButton();
    const data = api.getItemTraders(42, api.getConfig());
    assert.equal(data.traders.length, 0);
    assert.equal(data.staleOffers.length, 1);
    assert.match(data.errors.join(' '), /HTTP 429/);
});

test('analysis renders basket rankings before alternatives and exposes stale evidence after a failed refresh', async () => {
    const deck = makeElement();
    const { api, context } = createHarness(
        {
            tc_smart_trader_tc_active_only: 'false'
        },
        {
            'tc-st-btn-run': makeElement(),
            'tc-st-results-container': makeElement(),
            'tc-st-results-status': makeElement(),
            'tc-st-cards-deck': deck
        }
    );
    const now = Date.now();
    const quote = { player_id: 1, player_name: 'Buyer', price: 100, rating: { upvotes: 20, downvotes: 0, total: 20 }, source: 'weav3r' };
    api.selectedItems.set(42, { id: 42, name: 'A', sellQty: 1 });
    api.selectedItems.set(43, { id: 43, name: 'B', sellQty: 1 });
    api.weav3rResults.set(42, { status: 'success', timestamp: now, traders: [quote], totalCount: 1 });
    api.weav3rResults.set(43, { status: 'success', timestamp: now, traders: [quote], totalCount: 1 });
    let requestCount = 0;
    context.GM_xmlhttpRequest = (options) => {
        requestCount += 1;
        options.onload({ status: 503, responseText: '{}' });
    };
    await api.runBuyerAnalysis();
    const basketIndex = deck.children.findIndex((child) => child.textContent === 'Full-basket buyers');
    const alternativesIndex = deck.children.findIndex((child) => child.textContent.startsWith('Per-item alternatives'));
    assert.equal(basketIndex, 0);
    assert.ok(alternativesIndex > basketIndex);
    assert.equal(deck.children.filter((child) => child.className === 'tc-st-trade-card').length, 2);
    api.weav3rResults.set(42, { status: 'success', timestamp: now - 300000, traders: [quote], totalCount: 1 });
    api.weav3rResults.set(43, { status: 'success', timestamp: now - 300000, traders: [quote], totalCount: 1 });
    await api.runBuyerAnalysis();
    assert.ok(deck.children.some((child) => child.tagName === 'DETAILS' && child.children[0].textContent.includes('stale')));
    assert.equal(
        deck.children.some((child) => child.className === 'tc-st-trade-card'),
        false
    );
    assert.equal(requestCount, 2);
});

test('newly received but old provider data is explained and stale offers are collapsed', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements);
    const now = 1700000000000;
    context.Date = { now: () => now };
    api.selectedItems.set(42, { id: 42, name: 'Bonded Latex', sellQty: 1 });
    let requests = 0;
    context.GM_xmlhttpRequest = (options) => {
        requests += 1;
        options.onload({
            status: 200,
            responseText: JSON.stringify({
                generated_at: (now - 540000) / 1000,
                total_count: 2,
                traders: [
                    { player_id: 1, player_name: '<buyer>', price: 100 },
                    { player_id: 2, player_name: 'Other buyer', price: 90 }
                ]
            })
        });
    };
    api.weav3rResults.set(42, {
        status: 'success',
        timestamp: now,
        generatedAt: (now - 540000) / 1000,
        totalCount: 2,
        traders: [
            { player_id: 1, player_name: '<buyer>', price: 100 },
            { player_id: 2, player_name: 'Other buyer', price: 90 }
        ]
    });
    await api.runBuyerAnalysis();
    assert.equal(requests, 1);
    assert.match(elements['tc-st-results-status'].textContent, /at least five minutes old/i);
    assert.match(elements['tc-st-results-status'].textContent, /retry.*same/i);
    const deck = elements['tc-st-cards-deck'];
    assert.ok(deck.children.some((child) => child.textContent.includes('provider generated 9m ago')));
    assert.equal(
        deck.children.some((child) => child.className === 'tc-st-trade-card'),
        false
    );
    const details = deck.children.find((child) => child.tagName === 'DETAILS');
    assert.ok(details);
    assert.notEqual(details.open, true);
    assert.match(details.children[0].textContent, /2 stale.*excluded from recommendations/i);
    const offers = details.children[1].children;
    assert.equal(offers.length, 2);
    assert.match(offers[0].textContent, /<buyer>.*\$100/);
});

test('displayed recommendations expire without making marketplace requests', async () => {
    const deck = makeElement();
    const status = makeElement();
    const { api, context } = createHarness(
        { tc_smart_trader_tc_active_only: 'false' },
        {
            'tc-st-btn-run': makeElement(),
            'tc-st-results-container': makeElement(),
            'tc-st-results-status': status,
            'tc-st-cards-deck': deck
        }
    );
    let now = 1700000000000;
    context.Date = { now: () => now };
    api.selectedItems.set(42, { id: 42, name: 'A', sellQty: 1 });
    api.weav3rResults.set(42, {
        status: 'success',
        timestamp: now - 299000,
        totalCount: 1,
        traders: [{ player_id: 1, price: 100, rating: { upvotes: 20, downvotes: 0, total: 20 }, source: 'weav3r' }]
    });
    let requests = 0;
    context.GM_xmlhttpRequest = () => {
        requests += 1;
    };
    await api.runBuyerAnalysis();
    const timer = [...context.timers.values()][0];
    assert.equal(timer.delay, 1000);
    now += 1000;
    timer.callback();
    assert.match(deck.children[0].textContent, /Loaded data expired/);
    assert.match(status.textContent, /no marketplace request was made/);
    assert.equal(requests, 0);
});

test('quotes expiring during asynchronous analysis are not left displayed as fresh', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({}, elements);
    configureUserscriptStorage(context, { tc_torn_api_key: '1234567890123456' });
    let now = 1700000000000;
    context.Date = { now: () => now };
    api.selectedItems.set(42, { id: 42, name: 'A', sellQty: 1 });
    api.weav3rResults.set(42, {
        status: 'success',
        timestamp: now - 299000,
        totalCount: 1,
        traders: [
            {
                player_id: 1,
                price: 100,
                last_action: Math.floor(now / 1000),
                rating: { upvotes: 20, downvotes: 0, total: 20 },
                reputationKnown: true,
                source: 'weav3r'
            }
        ]
    });
    let statusRequest;
    context.GM_xmlhttpRequest = (options) => {
        statusRequest = options;
    };
    const pending = api.runBuyerAnalysis();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(statusRequest);
    now += 1000;
    statusRequest.onload({ status: 200, responseText: '{"status":{"state":"Okay"}}' });
    await pending;
    assert.match(elements['tc-st-cards-deck'].children[0].textContent, /Loaded data expired/);
});
