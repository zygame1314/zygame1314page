import { withEdgeCache } from '../utils.js';

const FRESH_TTL_SECONDS = 600;
const STALE_TTL_SECONDS = 3600;

export function onRequestOptions() {
    return new Response(null, { status: 204 });
}
export async function onRequestGet(context) {
    const gamesPerPage = 5;
    return withEdgeCache(context, {
        freshTtlSeconds: FRESH_TTL_SECONDS,
        staleTtlSeconds: STALE_TTL_SECONDS,
        cacheControl: `public, max-age=${FRESH_TTL_SECONDS}, stale-while-revalidate=${STALE_TTL_SECONDS}`,
        staleCacheControl: 'public, max-age=60',
        contentType: 'application/json',
        label: 'Popular games cache',
        fetcher: async () => {
            const response = await fetch(
                'https://store.steampowered.com/api/featuredcategories?cc=cn&l=schinese'
            );
            if (!response.ok) {
                throw new Error(`Steam API Error: ${response.status}`);
            }
            const data = await response.json();
            const topSellers = data.top_sellers?.items || [];
            const popularGames = topSellers
                .slice(0, gamesPerPage)
                .map(game => ({
                    id: game.id,
                    name: game.name,
                    background_image: game.large_capsule_image,
                    discounted: game.discount_percent > 0,
                    discount_percent: game.discount_percent,
                    original_price: game.original_price,
                    final_price: game.final_price,
                    windows_available: true,
                    mac_available: game.mac_available,
                    linux_available: game.linux_available,
                    controller_support: game.controller_support
                }));
            return {
                results: popularGames,
                count: popularGames.length
            };
        },
        onError: (error) => {
            console.error('Steam API Error:', error);
            return new Response(JSON.stringify({
                error: '获取热门游戏失败',
                message: error.message
            }), {
                status: 500,
                headers: {
                    'Content-Type': 'application/json'
                }
            });
        },
    });
}