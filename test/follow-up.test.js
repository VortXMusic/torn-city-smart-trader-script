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
        injectRowControls,
        createTradeCard,
        runBuyerAnalysis,
        buildTradeNote,
        takePendingTradeNote,
        getTradeStartTarget,
        getTradeDescriptionFromLocation,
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

function createHarness(storageEntries = {}, elements = {}, reviewApproved = false, options = {}) {
    const storage = new Map(Object.entries(storageEntries));
    const clipboardWrites = [];
    const mutationObservers = [];
    class FakeMutationObserver {
        constructor(callback) {
            this.callback = callback;
            this.disconnected = false;
            mutationObservers.push(this);
        }

        observe(target, settings) {
            this.target = target;
            this.settings = settings;
        }

        disconnect() {
            this.disconnected = true;
        }
    }
    const document = {
        readyState: options.readyState ?? 'loading',
        body: options.body ?? null,
        documentElement: options.documentElement ?? null,
        addEventListener() {},
        querySelector(selector) {
            return options.querySelector?.(selector) ?? null;
        },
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
    window.location = options.location ?? {};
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
        MutationObserver: FakeMutationObserver,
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

    return { api: context.__smartTraderTestApi, context, mutationObservers };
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

test('reviewed buyer search requests items sequentially and stops on rate limiting', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements, true);
    [42, 43, 44].forEach((id) => api.selectedItems.set(id, { id, name: `Item ${id}`, sellQty: 1 }));
    const requests = [];
    context.GM_xmlhttpRequest = (options) => {
        requests.push(options);
    };

    const pending = api.runBuyerAnalysis();
    assert.equal(requests.length, 1);
    assert.match(elements['tc-st-weav3r-status'].textContent, /42.*43.*44/);
    requests[0].onload({ status: 200, responseText: JSON.stringify({ item_id: 42, total_count: 0, traders: [] }) });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 2);
    requests[1].onload({ status: 429, responseText: '{}' });
    await pending;

    assert.equal(requests.length, 2);
    assert.equal(api.weav3rResults.get(42).status, 'success');
    assert.equal(api.weav3rResults.get(43).status, 'error');
    assert.match(elements['tc-st-weav3r-status'].textContent, /429|throttl/i);
});

test('reviewed buyer search waits after ten requests in a rolling minute and can be cancelled', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements, true);
    for (let id = 1; id <= 11; id += 1) {
        api.selectedItems.set(id, { id, name: `Item ${id}`, sellQty: 1 });
    }
    const urls = [];
    context.GM_xmlhttpRequest = (options) => {
        urls.push(options.url);
        options.onload({ status: 200, responseText: JSON.stringify({ total_count: 0, traders: [] }) });
    };

    const pending = api.runBuyerAnalysis();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(urls.length, 10);
    assert.match(elements['tc-st-weav3r-status'].textContent, /waiting/i);
    api.cancelWeav3rQueue();
    await pending;

    assert.equal(urls.length, 10);
    assert.match(elements['tc-st-weav3r-status'].textContent, /cancelled/i);
    assert.equal(elements['tc-st-btn-cancel-weav3r'].hidden, true);
});

test('reviewed buyer search resumes only after the rolling request window expires', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements, true);
    let now = 1700000000000;
    context.Date = { now: () => now };
    for (let id = 1; id <= 11; id += 1) {
        api.selectedItems.set(id, { id, name: `Item ${id}`, sellQty: 1 });
    }
    let requests = 0;
    context.GM_xmlhttpRequest = (options) => {
        requests += 1;
        options.onload({ status: 200, responseText: JSON.stringify({ total_count: 0, traders: [] }) });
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

test('manual Weav3r loads and buyer search share the same request budget', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements);
    const button = makeElement();
    const status = makeElement();
    let requests = 0;
    context.GM_xmlhttpRequest = (options) => {
        requests += 1;
        options.onload({ status: 200, responseText: JSON.stringify({ total_count: 0, traders: [] }) });
    };
    for (let id = 1; id <= 10; id += 1) await api.loadWeav3rForItem(id, `Item ${id}`, button, status);
    await api.loadWeav3rForItem(11, 'Item 11', button, status);
    assert.equal(requests, 10);
    assert.match(status.textContent, /limit/i);
    api.selectedItems.set(11, { id: 11, name: 'Item 11', sellQty: 1 });
    const pending = api.runBuyerAnalysis();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests, 10);
    api.cancelWeav3rQueue();
    await pending;
});

test('reviewed buyer search distinguishes failed and empty responses and preserves partial results', async () => {
    const elements = makeAnalysisElements();
    const { api, context } = createHarness({ tc_smart_trader_tc_active_only: 'false' }, elements, true);
    [42, 43, 44].forEach((id) => api.selectedItems.set(id, { id, name: `Item ${id}`, sellQty: 1 }));
    context.GM_xmlhttpRequest = (options) => {
        const id = Number(options.url.match(/marketplace\/(\d+)\//)[1]);
        if (id === 43) {
            options.onload({ status: 503, responseText: '{}' });
            return;
        }
        const traders = id === 42 ? [{ player_id: 123, price: 100, rating: { upvotes: 20, downvotes: 0, total: 20 } }] : [];
        options.onload({ status: 200, responseText: JSON.stringify({ item_id: id, total_count: traders.length, traders }) });
    };

    await api.runBuyerAnalysis();

    assert.equal(api.weav3rResults.get(42).status, 'success');
    assert.equal(api.weav3rResults.get(43).status, 'error');
    assert.equal(api.weav3rResults.get(44).status, 'success');
    assert.match(elements['tc-st-results-status'].textContent, /503/);
    assert.equal(
        elements['tc-st-cards-deck'].children.some((child) => child.className === 'tc-st-trade-card'),
        true
    );
});

test('Weav3r recommendations consolidate eligible items using the configured bonus', async () => {
    const { api } = createHarness();
    const trader = (id, price) => ({
        player_id: id,
        player_name: `Trader ${id}`,
        price,
        rating: { upvotes: 20, downvotes: 0, total: 20 },
        source: 'weav3r'
    });
    const items = [
        { id: 42, name: 'First item', sellQty: 2 },
        { id: 43, name: 'Second item', sellQty: 3 }
    ];
    const traderMap = {
        42: { traders: [trader(1, 100), trader(2, 90)] },
        43: { traders: [trader(1, 99), trader(2, 105)] }
    };
    const config = {
        activeOnly: false,
        lastActionMinutes: 120,
        minProfitPct: 90,
        minUpvotes: 10,
        minRatingPct: 90,
        consolidationBoost: 10
    };

    const result = await api.groupTradesAsync(items, traderMap, config);
    const withoutBonus = await api.groupTradesAsync(items, traderMap, { ...config, consolidationBoost: 0 });

    assert.equal(result.grouped.length, 1);
    assert.equal(result.grouped[0].trader.player_id, 1);
    assert.equal(result.grouped[0].items.length, 2);
    assert.equal(result.grouped[0].total, 497);
    assert.equal(result.grouped[0].items[1].diffCashTotal, -18);
    assert.equal(withoutBonus.grouped.length, 2);
    assert.equal(withoutBonus.grouped[0].trader.player_id, 2);
});

test('trade note matches the Torn trade description format', () => {
    const { api } = createHarness();
    assert.equal(api.buildTradeNote([{ quantity: 16, name: 'Ceibo Flower', unitPrice: 30688 }]), 'Ceibo Flower X 16 @ $30,688 | $491,008');
    assert.equal(
        api.buildTradeNote([
            { quantity: 2, name: 'Xanax', unitPrice: 830000 },
            { quantity: 0, name: 'Skipped', unitPrice: 1 },
            { quantity: 3, name: 'Bad Price', unitPrice: NaN },
            { quantity: 1, name: 'Feathery Hotel Coupon', unitPrice: 12500000 }
        ]),
        'Xanax X 2 @ $830,000 | $1,660,000; Feathery Hotel Coupon X 1 @ $12,500,000 | $12,500,000'
    );

    assert.equal(api.buildTradeNote([{ quantity: 16, name: 'Opium', unitPrice: 23256 }]), 'Opium X 16 @ $23,256 | $372,096');

    const card = api.createTradeCard({
        trader: { player_id: 1, player_name: 'Trader 1' },
        items: [{ item: { name: 'Opium', sellQty: 16 }, unitPrice: 23256 }],
        total: 372096
    });
    const tradeLink = card.children[0].children[1].children.find((child) => child.href);
    assert.equal(
        tradeLink.href,
        'https://www.torn.com/trade.php#step=start&userID=1&description=Opium%20X%2016%20%40%20%2423%2C256%20%7C%20%24372%2C096'
    );
    const itemRow = card.children[1].children[0];
    assert.equal(itemRow.children.map((child) => child.textContent).join(''), 'Opium X 16 @ $23,256 | $372,096');
});

test('full baskets lead by real payout while per-item and consolidation results stay distinct and deterministic', async () => {
    const { api } = createHarness();
    const offer = (id, price, name = 'Shared name') => ({
        player_id: id,
        player_name: name,
        price,
        rating: { upvotes: 20, downvotes: 0, total: 20 },
        source: 'weav3r'
    });
    const items = [
        { id: 42, name: 'A', sellQty: 2 },
        { id: 43, name: 'B', sellQty: 3 }
    ];
    const map = {
        42: { traders: [offer(1, 100), offer(2, 90), offer(3, 90)] },
        43: { traders: [offer(1, 99), offer(2, 105), offer(3, 105)] }
    };
    const config = { activeOnly: false, minProfitPct: 90, minRatingPct: 90, minUpvotes: 10, consolidationBoost: 10 };
    const result = await api.groupTradesAsync(items, map, config);
    const reversed = await api.groupTradesAsync([...items].reverse(), map, config);
    assert.equal(result.baskets[0].trader.player_id, 1);
    assert.equal(result.baskets[0].total, 497);
    assert.equal(result.baskets[1].trader.player_id, 2, 'equal totals break ties by player ID');
    assert.equal(result.perItemTotal, 515);
    assert.equal(result.grouped[0].total, 497);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), JSON.parse(JSON.stringify(reversed)));

    const filtered = await api.groupTradesAsync(items, map, { ...config, minProfitPct: 99 });
    assert.equal(filtered.baskets.length, 0, 'full basket ranking must not bypass the item price filter');
    assert.equal(filtered.partialBaskets.length, 3);
    assert.equal(filtered.perItemTotal, 515);
});

test('pending trade note is single-use and limited to the matching trader and lifetime', () => {
    const key = 'tc_smart_trader_pendingTradeNote';
    const createdAt = 1_000_000;
    const pending = JSON.stringify({ traderId: '123', note: '1x Xanax: $1 each | $1', createdAt });

    const mismatch = createHarness({ [key]: pending });
    assert.equal(mismatch.api.takePendingTradeNote(456, createdAt + 1000), '');

    const expired = createHarness({ [key]: pending });
    assert.equal(expired.api.takePendingTradeNote(123, createdAt + 11 * 60 * 1000), '');

    const valid = createHarness({ [key]: pending });
    assert.equal(valid.api.takePendingTradeNote(123, createdAt + 1000), '1x Xanax: $1 each | $1');
    assert.equal(valid.api.takePendingTradeNote(123, createdAt + 2000), '', 'note is cleared after use');
});

test('trade start target reads the trader only from the start step', () => {
    const { api } = createHarness();
    assert.equal(api.getTradeStartTarget({ hash: '#step=start&userID=2087524', search: '' }), 2087524);
    assert.equal(api.getTradeStartTarget({ hash: '', search: '?step=start&userID=12' }), 12);
    assert.equal(api.getTradeStartTarget({ hash: '#step=view&ID=99', search: '' }), null);
    assert.equal(api.getTradeStartTarget({ hash: '#step=start&userID=abc', search: '' }), null);
});

test('trade description reads the encoded value from the start-trade URL', () => {
    const { api } = createHarness();
    const note = 'Opium X 16 @ $23,256 | $372,096';
    const encodedNote = encodeURIComponent(note);

    assert.equal(
        api.getTradeDescriptionFromLocation({
            hash: `#step=start&userID=2087524&description=${encodedNote}`,
            search: ''
        }),
        note
    );
    assert.equal(api.getTradeDescriptionFromLocation({ hash: '', search: '?description=Fast%20Trade' }), 'Fast Trade');
    assert.equal(api.getTradeDescriptionFromLocation({ hash: '#step=start&userID=2087524', search: '' }), '');
});

test('trade-page initialization fills the description when the form already exists', () => {
    const note = 'Opium X 16 @ $23,256 | $372,096';
    const input = new FakeTextControl();
    const { mutationObservers } = createHarness({}, {}, false, {
        readyState: 'complete',
        body: {},
        location: {
            pathname: '/trade.php',
            hash: `#step=start&userID=2087524&description=${encodeURIComponent(note)}`,
            search: ''
        },
        querySelector: (selector) => (selector === '.init-trade .inputs textarea' ? input : null)
    });

    assert.equal(input.value, note);
    assert.equal(input.events.map((event) => event.type).join(','), 'input,change,keyup');
    assert.equal(mutationObservers[0].disconnected, true);
});

test('trade-page observer fills the description when Torn renders the form later', () => {
    const note = 'Opium X 16 @ $23,256 | $372,096';
    let input = null;
    const { mutationObservers } = createHarness({}, {}, false, {
        readyState: 'complete',
        body: {},
        location: {
            pathname: '/trade.php',
            hash: `#step=start&userID=2087524&description=${encodeURIComponent(note)}`,
            search: ''
        },
        querySelector: (selector) => (selector === '.init-trade .inputs textarea' ? input : null)
    });

    assert.equal(mutationObservers[0].disconnected, false);
    input = new FakeTextControl();
    mutationObservers[0].callback();

    assert.equal(input.value, note);
    assert.equal(mutationObservers[0].disconnected, true);
});

test('trade description fill sets an empty field and raises the events Torn listens for', () => {
    const { api, context } = createHarness();
    const input = new context.HTMLTextAreaElement();

    assert.equal(api.fillTradeDescription(input, '1x Xanax: $1 each | $1'), true);
    assert.equal(input.value, '1x Xanax: $1 each | $1');
    assert.deepEqual(
        input.events.map((event) => [event.type, event.bubbles]),
        [
            ['input', true],
            ['change', true],
            ['keyup', true]
        ]
    );
});

test('trade description fill keeps user text and respects the field length limit', () => {
    const { api, context } = createHarness();
    const typed = new context.HTMLTextAreaElement();
    typed.value = 'my own note';
    assert.equal(api.fillTradeDescription(typed, 'replacement'), false);
    assert.equal(typed.value, 'my own note');
    assert.equal(typed.events.length, 0);

    const limited = new context.HTMLTextAreaElement('TEXTAREA', 5);
    assert.equal(api.fillTradeDescription(limited, '16x Ceibo Flower'), true);
    assert.equal(limited.value, '16x C');
});

test('trade description input lookup uses only the start-trade form selectors', () => {
    const { api } = createHarness();
    const textarea = { id: 'description' };
    const queried = [];
    const root = {
        querySelector(selector) {
            queried.push(selector);
            return selector === '.init-trade textarea' ? textarea : null;
        }
    };

    assert.equal(api.findTradeDescriptionInput(root), textarea);
    assert.deepEqual(queried, ['.init-trade .inputs textarea', '.init-trade textarea']);
});

test('copy note button writes the trade description to the clipboard', async () => {
    const { api, context } = createHarness();
    const button = api.createCopyNoteButton('2x Xanax: $1 each | $2');

    assert.equal(button.textContent, 'Copy Note');
    await button.listeners.click();
    assert.deepEqual(context.clipboardWrites, ['2x Xanax: $1 each | $2']);
    assert.equal(button.textContent, 'Copied');
});
