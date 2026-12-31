const a = (s) => new TextEncoder().encode(s);
const b = (s) => btoa(s).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const sign = (p, k) => crypto.subtle.sign('HMAC', k, a(p)).then(s => b(String.fromCharCode(...new Uint8Array(s))));
export async function verifyToken(token, secret) {
    try {
        const [h, p, s] = token.split('.');
        const k = await crypto.subtle.importKey('raw', a(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        if (s !== await sign(`${h}.${p}`, k)) throw new Error('Invalid signature');
        const decoded = JSON.parse(atob(p));
        if (decoded.exp < Math.floor(Date.now() / 1000)) {
            throw new Error('Token has expired');
        }
        return decoded;
    } catch (e) {
        throw new Error(`Invalid token: ${e.message}`);
    }
}
export async function requireAuth(context) {
    const { request, env } = context;
    const authHeader = request.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return new Response(JSON.stringify({ error: '未授权：缺少凭证' }), { status: 401 });
    }
    const token = authHeader.split(' ')[1];
    try {
        const JWT_SECRET = env.JWT_SECRET;
        if (!JWT_SECRET) {
            console.error("JWT_SECRET is not configured in environment variables.");
            return new Response(JSON.stringify({ error: '服务未正确配置' }), { status: 500 });
        }
        await verifyToken(token, JWT_SECRET);
        return null;
    } catch (e) {
        return new Response(JSON.stringify({ error: `认证失败: ${e.message}` }), { status: 401 });
    }
}

export function getEdgeCache() {
    try {
        return typeof caches !== 'undefined' && caches.default ? caches.default : null;
    } catch {
        return null;
    }
}

export function buildEdgeCacheKeys(request, keyParams = null) {
    const base = new URL(request.url);
    base.search = '';
    if (keyParams && typeof keyParams === 'object') {
        for (const [key, value] of Object.entries(keyParams)) {
            if (value !== undefined && value !== null) {
                base.searchParams.set(key, String(value));
            }
        }
    }
    const freshUrl = new URL(base.toString());
    freshUrl.searchParams.set('tier', 'fresh');
    const staleUrl = new URL(base.toString());
    staleUrl.searchParams.set('tier', 'stale');
    return {
        freshKey: new Request(freshUrl.toString()),
        staleKey: new Request(staleUrl.toString()),
    };
}

async function readEdgeCache(cache, key, label) {
    if (!cache) return null;
    try {
        const cached = await cache.match(key);
        return cached ? await cached.json() : null;
    } catch (error) {
        console.error(`${label} read failed:`, error);
        return null;
    }
}

async function writeEdgeCache(cache, key, data, ttlSeconds, label) {
    if (!cache) return;
    try {
        await cache.put(key, new Response(JSON.stringify(data), {
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': `public, max-age=${ttlSeconds}`,
            },
        }));
    } catch (error) {
        console.error(`${label} write failed:`, error);
    }
}

export async function withEdgeCache(context, {
    freshTtlSeconds,
    staleTtlSeconds,
    fetcher,
    keyParams = null,
    cacheControl,
    staleCacheControl,
    cacheHeaderName = 'X-Edge-Cache',
    contentType = 'application/json; charset=utf-8',
    label = 'Edge cache',
    onStale = null,
    onError = null,
}) {
    const resolvedCacheControl = cacheControl ?? `public, max-age=${freshTtlSeconds}, stale-while-revalidate=${staleTtlSeconds}`;
    const resolvedStaleCacheControl = staleCacheControl ?? resolvedCacheControl;

    const buildJsonResponse = (data, status = 200, extraHeaders = {}, cc = resolvedCacheControl) => {
        const headers = {
            'Content-Type': contentType,
            'Cache-Control': cc,
            ...extraHeaders,
        };
        return new Response(JSON.stringify(data), { status, headers });
    };

    const cache = getEdgeCache();
    const { freshKey, staleKey } = buildEdgeCacheKeys(context.request, keyParams);

    const freshData = await readEdgeCache(cache, freshKey, label);
    if (freshData !== null) {
        const hitHeaders = cacheHeaderName ? { [cacheHeaderName]: 'HIT' } : {};
        return buildJsonResponse(freshData, 200, hitHeaders);
    }

    try {
        const data = await fetcher();
        if (cache) {
            const writePromise = Promise.all([
                writeEdgeCache(cache, freshKey, data, freshTtlSeconds, label),
                writeEdgeCache(cache, staleKey, data, staleTtlSeconds, label),
            ]);
            if (typeof context.waitUntil === 'function') {
                context.waitUntil(writePromise);
            } else {
                await writePromise;
            }
        }
        const missHeaders = cacheHeaderName ? { [cacheHeaderName]: 'MISS' } : {};
        return buildJsonResponse(data, 200, missHeaders);
    } catch (error) {
        console.error(`${label} upstream error:`, error);
        const staleData = await readEdgeCache(cache, staleKey, label);
        if (staleData !== null) {
            console.warn(`Serving stale response for ${label} due to upstream failure`);
            const payload = typeof onStale === 'function' ? onStale(staleData) : staleData;
            const staleHeaders = cacheHeaderName ? { [cacheHeaderName]: 'STALE' } : {};
            return buildJsonResponse(payload, 200, staleHeaders, resolvedStaleCacheControl);
        }
        if (typeof onError === 'function') {
            return onError(error);
        }
        return buildJsonResponse({
            error: 'Upstream request failed',
            message: error.message,
        }, 500, {}, 'no-store');
    }
}