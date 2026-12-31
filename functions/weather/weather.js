import { withEdgeCache } from '../utils.js';

const DEFAULT_LOCATION = { lat: 60.1695, lon: 24.9354, city: '天际省' };
const FRESH_TTL_SECONDS = 600;
const STALE_TTL_SECONDS = 3600;

function roundCoordinate(value) {
    return Number(value).toFixed(1).replace(/^-0\.0$/, '0.0');
}

export function onRequestOptions() {
  return new Response(null, { status: 204 });
}

export async function onRequestGet(context) {
    const cf = context.request.cf || {};
    let lat = cf.latitude;
    let lon = cf.longitude;
    const city = cf.city;
    const hasCoords = lat !== undefined && lat !== null && lat !== ''
        && lon !== undefined && lon !== null && lon !== ''
        && Number.isFinite(Number(lat)) && Number.isFinite(Number(lon));
    const isDefault = !hasCoords;

    if (isDefault) {
        lat = DEFAULT_LOCATION.lat;
        lon = DEFAULT_LOCATION.lon;
    }

    const keyParams = isDefault
        ? { loc: 'default' }
        : { loc: `${roundCoordinate(lat)},${roundCoordinate(lon)}` };

    return withEdgeCache(context, {
        freshTtlSeconds: FRESH_TTL_SECONDS,
        staleTtlSeconds: STALE_TTL_SECONDS,
        keyParams,
        cacheControl: `public, max-age=${FRESH_TTL_SECONDS}, stale-while-revalidate=${STALE_TTL_SECONDS}`,
        staleCacheControl: 'public, max-age=60',
        contentType: 'application/json',
        label: 'Weather cache',
        fetcher: async () => {
            const params = new URLSearchParams({
                lat: lat.toString(),
                lon: lon.toString(),
                appid: context.env.WEATHER_API_KEY,
                units: 'metric',
                lang: 'zh_cn'
            });
            const response = await fetch(
                `https://api.openweathermap.org/data/2.5/weather?${params}`
            );
            if (!response.ok) {
                throw new Error(`天气 API 错误: ${response.status}`);
            }
            const weatherData = await response.json();
            return {
                weather: weatherData,
                location: {
                    city: isDefault ? DEFAULT_LOCATION.city : (city || weatherData.name)
                },
                isDefault
            };
        },
        onError: (error) => {
            console.error('API 错误:', error);
            return new Response(JSON.stringify({
                error: '获取数据失败',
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