import { onRequest as middlewareOnRequest } from './functions/_middleware.js';
import * as authMod from './functions/auth.js';
import * as adminD1ManagerMod from './functions/admin/d1-manager.js';
import * as adminUploadAudioMod from './functions/admin/upload-audio.js';
import * as adminUploadImageMod from './functions/admin/upload-image.js';
import * as articleListMod from './functions/article/list.js';
import * as articleSummarizeMod from './functions/article/summarize.js';
import * as checkScriptsMod from './functions/check/scripts.js';
import * as checkStatusHistoryMod from './functions/check/status-history.js';
import * as commentUploadImageMod from './functions/comment/upload-image.js';
import * as gamesPopularMod from './functions/games/popular.js';
import * as gamesRecentGamesMod from './functions/games/recent-games.js';
import * as gamesSteamStatusMod from './functions/games/steam-status.js';
import * as getdataArticlesMod from './functions/getdata/articles.js';
import * as getdataDonationsMod from './functions/getdata/donations.js';
import * as getdataImportantNoticeMod from './functions/getdata/important-notice.js';
import * as getdataNoticesMod from './functions/getdata/notices.js';
import * as getdataPlaylistMod from './functions/getdata/playlist.js';
import * as getdataProjectsMod from './functions/getdata/projects.js';
import * as getdataTimelineMod from './functions/getdata/timeline.js';
import * as noticeHasVotedMod from './functions/notice/has-voted.js';
import * as noticePollResultsMod from './functions/notice/poll-results.js';
import * as noticeVoteMod from './functions/notice/vote.js';
import * as weatherMod from './functions/weather/weather.js';

const ROUTES = {
  '/auth': authMod,
  '/admin/d1-manager': adminD1ManagerMod,
  '/admin/upload-audio': adminUploadAudioMod,
  '/admin/upload-image': adminUploadImageMod,
  '/article/list': articleListMod,
  '/article/summarize': articleSummarizeMod,
  '/check/scripts': checkScriptsMod,
  '/check/status-history': checkStatusHistoryMod,
  '/comment/upload-image': commentUploadImageMod,
  '/games/popular': gamesPopularMod,
  '/games/recent-games': gamesRecentGamesMod,
  '/games/steam-status': gamesSteamStatusMod,
  '/getdata/articles': getdataArticlesMod,
  '/getdata/donations': getdataDonationsMod,
  '/getdata/important-notice': getdataImportantNoticeMod,
  '/getdata/notices': getdataNoticesMod,
  '/getdata/playlist': getdataPlaylistMod,
  '/getdata/projects': getdataProjectsMod,
  '/getdata/timeline': getdataTimelineMod,
  '/notice/has-voted': noticeHasVotedMod,
  '/notice/poll-results': noticePollResultsMod,
  '/notice/vote': noticeVoteMod,
  '/weather/weather': weatherMod,
};

async function invokePagesModule(mod, context) {
  const method = context.request.method.toUpperCase();
  const methodMap = {
    GET: mod.onRequestGet,
    POST: mod.onRequestPost,
    PUT: mod.onRequestPut,
    DELETE: mod.onRequestDelete,
    PATCH: mod.onRequestPatch,
    HEAD: mod.onRequestHead || mod.onRequestGet,
    OPTIONS: mod.onRequestOptions,
  };
  const handler = methodMap[method] || mod.onRequest;
  if (typeof handler === 'function') {
    return handler(context);
  }
  return context.env.ASSETS.fetch(context.request);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const matchedMod = ROUTES[pathname];

    const context = {
      request,
      env,
      params: {},
      data: {},
      waitUntil: (promise) => ctx.waitUntil(promise),
      passThroughOnException: () => ctx.passThroughOnException(),
      next: async () => {
        if (matchedMod) {
          return invokePagesModule(matchedMod, context);
        }
        return env.ASSETS.fetch(request);
      },
    };

    return middlewareOnRequest(context);
  },
};
