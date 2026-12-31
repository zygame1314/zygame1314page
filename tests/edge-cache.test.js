import test from 'node:test';
import assert from 'node:assert/strict';

import { onRequestGet as recentGamesGet } from '../functions/games/recent-games.js';
import { onRequestGet as popularGet } from '../functions/games/popular.js';
import { onRequestGet as weatherGet } from '../functions/weather/weather.js';
import { onRequestGet as steamStatusGet } from '../functions/games/steam-status.js';

function createMockCache({ onPut } = {}) {
    const store = new Map();
    return {
        store,
        async match(req) {
            const key = typeof req === 'string' ? req : req.url;
            const entry = store.get(key);
            if (!entry) return undefined;
            if (Date.now() > entry.expiresAt) {
                store.delete(key);
                return undefined;
            }
            return entry.response.clone();
        },
        async put(req, res) {
            const key = typeof req === 'string' ? req : req.url;
            if (onPut) {
                await onPut(key, res);
            }
            const cc = res.headers.get('Cache-Control') || '';
            const match = cc.match(/max-age=(\d+)/);
            const ttlSeconds = match ? Number(match[1]) : 60;
            store.set(key, {
                response: res.clone(),
                ttlSeconds,
                expiresAt: Date.now() + ttlSeconds * 1000,
            });
        },
        expireFreshKeys() {
            for (const key of store.keys()) {
                if (key.includes('tier=fresh')) {
                    store.delete(key);
                }
            }
        },
    };
}

function makeContext(path, { env = {}, cf = undefined } = {}) {
    const request = new Request(`https://example.com${path}`);
    if (cf !== undefined) {
        Object.defineProperty(request, 'cf', { value: cf });
    }
    const waitUntilPromises = [];
    return {
        context: {
            request,
            env: {
                STEAM_API_KEY: 'test-steam-key',
                STEAM_ID: '76561198000000000',
                WEATHER_API_KEY: 'test-weather-key',
                ...env,
            },
            waitUntil(promise) {
                waitUntilPromises.push(promise);
            },
        },
        waitUntilPromises,
        async flushWaitUntil() {
            await Promise.all(waitUntilPromises);
        },
    };
}

const originalFetch = globalThis.fetch;
const originalCaches = globalThis.caches;

function restoreGlobals() {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) {
        delete globalThis.caches;
    } else {
        globalThis.caches = originalCaches;
    }
}

test('recent-games starts IStoreBrowseService/GetItems/v1/ before appdetails settles', async (t) => {
    t.after(restoreGlobals);
    globalThis.caches = { default: createMockCache() };

    let resolveAppDetails;
    const appDetailsGate = new Promise((resolve) => {
        resolveAppDetails = resolve;
    });
    let appDetailsSettled = false;
    let getItemsStartedBeforeAppDetailsSettled = false;

    globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('GetRecentlyPlayedGames')) {
            return new Response(JSON.stringify({
                response: {
                    total_count: 2,
                    games: [
                        { appid: 570, name: 'Dota 2', playtime_2weeks: 120, playtime_forever: 1000 },
                        { appid: 999, name: 'Hentai Puzzle', playtime_2weeks: 30, playtime_forever: 30 },
                    ],
                },
            }), { status: 200 });
        }
        if (u.includes('store.steampowered.com/api/appdetails')) {
            const appid = new URL(u).searchParams.get('appids');
            await appDetailsGate;
            appDetailsSettled = true;
            if (appid === '570') {
                return new Response(JSON.stringify({
                    570: {
                        success: true,
                        data: {
                            name: 'Dota 2',
                            required_age: 0,
                            publishers: ['Valve'],
                            developers: ['Valve'],
                            header_image: 'https://example.com/570-header.jpg',
                        },
                    },
                }), { status: 200 });
            }
            return new Response(JSON.stringify({
                999: {
                    success: true,
                    data: {
                        name: 'Hentai Puzzle',
                        required_age: 18,
                        publishers: ['Kagura Games'],
                        developers: ['Kagura Games'],
                        header_image: 'https://example.com/999-header.jpg',
                    },
                },
            }), { status: 200 });
        }
        if (u.includes('IStoreBrowseService/GetItems/v1/')) {
            getItemsStartedBeforeAppDetailsSettled = !appDetailsSettled;
            // Release appdetails now that we verified GetItems started concurrently
            resolveAppDetails();
            return new Response(JSON.stringify({
                response: {
                    store_items: [
                        { appid: 570, assets: { library_capsule: 'library_600x900.jpg' } },
                    ],
                },
            }), { status: 200 });
        }
        throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const { context, flushWaitUntil } = makeContext('/games/recent-games');
    const res = await recentGamesGet(context);
    await flushWaitUntil();

    assert.equal(res.status, 200);
    assert.equal(getItemsStartedBeforeAppDetailsSettled, true);
    const body = await res.json();
    assert.equal(body.response.games.length, 1);
    assert.deepEqual(body.response.games[0], {
        appid: 570,
        name: 'Dota 2',
        chinese_name: 'Dota 2',
        playtime_2weeks: 120,
        playtime_forever: 1000,
        cover_image: 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/570/library_600x900.jpg',
    });
});

test('recent-games skips appdetails and GetItems when games list is empty', async (t) => {
    t.after(restoreGlobals);
    globalThis.caches = { default: createMockCache() };

    const calledUrls = [];
    globalThis.fetch = async (url) => {
        const u = String(url);
        calledUrls.push(u);
        if (u.includes('GetRecentlyPlayedGames')) {
            return new Response(JSON.stringify({
                response: { total_count: 0, games: [] },
            }), { status: 200 });
        }
        throw new Error(`Should not have fetched ${u}`);
    };

    const { context, flushWaitUntil } = makeContext('/games/recent-games');
    const res = await recentGamesGet(context);
    await flushWaitUntil();

    assert.equal(res.status, 200);
    assert.equal(calledUrls.length, 1);
    assert.ok(calledUrls[0].includes('GetRecentlyPlayedGames'));
    const body = await res.json();
    assert.deepEqual(body.response.games, []);
});

test('warm cache hits make zero upstream fetch calls for recent-games, popular, and weather', async (t) => {
    t.after(restoreGlobals);
    globalThis.caches = { default: createMockCache() };

    let fetchCount = 0;
    globalThis.fetch = async (url) => {
        fetchCount++;
        const u = String(url);
        if (u.includes('GetRecentlyPlayedGames')) {
            return new Response(JSON.stringify({
                response: {
                    total_count: 1,
                    games: [{ appid: 730, name: 'CS2', playtime_2weeks: 60, playtime_forever: 500 }],
                },
            }), { status: 200 });
        }
        if (u.includes('appdetails')) {
            return new Response(JSON.stringify({
                730: {
                    success: true,
                    data: {
                        name: 'Counter-Strike 2',
                        required_age: 0,
                        publishers: ['Valve'],
                        developers: ['Valve'],
                        header_image: 'https://example.com/cs2.jpg',
                    },
                },
            }), { status: 200 });
        }
        if (u.includes('IStoreBrowseService/GetItems/v1/')) {
            return new Response(JSON.stringify({ response: { store_items: [] } }), { status: 200 });
        }
        if (u.includes('featuredcategories')) {
            return new Response(JSON.stringify({
                top_sellers: {
                    items: [{
                        id: 730,
                        name: 'CS2',
                        large_capsule_image: 'https://example.com/cs2-cap.jpg',
                        discount_percent: 20,
                        original_price: 10000,
                        final_price: 8000,
                        mac_available: false,
                        linux_available: true,
                        controller_support: 'full',
                    }],
                },
            }), { status: 200 });
        }
        if (u.includes('openweathermap.org')) {
            return new Response(JSON.stringify({
                name: 'Beijing',
                main: { temp: 22, feels_like: 21, humidity: 45, pressure: 1015 },
                weather: [{ id: 800, description: '晴', icon: '01d' }],
                wind: { speed: 2.5 },
                sys: { sunrise: 1700000000, sunset: 1700040000 },
            }), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${u}`);
    };

    // Cold requests populate cache
    const rg1 = makeContext('/games/recent-games');
    const rgRes1 = await recentGamesGet(rg1.context);
    await rg1.flushWaitUntil();
    assert.equal(rgRes1.status, 200);
    assert.ok(rgRes1.headers.get('Cache-Control').includes('max-age=300'));
    const rgJson1 = await rgRes1.json();

    const pop1 = makeContext('/games/popular');
    const popRes1 = await popularGet(pop1.context);
    await pop1.flushWaitUntil();
    assert.equal(popRes1.status, 200);
    assert.ok(popRes1.headers.get('Cache-Control').includes('max-age=600'));
    const popJson1 = await popRes1.json();

    const w1 = makeContext('/weather/weather', {
        cf: { latitude: '39.9042', longitude: '116.4074', city: 'Beijing' },
    });
    const wRes1 = await weatherGet(w1.context);
    await w1.flushWaitUntil();
    assert.equal(wRes1.status, 200);
    assert.ok(wRes1.headers.get('Cache-Control').includes('max-age=600'));
    const wJson1 = await wRes1.json();

    assert.ok(fetchCount > 0);

    // Warm requests must make 0 upstream fetches
    fetchCount = 0;

    const rg2 = makeContext('/games/recent-games');
    const rgRes2 = await recentGamesGet(rg2.context);
    assert.equal(rgRes2.status, 200);
    assert.equal(rgRes2.headers.get('X-Edge-Cache'), 'HIT');
    assert.deepEqual(await rgRes2.json(), rgJson1);

    const pop2 = makeContext('/games/popular');
    const popRes2 = await popularGet(pop2.context);
    assert.equal(popRes2.status, 200);
    assert.equal(popRes2.headers.get('X-Edge-Cache'), 'HIT');
    assert.deepEqual(await popRes2.json(), popJson1);

    const w2 = makeContext('/weather/weather', {
        cf: { latitude: '39.9042', longitude: '116.4074', city: 'Beijing' },
    });
    const wRes2 = await weatherGet(w2.context);
    assert.equal(wRes2.status, 200);
    assert.equal(wRes2.headers.get('X-Edge-Cache'), 'HIT');
    assert.deepEqual(await wRes2.json(), wJson1);

    assert.equal(fetchCount, 0);
});

test('weather isolates cache by rounded coordinates and uses default key when geolocation is absent', async (t) => {
    t.after(restoreGlobals);
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };

    let fetchCount = 0;
    globalThis.fetch = async (url) => {
        fetchCount++;
        const u = new URL(String(url));
        const lat = Number(u.searchParams.get('lat'));
        const temp = lat > 50 ? -5 : (lat > 35 ? 20 : 28);
        const name = lat > 50 ? 'Helsinki' : (lat > 35 ? 'Beijing' : 'Shanghai');
        return new Response(JSON.stringify({
            name,
            main: { temp, feels_like: temp, humidity: 50, pressure: 1013 },
            weather: [{ id: 800, description: '晴', icon: '01d' }],
            wind: { speed: 2 },
            sys: { sunrise: 1700000000, sunset: 1700040000 },
        }), { status: 200 });
    };

    // Request 1: Beijing
    const beijing1 = makeContext('/weather/weather', {
        cf: { latitude: '39.9042', longitude: '116.4074', city: 'Beijing' },
    });
    const bRes1 = await weatherGet(beijing1.context);
    await beijing1.flushWaitUntil();
    const bData1 = await bRes1.json();
    assert.equal(bData1.location.city, 'Beijing');
    assert.equal(bData1.weather.main.temp, 20);
    assert.equal(bData1.isDefault, false);

    // Request 2: Nearby Beijing coordinate rounding to same 39.9,116.4 bucket -> cache HIT
    const beijingNearby = makeContext('/weather/weather', {
        cf: { latitude: '39.9199', longitude: '116.4201', city: 'Beijing' },
    });
    const bRes2 = await weatherGet(beijingNearby.context);
    assert.equal(bRes2.headers.get('X-Edge-Cache'), 'HIT');
    assert.equal((await bRes2.json()).weather.main.temp, 20);
    assert.equal(fetchCount, 1);

    // Request 3: Shanghai (distinct coordinates) -> cache MISS, isolated entry
    const shanghai = makeContext('/weather/weather', {
        cf: { latitude: '31.2304', longitude: '121.4737', city: 'Shanghai' },
    });
    const sRes = await weatherGet(shanghai.context);
    await shanghai.flushWaitUntil();
    const sData = await sRes.json();
    assert.equal(sRes.headers.get('X-Edge-Cache'), 'MISS');
    assert.equal(sData.location.city, 'Shanghai');
    assert.equal(sData.weather.main.temp, 28);
    assert.equal(fetchCount, 2);

    // Request 4: Missing geolocation -> uses default key
    const def1 = makeContext('/weather/weather', { cf: {} });
    const dRes1 = await weatherGet(def1.context);
    await def1.flushWaitUntil();
    const dData1 = await dRes1.json();
    assert.equal(dData1.isDefault, true);
    assert.equal(dData1.location.city, '天际省');
    assert.equal(dData1.weather.main.temp, -5);
    assert.equal(fetchCount, 3);
    assert.ok(mockCache.store.has('https://example.com/weather/weather?loc=default&tier=fresh'));

    // Request 5: Missing geolocation again -> cache HIT on default key
    const def2 = makeContext('/weather/weather');
    const dRes2 = await weatherGet(def2.context);
    assert.equal(dRes2.headers.get('X-Edge-Cache'), 'HIT');
    assert.deepEqual(await dRes2.json(), dData1);
    assert.equal(fetchCount, 3);
});

test('upstream failure serves stale cache with HTTP 200 when stale entry exists', async (t) => {
    t.after(restoreGlobals);
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };

    // Populate popular cache first
    globalThis.fetch = async () => new Response(JSON.stringify({
        top_sellers: {
            items: [{
                id: 123,
                name: 'Stale Game',
                large_capsule_image: 'https://example.com/123.jpg',
                discount_percent: 0,
                original_price: 5000,
                final_price: 5000,
                mac_available: true,
                linux_available: false,
                controller_support: 'full',
            }],
        },
    }), { status: 200 });

    const popWarm = makeContext('/games/popular');
    const res1 = await popularGet(popWarm.context);
    await popWarm.flushWaitUntil();
    const expectedBody = await res1.json();

    // Expire fresh tier while keeping stale tier
    mockCache.expireFreshKeys();

    // Simulate upstream failure
    globalThis.fetch = async () => new Response('Upstream Down', { status: 502 });

    const popStale = makeContext('/games/popular');
    const res2 = await popularGet(popStale.context);
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get('X-Edge-Cache'), 'STALE');
    assert.deepEqual(await res2.json(), expectedBody);

    // When no stale entry exists, upstream failure still returns 500 with original error shape
    mockCache.store.clear();
    const popFail = makeContext('/games/popular');
    const res3 = await popularGet(popFail.context);
    assert.equal(res3.status, 500);
    const errBody = await res3.json();
    assert.equal(errBody.error, '获取热门游戏失败');
});

test('steam-status schedules cache writes via context.waitUntil without blocking response and keeps Cache-Control: no-store', async (t) => {
    t.after(restoreGlobals);

    const putResolvers = [];
    const putKeys = [];
    const mockCache = createMockCache({
        onPut(key) {
            putKeys.push(key);
            return new Promise((resolve) => {
                putResolvers.push(resolve);
            });
        },
    });
    globalThis.caches = { default: mockCache };

    globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('GetPlayerSummaries')) {
            return new Response(JSON.stringify({
                response: {
                    players: [{
                        personaname: 'PlayerOne',
                        personastate: 1,
                        avatarfull: 'https://example.com/avatar.jpg',
                    }],
                },
            }), { status: 200 });
        }
        if (u.includes('GetProfileItemsEquipped')) {
            return new Response(JSON.stringify({ response: {} }), { status: 200 });
        }
        if (u.includes('GetSteamLevel')) {
            return new Response(JSON.stringify({ response: { player_level: 42 } }), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${u}`);
    };

    const { context, waitUntilPromises, flushWaitUntil } = makeContext('/games/steam-status');
    const res = await steamStatusGet(context);

    // Response MUST return before cache.put promises resolve
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.equal(waitUntilPromises.length, 1);
    assert.equal(putKeys.length, 2);
    assert.equal(mockCache.store.size, 0, 'cache writes should still be pending until waitUntil resolves');

    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.player.personaname, 'PlayerOne');
    assert.equal(body.player.steam_level, 42);

    // Now unblock cache.put and await waitUntil
    for (const resolve of putResolvers) resolve();
    await flushWaitUntil();

    assert.equal(mockCache.store.size, 2);
    assert.equal(mockCache.store.get('https://example.com/games/steam-status?tier=fresh').ttlSeconds, 60);
    assert.equal(mockCache.store.get('https://example.com/games/steam-status?tier=stale').ttlSeconds, 1800);

    // Verify fresh HIT preserves Cache-Control: no-store and X-Steam-Cache: HIT
    const hitCtx = makeContext('/games/steam-status');
    const hitRes = await steamStatusGet(hitCtx.context);
    assert.equal(hitRes.status, 200);
    assert.equal(hitRes.headers.get('Cache-Control'), 'no-store');
    assert.equal(hitRes.headers.get('X-Steam-Cache'), 'HIT');

    // Verify stale fallback preserves Cache-Control: no-store, X-Steam-Cache: STALE, and stale: true
    mockCache.expireFreshKeys();
    globalThis.fetch = async () => new Response('Steam Error', { status: 500 });
    const staleCtx = makeContext('/games/steam-status');
    const staleRes = await steamStatusGet(staleCtx.context);
    assert.equal(staleRes.status, 200);
    assert.equal(staleRes.headers.get('Cache-Control'), 'no-store');
    assert.equal(staleRes.headers.get('X-Steam-Cache'), 'STALE');
    const staleBody = await staleRes.json();
    assert.equal(staleBody.stale, true);
    assert.equal(staleBody.player.personaname, 'PlayerOne');
});

test('handlers gracefully bypass caching when caches.default is unavailable', async (t) => {
    t.after(restoreGlobals);
    delete globalThis.caches;

    globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('featuredcategories')) {
            return new Response(JSON.stringify({ top_sellers: { items: [] } }), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${u}`);
    };

    const { context, waitUntilPromises } = makeContext('/games/popular');
    const res = await popularGet(context);
    assert.equal(res.status, 200);
    assert.equal(waitUntilPromises.length, 0);
    assert.deepEqual(await res.json(), { results: [], count: 0 });
});
