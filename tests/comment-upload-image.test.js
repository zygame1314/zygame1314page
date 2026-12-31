import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../worker.js';
import {
    isValidWebP,
    resetRateLimitState,
} from '../functions/comment/upload-image.js';

function createValidWebPBytes(extraPayload = [0x56, 0x50, 0x38, 0x20, 0x04, 0x00, 0x00, 0x00]) {
    // Minimal RIFF....WEBP header followed by optional payload bytes
    const totalLength = 12 + extraPayload.length;
    const bytes = new Uint8Array(totalLength);
    // 'RIFF'
    bytes[0] = 0x52;
    bytes[1] = 0x49;
    bytes[2] = 0x46;
    bytes[3] = 0x46;
    // Chunk size (little-endian: totalLength - 8)
    const chunkSize = totalLength - 8;
    bytes[4] = chunkSize & 0xff;
    bytes[5] = (chunkSize >> 8) & 0xff;
    bytes[6] = (chunkSize >> 16) & 0xff;
    bytes[7] = (chunkSize >> 24) & 0xff;
    // 'WEBP'
    bytes[8] = 0x57;
    bytes[9] = 0x45;
    bytes[10] = 0x42;
    bytes[11] = 0x50;
    bytes.set(extraPayload, 12);
    return bytes;
}

function createMockKV() {
    const store = new Map();
    return {
        store,
        async get(key) {
            return store.has(key) ? store.get(key) : null;
        },
        async put(key, value) {
            store.set(key, String(value));
        },
    };
}

function createMockEnv(overrides = {}) {
    const r2Writes = [];
    const env = {
        R2_BUCKET: {
            async put(key, value, options) {
                r2Writes.push({
                    key,
                    bytes: new Uint8Array(value instanceof ArrayBuffer ? value : await value.arrayBuffer?.() ?? value),
                    options,
                });
            },
        },
        POLL_RESULTS: createMockKV(),
        ASSETS: {
            async fetch() {
                return new Response('Not Found', { status: 404 });
            },
        },
        ...overrides,
    };
    const ctx = {
        waitUntil() {},
        passThroughOnException() {},
    };
    return { env, ctx, r2Writes };
}

function buildUploadRequest({
    bytes = createValidWebPBytes(),
    filename = 'comment.webp',
    mimeType = 'image/webp',
    site = 'blog.zygame1314.com',
    headers = { Origin: 'https://blog.zygame1314.com', 'cf-connecting-ip': '198.51.100.10' },
    url = 'http://127.0.0.1/comment/upload-image',
    includeFile = true,
    includeSite = true,
} = {}) {
    const formData = new FormData();
    if (includeFile) {
        formData.append('file', new File([bytes], filename, { type: mimeType }));
    }
    if (includeSite) {
        formData.append('site', site);
    }
    return new Request(url, {
        method: 'POST',
        headers,
        body: formData,
    });
}

test('isValidWebP validates RIFF/WEBP magic bytes and rejects short or non-WebP buffers', () => {
    assert.equal(isValidWebP(createValidWebPBytes()), true);
    assert.equal(isValidWebP(new Uint8Array(0)), false);
    assert.equal(isValidWebP(new Uint8Array(11)), false);
    assert.equal(isValidWebP(new TextEncoder().encode('INERT_TEST_BYTES')), false);
    // RIFF....WAVE (WAV audio, not WebP)
    const wavBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]);
    assert.equal(isValidWebP(wavBytes), false);
});

test('untrusted origin with traversal site and inert non-WebP bytes is rejected with 403 and zero R2 writes', async () => {
    resetRateLimitState();
    const { env, ctx, r2Writes } = createMockEnv();
    const formData = new FormData();
    formData.append('file', new File(['INERT_TEST_BYTES'], 'marker.webp', { type: 'image/webp' }));
    formData.append('site', '../../test-marker');

    const response = await worker.fetch(
        new Request('http://127.0.0.1/comment/upload-image', {
            method: 'POST',
            headers: { Origin: 'https://untrusted.example.invalid' },
            body: formData,
        }),
        env,
        ctx
    );

    assert.equal(response.status, 403);
    assert.equal(r2Writes.length, 0);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
    assert.equal(response.headers.get('Vary'), 'Origin');
});

test('rejects missing Origin/Referer, untrusted Referer, and insecure http production origin with 403', async () => {
    resetRateLimitState();
    const cases = [
        { name: 'missing Origin and Referer', headers: { 'cf-connecting-ip': '198.51.100.11' } },
        { name: 'untrusted Referer', headers: { Referer: 'https://evil.example/page', 'cf-connecting-ip': '198.51.100.12' } },
        { name: 'null Origin', headers: { Origin: 'null', 'cf-connecting-ip': '198.51.100.13' } },
        { name: 'http on production domain', headers: { Origin: 'http://blog.zygame1314.com', 'cf-connecting-ip': '198.51.100.14' } },
        { name: 'untrusted Origin even when Referer is trusted', headers: { Origin: 'https://evil.example', Referer: 'https://blog.zygame1314.com/article/1', 'cf-connecting-ip': '198.51.100.15' } },
    ];

    for (const tc of cases) {
        const { env, ctx, r2Writes } = createMockEnv();
        const response = await worker.fetch(buildUploadRequest({ headers: tc.headers }), env, ctx);
        assert.equal(response.status, 403, `Expected 403 for ${tc.name}`);
        assert.equal(r2Writes.length, 0, `Expected 0 R2 writes for ${tc.name}`);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), null, `Expected no ACAO for ${tc.name}`);
    }
});

test('rejects path traversal, slash-containing, unknown, or missing site values with 400 and zero R2 writes', async () => {
    resetRateLimitState();
    const badSites = [
        '../../test-marker',
        '../admin',
        'zygame1314.com/evil',
        'zygame1314.com\\evil',
        'evil.example.com',
        '   ',
        '',
    ];

    for (const [idx, site] of badSites.entries()) {
        const { env, ctx, r2Writes } = createMockEnv();
        const req = buildUploadRequest({
            site,
            headers: {
                Origin: 'https://blog.zygame1314.com',
                'cf-connecting-ip': `198.51.100.${20 + idx}`,
            },
        });
        const response = await worker.fetch(req, env, ctx);
        assert.equal(response.status, 400, `Expected 400 for site=${JSON.stringify(site)}`);
        assert.equal(r2Writes.length, 0, `Expected 0 R2 writes for site=${JSON.stringify(site)}`);
    }

    // Missing site field
    const { env, ctx, r2Writes } = createMockEnv();
    const response = await worker.fetch(
        buildUploadRequest({
            includeSite: false,
            headers: { Origin: 'https://blog.zygame1314.com', 'cf-connecting-ip': '198.51.100.39' },
        }),
        env,
        ctx
    );
    assert.equal(response.status, 400);
    assert.equal(r2Writes.length, 0);
});

test('rejects spoofed image/webp MIME types, empty/truncated files, and oversized files with 400 and zero R2 writes', async () => {
    resetRateLimitState();
    const badPayloads = [
        { name: 'inert ASCII bytes', bytes: new TextEncoder().encode('INERT_TEST_BYTES') },
        { name: 'empty 0-byte file', bytes: new Uint8Array(0) },
        { name: 'truncated 11-byte RIFF header', bytes: createValidWebPBytes().slice(0, 11) },
        { name: 'PNG magic bytes spoofed as image/webp', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]) },
        { name: 'oversized > 2 MiB WebP', bytes: createValidWebPBytes(new Uint8Array(2 * 1024 * 1024)) },
    ];

    for (const [idx, tc] of badPayloads.entries()) {
        const { env, ctx, r2Writes } = createMockEnv();
        const response = await worker.fetch(
            buildUploadRequest({
                bytes: tc.bytes,
                mimeType: 'image/webp',
                headers: {
                    Origin: 'https://zygame1314.com',
                    'cf-connecting-ip': `198.51.100.${50 + idx}`,
                },
                site: 'zygame1314.com',
            }),
            env,
            ctx
        );
        assert.equal(response.status, 400, `Expected 400 for ${tc.name}`);
        assert.equal(r2Writes.length, 0, `Expected 0 R2 writes for ${tc.name}`);
    }
});

test('accepts valid WebP upload from allowlisted production sites and echoes exact ACAO header', async () => {
    resetRateLimitState();
    const allowedSites = ['blog.zygame1314.com', 'zygame1314.com', 'www.zygame1314.com'];

    for (const [idx, site] of allowedSites.entries()) {
        const { env, ctx, r2Writes } = createMockEnv();
        const webpBytes = createValidWebPBytes();
        const origin = `https://${site}`;
        const response = await worker.fetch(
            buildUploadRequest({
                bytes: webpBytes,
                site,
                headers: {
                    Origin: origin,
                    'cf-connecting-ip': `198.51.100.${70 + idx}`,
                },
            }),
            env,
            ctx
        );

        assert.equal(response.status, 200, `Expected 200 for ${site}`);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
        assert.equal(response.headers.get('Vary'), 'Origin');

        const body = await response.json();
        assert.equal(body.success, true);
        assert.match(body.url, new RegExp(`^https://bucket\\.zygame1314\\.com/static/comments/${site.replace(/\./g, '\\.')}/\\d+-[a-z0-9]+\\.webp$`));

        assert.equal(r2Writes.length, 1);
        assert.deepEqual(r2Writes[0].bytes, webpBytes);
        assert.equal(r2Writes[0].options.httpMetadata.contentType, 'image/webp');
    }
});

test('OPTIONS /comment/upload-image enforces origin allowlist while other routes retain existing CORS', async () => {
    const { env, ctx } = createMockEnv();

    const untrustedPreflight = await worker.fetch(
        new Request('http://127.0.0.1/comment/upload-image', {
            method: 'OPTIONS',
            headers: { Origin: 'https://untrusted.example.invalid' },
        }),
        env,
        ctx
    );
    assert.equal(untrustedPreflight.status, 403);
    assert.equal(untrustedPreflight.headers.get('Access-Control-Allow-Origin'), null);

    const trustedPreflight = await worker.fetch(
        new Request('http://127.0.0.1/comment/upload-image', {
            method: 'OPTIONS',
            headers: { Origin: 'https://blog.zygame1314.com' },
        }),
        env,
        ctx
    );
    assert.equal(trustedPreflight.status, 204);
    assert.equal(trustedPreflight.headers.get('Access-Control-Allow-Origin'), 'https://blog.zygame1314.com');
    assert.equal(trustedPreflight.headers.get('Vary'), 'Origin');

    const otherRoutePreflight = await worker.fetch(
        new Request('http://127.0.0.1/article/list', {
            method: 'OPTIONS',
            headers: { Origin: 'https://other.example' },
        }),
        env,
        ctx
    );
    assert.equal(otherRoutePreflight.status, 200);
    assert.equal(otherRoutePreflight.headers.get('Access-Control-Allow-Origin'), '*');
});

test('localhost/127.0.0.1 dev origins are rejected by default and allowed only when COMMENT_UPLOAD_ALLOW_DEV_ORIGINS=true', async () => {
    resetRateLimitState();

    // Rejected by default
    {
        const { env, ctx, r2Writes } = createMockEnv();
        const response = await worker.fetch(
            buildUploadRequest({
                site: 'localhost',
                headers: { Origin: 'http://localhost:5173', 'cf-connecting-ip': '198.51.100.80' },
            }),
            env,
            ctx
        );
        assert.equal(response.status, 403);
        assert.equal(r2Writes.length, 0);
    }

    // Allowed when explicitly enabled
    {
        const { env, ctx, r2Writes } = createMockEnv({ COMMENT_UPLOAD_ALLOW_DEV_ORIGINS: 'true' });
        const response = await worker.fetch(
            buildUploadRequest({
                site: 'localhost',
                headers: { Origin: 'http://localhost:5173', 'cf-connecting-ip': '198.51.100.81' },
            }),
            env,
            ctx
        );
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'http://localhost:5173');
        assert.equal(r2Writes.length, 1);
        assert.ok(r2Writes[0].key.startsWith('static/comments/localhost/'));
    }
});

test('enforces per-IP sliding window rate limiting via KV and returns 429 with Retry-After', async () => {
    resetRateLimitState();
    const { env, ctx, r2Writes } = createMockEnv({
        COMMENT_UPLOAD_RATE_LIMIT_MAX: '2',
        COMMENT_UPLOAD_RATE_LIMIT_WINDOW_SECONDS: '60',
    });

    const headers = {
        Origin: 'https://blog.zygame1314.com',
        'cf-connecting-ip': '203.0.113.55',
    };

    const res1 = await worker.fetch(buildUploadRequest({ headers }), env, ctx);
    const res2 = await worker.fetch(buildUploadRequest({ headers }), env, ctx);
    const res3 = await worker.fetch(buildUploadRequest({ headers }), env, ctx);

    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    assert.equal(res3.status, 429);
    assert.ok(Number(res3.headers.get('Retry-After')) >= 1);
    assert.equal(r2Writes.length, 2);

    // Different IP is still allowed
    const resOtherIp = await worker.fetch(
        buildUploadRequest({
            headers: {
                Origin: 'https://blog.zygame1314.com',
                'cf-connecting-ip': '203.0.113.56',
            },
        }),
        env,
        ctx
    );
    assert.equal(resOtherIp.status, 200);
    assert.equal(r2Writes.length, 3);
});

test('supports Cloudflare Rate Limiter binding when configured in env', async () => {
    resetRateLimitState();
    let calls = 0;
    const { env, ctx, r2Writes } = createMockEnv({
        COMMENT_UPLOAD_RATE_LIMITER: {
            async limit({ key }) {
                assert.equal(key, 'comment_upload_rl:203.0.113.99');
                calls += 1;
                return { success: calls <= 1 };
            },
        },
    });

    const headers = {
        Origin: 'https://blog.zygame1314.com',
        'cf-connecting-ip': '203.0.113.99',
    };

    const res1 = await worker.fetch(buildUploadRequest({ headers }), env, ctx);
    const res2 = await worker.fetch(buildUploadRequest({ headers }), env, ctx);

    assert.equal(res1.status, 200);
    assert.equal(res2.status, 429);
    assert.equal(r2Writes.length, 1);
});

test('supports COMMENT_UPLOAD_ALLOWED_SITES override and Referer fallback when Origin is absent', async () => {
    resetRateLimitState();

    // Custom allowlist via env
    {
        const { env, ctx, r2Writes } = createMockEnv({
            COMMENT_UPLOAD_ALLOWED_SITES: 'comments.example.org',
        });

        const allowedRes = await worker.fetch(
            buildUploadRequest({
                site: 'comments.example.org',
                headers: {
                    Origin: 'https://comments.example.org',
                    'cf-connecting-ip': '203.0.113.101',
                },
            }),
            env,
            ctx
        );
        assert.equal(allowedRes.status, 200);
        assert.equal(r2Writes.length, 1);

        const defaultRejectedRes = await worker.fetch(
            buildUploadRequest({
                site: 'blog.zygame1314.com',
                headers: {
                    Origin: 'https://blog.zygame1314.com',
                    'cf-connecting-ip': '203.0.113.102',
                },
            }),
            env,
            ctx
        );
        assert.equal(defaultRejectedRes.status, 403);
        assert.equal(r2Writes.length, 1);
    }

    // Trusted Referer when Origin header is absent
    {
        const { env, ctx, r2Writes } = createMockEnv();
        const refererRes = await worker.fetch(
            buildUploadRequest({
                site: 'blog.zygame1314.com',
                headers: {
                    Referer: 'https://blog.zygame1314.com/article/test-post',
                    'cf-connecting-ip': '203.0.113.103',
                },
            }),
            env,
            ctx
        );
        assert.equal(refererRes.status, 200);
        assert.equal(refererRes.headers.get('Access-Control-Allow-Origin'), null);
        assert.equal(r2Writes.length, 1);
    }
});
