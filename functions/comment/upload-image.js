const DEFAULT_ALLOWED_SITES = [
    'blog.zygame1314.com',
    'zygame1314.com',
    'www.zygame1314.com',
    'zygame1314page.pages.dev',
];

const DEV_HOSTS = new Set(['localhost', '127.0.0.1']);
const VALID_HOSTNAME_RE = /^[a-z0-9.-]+$/;
const MAX_UPLOAD_SIZE_BYTES = 2 * 1024 * 1024;
const DEFAULT_RATE_LIMIT_MAX = 10;
const DEFAULT_RATE_LIMIT_WINDOW_SECONDS = 60;

const inMemoryRateLimitStore = new Map();

export function resetRateLimitState() {
    inMemoryRateLimitStore.clear();
}

function isValidHostnameToken(value) {
    if (typeof value !== 'string') return false;
    const normalized = value.trim().toLowerCase();
    if (!normalized || normalized.length > 253) return false;
    if (normalized.includes('..') || normalized.startsWith('.') || normalized.endsWith('.')) {
        return false;
    }
    return VALID_HOSTNAME_RE.test(normalized);
}

export function getAllowedCommentSites(env = {}) {
    const sites = new Set();
    const configured = typeof env?.COMMENT_UPLOAD_ALLOWED_SITES === 'string'
        ? env.COMMENT_UPLOAD_ALLOWED_SITES.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
        : [];

    const sourceList = configured.length > 0 ? configured : DEFAULT_ALLOWED_SITES;
    for (const host of sourceList) {
        if (isValidHostnameToken(host)) {
            sites.add(host);
        }
    }

    if (String(env?.COMMENT_UPLOAD_ALLOW_DEV_ORIGINS).toLowerCase() === 'true') {
        for (const devHost of DEV_HOSTS) {
            sites.add(devHost);
        }
    }

    return sites;
}

function parseTrustedOriginUrl(rawUrl, env = {}) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return null;
    }

    const hostname = parsed.hostname.toLowerCase();
    const allowedSites = getAllowedCommentSites(env);
    if (!allowedSites.has(hostname)) {
        return null;
    }

    const isDevHost = DEV_HOSTS.has(hostname) && String(env?.COMMENT_UPLOAD_ALLOW_DEV_ORIGINS).toLowerCase() === 'true';
    if (isDevHost) {
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null;
        }
    } else {
        if (parsed.protocol !== 'https:' || parsed.port !== '') {
            return null;
        }
    }

    return parsed.origin;
}

export function resolveAllowedCommentOrigin(request, env = {}) {
    const originHeader = request.headers.get('Origin');
    if (originHeader !== null) {
        return parseTrustedOriginUrl(originHeader, env);
    }

    const refererHeader = request.headers.get('Referer');
    if (refererHeader !== null) {
        return parseTrustedOriginUrl(refererHeader, env);
    }

    return null;
}

export function isValidWebP(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 12) {
        return false;
    }
    return (
        bytes[0] === 0x52 && // R
        bytes[1] === 0x49 && // I
        bytes[2] === 0x46 && // F
        bytes[3] === 0x46 && // F
        bytes[8] === 0x57 && // W
        bytes[9] === 0x45 && // E
        bytes[10] === 0x42 && // B
        bytes[11] === 0x50 // P
    );
}

function parsePositiveInt(value, fallback) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getClientIp(request) {
    const cfIp = request.headers.get('cf-connecting-ip')?.trim();
    if (cfIp) return cfIp;
    const forwardedFor = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    if (forwardedFor) return forwardedFor;
    return 'unknown';
}

function checkInMemoryRateLimit(key, maxRequests, windowMs, now) {
    const cutoff = now - windowMs;
    const existing = inMemoryRateLimitStore.get(key) || [];
    const recent = existing.filter((ts) => ts > cutoff);
    if (recent.length >= maxRequests) {
        const retryAfterSeconds = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
        inMemoryRateLimitStore.set(key, recent);
        return { allowed: false, retryAfterSeconds };
    }
    recent.push(now);
    inMemoryRateLimitStore.set(key, recent);
    return { allowed: true, retryAfterSeconds: 0 };
}

async function checkRateLimit(request, env = {}) {
    const clientIp = getClientIp(request);
    const rateLimitKey = `comment_upload_rl:${clientIp}`;

    if (env?.COMMENT_UPLOAD_RATE_LIMITER && typeof env.COMMENT_UPLOAD_RATE_LIMITER.limit === 'function') {
        const outcome = await env.COMMENT_UPLOAD_RATE_LIMITER.limit({ key: rateLimitKey });
        if (!outcome?.success) {
            return { allowed: false, retryAfterSeconds: DEFAULT_RATE_LIMIT_WINDOW_SECONDS };
        }
        return { allowed: true, retryAfterSeconds: 0 };
    }

    const maxRequests = parsePositiveInt(env?.COMMENT_UPLOAD_RATE_LIMIT_MAX, DEFAULT_RATE_LIMIT_MAX);
    const windowSeconds = parsePositiveInt(env?.COMMENT_UPLOAD_RATE_LIMIT_WINDOW_SECONDS, DEFAULT_RATE_LIMIT_WINDOW_SECONDS);
    const windowMs = windowSeconds * 1000;
    const now = Date.now();
    const kv = env?.COMMENT_UPLOAD_KV || env?.POLL_RESULTS;

    if (kv && typeof kv.get === 'function' && typeof kv.put === 'function') {
        try {
            const raw = await kv.get(rateLimitKey);
            let timestamps = [];
            if (raw) {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    timestamps = parsed.filter((ts) => typeof ts === 'number' && ts > now - windowMs);
                }
            }
            if (timestamps.length >= maxRequests) {
                const retryAfterSeconds = Math.max(1, Math.ceil((timestamps[0] + windowMs - now) / 1000));
                return { allowed: false, retryAfterSeconds };
            }
            timestamps.push(now);
            await kv.put(rateLimitKey, JSON.stringify(timestamps), {
                expirationTtl: Math.max(60, windowSeconds),
            });
            return { allowed: true, retryAfterSeconds: 0 };
        } catch (err) {
            console.error('评论图片上传限流 KV 读取失败，回退至内存限流:', err);
        }
    }

    return checkInMemoryRateLimit(rateLimitKey, maxRequests, windowMs, now);
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            'Content-Type': 'application/json',
            ...extraHeaders,
        },
    });
}

export function onRequestOptions(context) {
    const request = context?.request;
    const env = context?.env || {};
    if (!request) {
        return new Response(null, { status: 403 });
    }
    const allowedOrigin = resolveAllowedCommentOrigin(request, env);
    if (!allowedOrigin) {
        return new Response(null, {
            status: 403,
            headers: { Vary: 'Origin' },
        });
    }
    return new Response(null, {
        status: 204,
        headers: {
            'Access-Control-Allow-Origin': allowedOrigin,
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-last-request-time',
            Vary: 'Origin',
        },
    });
}

export async function onRequestPost(context) {
    try {
        const { request, env } = context;

        const allowedOrigin = resolveAllowedCommentOrigin(request, env);
        if (!allowedOrigin) {
            return jsonResponse(
                {
                    success: false,
                    error: '未授权的请求来源',
                },
                403,
                { Vary: 'Origin' }
            );
        }

        const rateLimit = await checkRateLimit(request, env);
        if (!rateLimit.allowed) {
            return jsonResponse(
                {
                    success: false,
                    error: '上传过于频繁，请稍后再试',
                },
                429,
                {
                    'Retry-After': String(rateLimit.retryAfterSeconds),
                    Vary: 'Origin',
                }
            );
        }

        if (!env.R2_BUCKET) {
            throw new Error('未配置 R2 存储桶');
        }

        const formData = await request.formData();
        const file = formData.get('file');
        const rawSite = formData.get('site');

        if (!file || !(file instanceof File)) {
            throw new Error('未找到有效的图片文件');
        }

        if (!rawSite || typeof rawSite !== 'string') {
            throw new Error('未提供有效的网站标识 (site)');
        }

        const normalizedSite = rawSite.trim().toLowerCase();
        const allowedSites = getAllowedCommentSites(env);
        if (!isValidHostnameToken(normalizedSite) || !allowedSites.has(normalizedSite)) {
            throw new Error('不支持的网站标识 (site)');
        }

        if (!file.type.startsWith('image/')) {
            throw new Error('仅支持图片文件上传');
        }

        if (file.type !== 'image/webp') {
            throw new Error('上传的图片必须是WebP格式');
        }

        if (file.size > MAX_UPLOAD_SIZE_BYTES) {
            throw new Error('图片文件大小不能超过2MB');
        }

        const arrayBuffer = await file.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);

        if (bytes.byteLength > MAX_UPLOAD_SIZE_BYTES) {
            throw new Error('图片文件大小不能超过2MB');
        }

        if (!isValidWebP(bytes)) {
            throw new Error('上传的图片文件不是有效的WebP格式');
        }

        const timestamp = Date.now();
        const randomString = Math.random().toString(36).substring(2, 8);
        const r2ObjectKey = `static/comments/${normalizedSite}/${timestamp}-${randomString}.webp`;

        await env.R2_BUCKET.put(r2ObjectKey, arrayBuffer, {
            httpMetadata: {
                contentType: 'image/webp',
            },
        });

        const imageUrl = `https://bucket.zygame1314.com/${r2ObjectKey}`;
        return jsonResponse(
            {
                success: true,
                url: imageUrl,
            },
            200,
            { Vary: 'Origin' }
        );
    } catch (error) {
        console.error('上传图片错误:', error);
        return jsonResponse(
            {
                success: false,
                error: error.message || '上传失败',
            },
            400,
            { Vary: 'Origin' }
        );
    }
}
