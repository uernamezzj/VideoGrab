/* VideoGrab 后台：资源嗅探 + 任务调度。重活（HLS/DASH 下载合并）交给 offscreen 页面。 */
importScripts('lib/parsers.js');
const S = chrome.storage.session;
const OFFSCREEN_URL = 'offscreen.html';

// ---------- 串行化存储写入，避免并发覆盖 ----------
let chain = Promise.resolve();
function mutate(fn) {
  const p = chain.then(fn);
  chain = p.catch((e) => console.error('[VG]', e));
  return p;
}

// ---------- 资源分类（视频 / 音频 / HLS / DASH / 字幕） ----------
const SKIP_EXT = /\.(ts|jpg|jpeg|png|gif|webp|svg|ico|css|js|json|html|woff2?|ttf|key)$/i;
const SUB_EXT = /\.(vtt|srt|ass|ssa|ttml|sbv)$/i;
const SUB_CT = /^(text\/vtt|application\/x-subrip|application\/ttml\+xml|text\/srt)$/i;
const SEG_EXT = /\.(m4s|cmfv|cmfa)$/i; // B站等站点的独立音/视频流就是单个 .m4s 文件，必须记录
const AUDIO_HINT = /(?:[-_]302\d\d\.m4s|30280|30232|30216|30250|30251|audio)/i; // B站全系 302xx 音频流等
const BILI_Q = { '30120': '4K', '30116': '1080P60', '30112': '1080P+', '30080': '1080P', '100026': '1080P', '30064': '720P', '100024': '720P', '30032': '480P', '100023': '480P', '30016': '360P', '100022': '360P' };
const FILE_EXT = /\.(mp4|m4v|webm|mkv|mov|flv|f4v|3gp|avi|wmv|mp3|m4a|aac|ogg|opus|wav|flac)$/i;
const CT_EXT = {
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/x-flv': 'flv', 'video/quicktime': 'mov',
  'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg',
  'audio/webm': 'weba', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/flac': 'flac',
};
const SKIP_HOST = /(^|\.)googlevideo\.com$/i;
const JUNK_MEDIA_HOST = /(?:byteeffecttos\.com|effectcdn|douyinpic\.com)/i;
const FEED_SITE_HOST = /(?:^|\.)(?:douyin|tiktok|instagram)\.com$/i;
const FEED_RAW_CDN = /(?:douyinvod\.com|douyinstatic\.com|tiktokcdn|bytevcloudapi|zjcdn\.com|cdninstagram\.com|fbcdn\.net)/i;
const YT_ITAG = {
  '18': '360P MP4(含音)', '22': '720P MP4(含音)',
  '160': '144P H264', '133': '240P H264', '134': '360P H264', '135': '480P H264', '136': '720P H264', '137': '1080P H264', '298': '720P60 H264', '299': '1080P60 H264',
  '278': '144P VP9', '242': '240P VP9', '243': '360P VP9', '244': '480P VP9', '247': '720P VP9', '248': '1080P VP9', '302': '720P60 VP9', '303': '1080P60 VP9', '271': '1440P VP9', '308': '1440P60 VP9', '313': '4K VP9', '315': '4K60 VP9',
  '394': '144P AV1', '395': '240P AV1', '396': '360P AV1', '397': '480P AV1', '398': '720P AV1', '399': '1080P AV1', '400': '1440P AV1', '401': '4K AV1',
  '139': '48k AAC', '140': '128k AAC', '141': '256k AAC', '249': '50k Opus', '250': '70k Opus', '251': '160k Opus',
};

function classify(url, ct, size, reqType) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  if (JUNK_MEDIA_HOST.test(u.hostname)) return null; // 过滤抖音特效/贴纸/礼物等碎片动画 MP4
  const path = u.pathname.toLowerCase();
  // 全网字幕自动捕获（VTT / SRT / ASS / TTML / B站 aisubtitle / YouTube timedtext）
  const subExtM = SUB_EXT.exec(path);
  const isBiliSub = /aisubtitle\.hdslb\.com$/i.test(u.hostname);
  const isYtTimedText = /(^|\.)youtube\.com$/i.test(u.hostname) && path.endsWith('/api/timedtext');
  if (subExtM || SUB_CT.test(ct) || isBiliSub || isYtTimedText) {
    const rawExt = subExtM ? subExtM[1].toLowerCase() : (isBiliSub ? 'json' : 'vtt');
    const lang = u.searchParams.get('lang') || u.searchParams.get('tlang') || '';
    return {
      kind: 'subtitle',
      ext: (rawExt === 'ass' || rawExt === 'ssa') ? rawExt : 'srt',
      rawExt,
      mediaType: 'subtitle',
      lang,
      label: isYtTimedText ? `字幕 (${lang || 'YT'})` : isBiliSub ? 'B站字幕' : `字幕 (${rawExt.toUpperCase()})`,
    };
  }
  // YouTube：暂时放开识别与下载（用于多清晰度识别/下载实测）
  if (SKIP_HOST.test(u.hostname)) {
    const itag = u.searchParams.get('itag');
    if (!itag) return null;
    const mime = (u.searchParams.get('mime') || ct || '').toLowerCase();
    const clen = parseInt(u.searchParams.get('clen') || '0') || size;
    const vid = u.searchParams.get('id') || u.searchParams.get('ei') || '';
    const isAudio = mime.startsWith('audio');
    const isWebm = mime.includes('webm');
    const ext = isAudio ? (isWebm ? 'weba' : 'm4a') : (isWebm ? 'webm' : 'mp4');
    ['range', 'rn', 'rbuf', 'sq', 'cmsv', 'ump', 'srfvp', 'alr'].forEach((k) => u.searchParams.delete(k));
    return {
      kind: 'file', ext, size: clen,
      mediaType: (itag === '18' || itag === '22') ? '' : (isAudio ? 'audio' : 'video'),
      suffix: isAudio ? '.audio' : '.video',
      label: YT_ITAG[itag] || `itag-${itag}`,
      dedupKey: `yt|${vid}|${itag}`,
      url: u.href,
    };
  }
  // 独立 m4s 流：尽量全量记录，仅过滤极小探针包
  if (SEG_EXT.test(path)) {
    const audio = ct.startsWith('audio/') || AUDIO_HINT.test(path);
    if (size && size < (audio ? 30 : 100) * 1024) return null;
    const qm = /[-_](30120|30116|30112|30080|30064|30032|30016|100026|100024|100023|100022)\.m4s/.exec(path);
    return { kind: 'file', ext: audio ? 'm4a' : 'mp4', mediaType: audio ? 'audio' : 'video', suffix: audio ? '.audio' : '.video', label: qm ? BILI_Q[qm[1]] : '' };
  }
  if (/\.m3u8$/.test(path) || ct.includes('mpegurl') || ct.includes('m3u8')) return { kind: 'hls', ext: 'mp4' };
  if (/\.mpd$/.test(path) || ct === 'application/dash+xml') return { kind: 'dash', ext: 'mp4' };
  if (SKIP_EXT.test(path) || ct === 'video/mp2t') return null;
  const m = FILE_EXT.exec(path);
  const isMediaCt = ct.startsWith('video/') || ct.startsWith('audio/');
  // 覆盖抖音/小红书/微博等无后缀且 Content-Type 为 octet-stream 的 <video>/<audio> 请求
  const isMediaReq = reqType === 'media' && (!ct || ct === 'application/octet-stream' || ct === 'binary/octet-stream');
  if (!m && !isMediaCt && !isMediaReq) return null;
  if (size && size < 50 * 1024) return null; // 仅过滤极小探针
  const ext = m ? m[1].toLowerCase() : CT_EXT[ct] || 'mp4';
  const isAud = ct.startsWith('audio/') || /^(mp3|m4a|aac|ogg|opus|wav|flac|weba)$/.test(ext);
  return { kind: 'file', ext, mediaType: isAud ? 'audio' : '' };
}

function hdr(list) {
  const o = {};
  for (const h of list || []) o[h.name.toLowerCase()] = h.value;
  return o;
}

async function getItems(tabId) {
  const k = 't' + tabId;
  return (await S.get(k))[k] || [];
}

async function addItem(tabId, item) {
  return mutate(async () => {
    const k = 't' + tabId;
    const items = (await S.get(k))[k] || [];
    const key = item.url.split('#')[0];
    if (item.isActive) {
      for (const x of items) if (x.isActive) x.isActive = false;
    }
    const old = items.find((i) => i.url === key || (item.dedupKey && i.dedupKey === item.dedupKey));
    if (old) {
      let changed = false;
      if (item.size && item.size > (old.size || 0)) { old.size = item.size; changed = true; }
      if (item.url && item.url !== old.url && item.dedupKey) { old.url = item.url; changed = true; }
      for (const f of ['thumb', 'author', 'label', 'dur', 'qualityTag', 'awemeId', 'vidKey']) {
        if (item[f] && !old[f]) { old[f] = item[f]; changed = true; }
      }
      if (item.isActive) { old.isActive = true; old.time = Date.now(); changed = true; }
      if (changed) await S.set({ [k]: items });
      return;
    }
    item.url = key;
    items.push(item);
    // 抖音/TikTok 信息流页控制保留最新 60 条（始终保留当前播放项），避免无限滚出几百条
    const isFeed = item.source === 'douyin' || item.source === 'tiktok';
    const maxCap = isFeed ? 60 : 300;
    if (items.length > maxCap) {
      const dropIdx = items.findIndex((x) => !x.isActive);
      if (dropIdx >= 0) items.splice(dropIdx, 1);
      else items.splice(0, items.length - maxCap);
    }
    await S.set({ [k]: items });
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#2563eb' }).catch(() => {});
    chrome.action.setBadgeText({ tabId, text: String(items.length) }).catch(() => {});
  });
}

chrome.webRequest.onResponseStarted.addListener(
  (d) => {
    if (d.tabId < 0 || d.statusCode >= 400) return;
    if (d.type === 'image' || d.type === 'stylesheet' || d.type === 'script' || d.type === 'font') return;
    const h = hdr(d.responseHeaders);
    const ct = (h['content-type'] || '').toLowerCase().split(';')[0].trim();
    let size = parseInt(h['content-length'] || '0') || 0;
    const cr = /\/(\d+)$/.exec(h['content-range'] || '');
    if (cr) size = +cr[1];
    const c = classify(d.url, ct, size, d.type);
    if (!c) return;
    chrome.tabs.get(d.tabId).then((tab) => {
      // 抖音/TikTok 页面已有专用适配器提供带封面/标题/去重的高质量条目，跳过底层无标题预加载碎片
      if (tab && tab.url && c.kind !== 'subtitle') {
        try {
          const tabHost = new URL(tab.url).hostname;
          const reqHost = new URL(d.url).hostname;
          if (FEED_SITE_HOST.test(tabHost) && (FEED_RAW_CDN.test(reqHost) || size < 400 * 1024)) return;
        } catch {}
      }
      addItem(d.tabId, { url: c.url || d.url, kind: c.kind, ext: c.ext, rawExt: c.rawExt || '', lang: c.lang || '', size: c.size || size, ct, suffix: c.suffix || '', mediaType: c.mediaType || '', label: c.label || '', dedupKey: c.dedupKey || '', unsupported: c.unsupported || '', pageUrl: tab.url || '', pageTitle: tab.title || '', time: Date.now() });
    }).catch(() => {});
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

// 计算页面核心身份：仅在真正切换页面/视频时才清空列表，防止 B站/抖音/IG 的 replaceState 改参数（如 ?vd_source=）把已嗅探的视频误清空！
const tabPageKey = new Map();
function pageIdentity(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    if (/(^|\.)youtube\.com$/.test(h)) {
      const v = u.searchParams.get('v');
      if (v) return `${u.origin}${u.pathname}?v=${v}`;
    }
    if (/(^|\.)bilibili\.com$/.test(h)) {
      const p = u.searchParams.get('p');
      return `${u.origin}${u.pathname.replace(/\/+$/, '')}${p ? '?p=' + p : ''}`;
    }
    // Instagram Reels / 抖音信息流在同一页面内上下滑切换视频，不清空已收集列表，靠“当前播放”自动置顶
    if (/(^|\.)(instagram|douyin|tiktok)\.com$/.test(h)) {
      return `${u.origin}/${u.pathname.split('/')[1] || ''}`;
    }
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch { return rawUrl || ''; }
}

// 页面导航后仅当核心页面/视频切换时清空该标签的资源（含 YouTube SPA 切视频）
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.url) {
    const nextKey = pageIdentity(info.url);
    const prevKey = tabPageKey.get(tabId);
    if (prevKey && prevKey !== nextKey) {
      S.remove(['t' + tabId, 'yt_' + tabId, 'yts_' + tabId]);
      chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
    }
    tabPageKey.set(tabId, nextKey);
  }
  const u = info.url || (info.status === 'complete' && tab && tab.url);
  if (u && extractYtId(u)) {
    resolveYouTube(tabId, u, (tab && tab.title) || '').catch(() => {});
  }
});
chrome.tabs.onRemoved.addListener((tabId) => { tabPageKey.delete(tabId); S.remove(['t' + tabId, 'yt_' + tabId, 'yts_' + tabId]); });

// ---------- 任务 ----------
async function getTasks() {
  return (await S.get('tasks')).tasks || {};
}
function patchTask(id, patch) {
  return mutate(async () => {
    const tasks = await getTasks();
    if (!tasks[id]) return null;
    Object.assign(tasks[id], typeof patch === 'function' ? patch(tasks[id]) : patch);
    await S.set({ tasks });
    return tasks[id];
  });
}

function cleanName(s, fallback) {
  s = String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  return (s || fallback || 'video').slice(0, 80);
}

async function getPrefs() {
  const p = (await chrome.storage.local.get('prefs')).prefs || {};
  return { quality: 'best', concurrency: 8, ...p };
}

async function setRules(task, hosts) {
  if (!hosts.length) return;
  const headers = [];
  if (task.ua) {
    headers.push({ header: 'User-Agent', operation: 'set', value: task.ua });
    if (task.webHeaders) {
      headers.push({ header: 'Origin', operation: 'set', value: 'https://www.youtube.com' });
      headers.push({ header: 'Referer', operation: 'set', value: 'https://www.youtube.com/' });
    } else {
      headers.push({ header: 'Origin', operation: 'remove' });
      headers.push({ header: 'Referer', operation: 'remove' });
    }
  } else if (task.pageUrl) {
    let origin = null;
    try { origin = new URL(task.pageUrl).origin; } catch {}
    headers.push({ header: 'Referer', operation: 'set', value: task.pageUrl });
    if (origin) headers.push({ header: 'Origin', operation: 'set', value: origin });
  }
  if (!headers.length) return;
  const rid = task.rule;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [rid, rid + 1],
    addRules: [
      { id: rid, priority: 2, action: { type: 'modifyHeaders', requestHeaders: headers },
        condition: { requestDomains: hosts, initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest', 'other', 'media'] } },
      { id: rid + 1, priority: 1, action: { type: 'modifyHeaders', requestHeaders: headers },
        condition: { requestDomains: hosts, resourceTypes: ['other'] } },
    ],
  });
}

function randCpn(len = 16) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function extractNFromUrl(url) {
  try {
    const u = new URL(url);
    const qn = u.searchParams.get('n');
    if (qn) return qn;
    const m = /\/n\/([^/?#]+)/.exec(u.pathname);
    return m ? decodeURIComponent(m[1]) : '';
  } catch { return ''; }
}

function applyNAndPot(url, nMap, pot, cpn, isHls = false) {
  let out = url;
  const oldN = extractNFromUrl(out);
  const newN = oldN && nMap && nMap[oldN];
  try {
    const u = new URL(out);
    if (newN && newN !== oldN) {
      if (u.searchParams.has('n')) u.searchParams.set('n', newN);
      else u.pathname = u.pathname.replace(/\/n\/[^/]+/, '/n/' + encodeURIComponent(newN));
    }
    if (isHls) {
      if (pot && !/\/pot\/[^/]+/.test(u.pathname)) u.pathname = u.pathname.replace(/\/$/, '') + '/pot/' + pot;
    } else {
      if (pot) u.searchParams.set('pot', pot);
      if (cpn && !u.searchParams.has('cpn')) u.searchParams.set('cpn', cpn);
    }
    out = u.toString();
  } catch {}
  return out;
}

async function decipherYtNs(tabId, urls) {
  const nSet = new Set();
  for (const u of urls) {
    const n = extractNFromUrl(u);
    if (n) nSet.add(n);
  }
  if (!nSet.size) return {};
  const list = [...nSet];
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [list],
      func: async (nValues) => {
        if (window.__vgYt && window.__vgYt.decipherNList) {
          return await window.__vgYt.decipherNList(nValues);
        }
        // 兜底：页面在重载扩展前打开，直接原地定位 _yt_player 构造器解密 n
        let ctor = null;
        try {
          const baseEl = document.querySelector('script[src$="base.js"]');
          if (baseEl && baseEl.src) {
            const js = await (await fetch(baseEl.src)).text();
            const m = js.match(/new g\.([A-Za-z0-9_$]+)\([a-zA-Z],!0\)\)\.get\("n"\)/);
            if (m && window._yt_player && window._yt_player[m[1]]) ctor = window._yt_player[m[1]];
          }
        } catch {}
        if (!ctor) return {};
        const map = {};
        for (const rawN of nValues) {
          try {
            const inst = new ctor('https://rr1.googlevideo.com/videoplayback?expire=1799999999&n=' + encodeURIComponent(rawN), true);
            let out = inst && inst.get ? inst.get('n') : null;
            if (out === rawN && inst) {
              const skip = new Set(['constructor', 'clone', 'set', 'get', 'toString']);
              for (const k of Object.getOwnPropertyNames(Object.getPrototypeOf(inst))) {
                if (!skip.has(k) && typeof inst[k] === 'function') { try { inst[k](); } catch {} }
              }
              out = inst.get('n');
            }
            if (out && out !== rawN) map[rawN] = out;
          } catch {}
        }
        return map;
      },
    });
    return (res && res[0] && res[0].result) || {};
  } catch { return {}; }
}

// 探活 YouTube 直链：自动测试已解 n + 候选 PO Token + 请求头组合，必须头+尾均 200/206 才放行（拦截仅头部 206、中尾部 403 的伪活客户端）
async function probeYtDirect(sample, cli, ytRuleId, nMap, potCandidates, cpn) {
  const rawUrl = sample.url;
  const sz = parseInt(sample.contentLength || '0') || 0;
  // 仅 WEBPO 客户端才附加 WebPO Token，VISIONOS/IOS 不附带 pot 参数
  const pots = cli.webpo ? [...new Set([...(potCandidates || []), ''])] : [''];
  const hdrModes = cli.useAuth
    ? [{ webHeaders: true, omitCreds: false }, { webHeaders: false, omitCreds: true }]
    : [{ webHeaders: false, omitCreds: true }, { webHeaders: true, omitCreds: false }];

  for (const a of hdrModes) {
    try {
      const reqHeaders = [{ header: 'User-Agent', operation: 'set', value: cli.ua }];
      if (a.webHeaders) {
        reqHeaders.push({ header: 'Origin', operation: 'set', value: 'https://www.youtube.com' });
        reqHeaders.push({ header: 'Referer', operation: 'set', value: 'https://www.youtube.com/' });
      } else {
        reqHeaders.push({ header: 'Origin', operation: 'remove' });
        reqHeaders.push({ header: 'Referer', operation: 'remove' });
      }
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ytRuleId],
        addRules: [{
          id: ytRuleId, priority: 3,
          action: { type: 'modifyHeaders', requestHeaders: reqHeaders },
          condition: { urlFilter: '||googlevideo.com/', initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest', 'other'] },
        }],
      });
      const creds = a.omitCreds ? 'omit' : 'include';
      for (const pot of pots) {
        const testUrl = applyNAndPot(rawUrl, nMap, pot, cpn, false);
        const rHead = await fetch(testUrl, { credentials: creds, headers: { Range: 'bytes=0-1023' } });
        await rHead.body?.cancel?.().catch(() => {});
        if (rHead.status !== 200 && rHead.status !== 206) continue;
        // 关键：同步探测末尾 1KB，彻底过滤中后段 403（如 ANDROID_VR）
        if (sz > 4096) {
          const rTail = await fetch(testUrl, { credentials: creds, headers: { Range: `bytes=${sz - 1024}-${sz - 1}` } });
          await rTail.body?.cancel?.().catch(() => {});
          if (rTail.status !== 200 && rTail.status !== 206) continue;
        }
        chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ytRuleId] }).catch(() => {});
        return { ok: true, pot, webHeaders: a.webHeaders, omitCreds: a.omitCreds };
      }
    } catch {}
  }
  chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ytRuleId] }).catch(() => {});
  return { ok: false };
}

// ---------- YouTube 全模式多清晰度聚合解析（VISIONOS 首选 + IOS 4K HLS + BotGuard PO Token + _yt_player 解密 n） ----------
const YT_BASE_CLIENTS = {
  VISIONOS: {
    name: 'VISIONOS', webpo: false, clientId: '101',
    client: { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471', hl: 'zh-CN', gl: 'US' },
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
  },
  IOS: {
    name: 'IOS', webpo: false, clientId: '5',
    client: { clientName: 'IOS', clientVersion: '21.26.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22B83', hl: 'zh-CN', gl: 'US' },
    ua: 'com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
  },
  WEB_CREATOR: {
    name: 'WEB_CREATOR', webpo: true, requireAuth: true, clientId: '62',
    client: { clientName: 'WEB_CREATOR', clientVersion: '1.20260708.06.00', screenWidthPoints: 3840, screenHeightPoints: 2160, hl: 'zh-CN', gl: 'US' },
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
  WEB_SAFARI_18: {
    name: 'WEB_SAFARI_18', webpo: true, clientId: '1',
    client: { clientName: 'WEB', clientVersion: '2.20260708.00.00', screenWidthPoints: 3840, screenHeightPoints: 2160, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15,gzip(gfe)', hl: 'zh-CN', gl: 'US' },
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15,gzip(gfe)',
  },
  WEB_SAFARI: {
    name: 'WEB_SAFARI', webpo: true, clientId: '1',
    client: { clientName: 'WEB', clientVersion: '2.20260708.00.00', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.5 Safari/605.1.15,gzip(gfe)', hl: 'zh-CN', gl: 'US' },
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.5 Safari/605.1.15,gzip(gfe)',
  },
  MWEB: {
    name: 'MWEB', webpo: true, clientId: '2',
    client: { clientName: 'MWEB', clientVersion: '2.20260708.05.00', userAgent: 'Mozilla/5.0 (iPad; CPU OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1,gzip(gfe)', hl: 'zh-CN', gl: 'US' },
    ua: 'Mozilla/5.0 (iPad; CPU OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1,gzip(gfe)',
  },
  TV_DOWNGRADED: {
    name: 'TV_DOWNGRADED', webpo: true, requireAuth: true, clientId: '7',
    client: { clientName: 'TVHTML5', clientVersion: '5.20260707', screenWidthPoints: 3840, screenHeightPoints: 2160, userAgent: 'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version', hl: 'zh-CN', gl: 'US' },
    ua: 'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version',
  },
};

function buildYtClientQueue(hasAuth) {
  if (hasAuth) {
    return [
      { ...YT_BASE_CLIENTS.VISIONOS, useAuth: true },
      { ...YT_BASE_CLIENTS.VISIONOS, useAuth: false },
      { ...YT_BASE_CLIENTS.IOS, useAuth: true },
      { ...YT_BASE_CLIENTS.IOS, useAuth: false },
      { ...YT_BASE_CLIENTS.WEB_CREATOR, useAuth: true },
      { ...YT_BASE_CLIENTS.WEB_SAFARI_18, useAuth: true },
      { ...YT_BASE_CLIENTS.WEB_SAFARI, useAuth: true },
      { ...YT_BASE_CLIENTS.MWEB, useAuth: true },
      { ...YT_BASE_CLIENTS.TV_DOWNGRADED, useAuth: true },
    ];
  }
  return [
    { ...YT_BASE_CLIENTS.VISIONOS, useAuth: false },
    { ...YT_BASE_CLIENTS.IOS, useAuth: false },
    { ...YT_BASE_CLIENTS.WEB_SAFARI_18, useAuth: false },
    { ...YT_BASE_CLIENTS.MWEB, useAuth: false },
  ];
}

async function sha1Hex(str) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

function parseDataSyncId(raw) {
  if (!raw) return { delegated: '', userSession: '' };
  const parts = String(raw).split('||');
  return parts[1] ? { delegated: parts[0], userSession: parts[1] } : { delegated: '', userSession: parts[0] };
}

async function readYtPageMeta(tabId, vid) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [vid],
      func: async (videoId) => {
        const g = (k) => (window.ytcfg && typeof window.ytcfg.get === 'function' ? window.ytcfg.get(k) : null);
        const p = document.getElementById('movie_player');
        const pr = (p && p.getPlayerResponse && p.getPlayerResponse()) || window.ytInitialPlayerResponse;
        const visitorData = g('VISITOR_DATA') || '';
        const datasyncId = g('DATASYNC_ID') || '';
        const delegatedId = g('DELEGATED_SESSION_ID') || '';
        const userSessionId = g('USER_SESSION_ID') || '';
        let bindToVideoId = false;
        try {
          const cfgs = g('WEB_PLAYER_CONTEXT_CONFIGS') || {};
          for (const v of Object.values(cfgs)) {
            if (v && v.serializedExperimentFlags && v.serializedExperimentFlags.includes('html5_generate_content_po_token=true')) {
              bindToVideoId = true; break;
            }
          }
        } catch {}

        // 铸造正版 BotGuard PO Token（支持多绑定候选，探活自动选通）
        let hasHook = !!window.__vgYt, minterReady = false, potUser = '', potDatasync = '', potVid = '', potVis = '';
        if (window.__vgYt) {
          minterReady = await window.__vgYt.waitMinter(2800);
          if (minterReady) {
            const dsParts = datasyncId ? String(datasyncId).split('||') : [];
            const uid = userSessionId || (dsParts[1] || dsParts[0] || '');
            if (uid) potUser = await window.__vgYt.mint(uid);
            if (datasyncId && datasyncId !== uid) potDatasync = await window.__vgYt.mint(datasyncId);
            if (videoId) potVid = await window.__vgYt.mint(videoId);
            let visBind = visitorData;
            try {
              const dec = atob(decodeURIComponent(visitorData.replace(/\+/g, ' '))).slice(2, 13);
              if (/^[A-Za-z0-9_-]{11}$/.test(dec)) visBind = dec;
            } catch {}
            if (visBind) potVis = await window.__vgYt.mint(visBind);
          }
        }
        const pageCaps = (pr && pr.captions && pr.captions.playerCaptionsTracklistRenderer && pr.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
        const captionTracks = pageCaps.filter((t) => t && t.baseUrl).map((t) => ({
          baseUrl: t.baseUrl,
          languageCode: t.languageCode || 'sub',
          kind: t.kind || '',
          name: (t.name && (t.name.simpleText || (t.name.runs && t.name.runs.map((r) => r.text).join('')))) || t.languageCode || '',
        }));
        return {
          visitorData,
          sessionIndex: g('SESSION_INDEX') != null ? String(g('SESSION_INDEX')) : '0',
          datasyncId, delegatedId, userSessionId,
          sts: g('STS') || null,
          loggedIn: !!g('LOGGED_IN'),
          title: (pr && pr.videoDetails && pr.videoDetails.title) || '',
          bindToVideoId, hasHook, minterReady,
          potUser, potDatasync, potVid, potVis,
          captionTracks,
        };
      },
    });
    return (res && res[0] && res[0].result) || {};
  } catch { return {}; }
}

async function buildYtAuth(origin, meta) {
  try {
    const list = await chrome.cookies.getAll({ url: origin });
    const map = {};
    for (const c of list) map[c.name] = c.value;
    const sapisid = map.SAPISID || map['__Secure-3PAPISID'];
    const p1 = map['__Secure-1PAPISID'];
    const p3 = map['__Secure-3PAPISID'];
    if (!map.LOGIN_INFO || (!sapisid && !p1 && !p3)) return null;
    const ts = Math.floor(Date.now() / 1000);
    const parsed = parseDataSyncId(meta.datasyncId);
    const uid = meta.userSessionId || parsed.userSession || '';
    const pageId = meta.delegatedId || parsed.delegated || '';
    const parts = [];
    for (const [scheme, sid] of [['SAPISIDHASH', sapisid], ['SAPISID1PHASH', p1], ['SAPISID3PHASH', p3]]) {
      if (!sid) continue;
      const raw = uid ? `${uid} ${ts} ${sid} ${origin}` : `${ts} ${sid} ${origin}`;
      const hash = await sha1Hex(raw);
      parts.push(uid ? `${scheme} ${ts}_${hash}_u` : `${scheme} ${ts}_${hash}`);
    }
    if (!parts.length) return null;
    return {
      authorization: parts.join(' '),
      authUser: meta.sessionIndex || '0',
      pageId,
    };
  } catch { return null; }
}

function extractYtId(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)(youtube\.com|youtu\.be)$/i.test(u.hostname)) return null;
    if (u.hostname.endsWith('youtu.be')) return u.pathname.slice(1).split('/')[0] || null;
    if (u.pathname === '/watch') return u.searchParams.get('v');
    const m = /^\/(shorts|embed|live)\/([^/?#]+)/.exec(u.pathname);
    return m ? m[2] : null;
  } catch { return null; }
}

function codecShort(mime) {
  const m = /codecs="([^"]+)"/i.exec(mime || '');
  const c = (m ? m[1] : '').toLowerCase();
  if (c.startsWith('av01')) return 'AV1';
  if (c.startsWith('avc1')) return 'H264';
  if (c.startsWith('vp9') || c.startsWith('vp09')) return 'VP9';
  if (c.startsWith('mp4a')) return 'AAC';
  if (c.startsWith('opus')) return 'Opus';
  return '';
}

function codecFromRaw(s) {
  const c = String(s || '').toLowerCase();
  if (c.includes('av01')) return 'AV1';
  if (c.includes('hvc1') || c.includes('hev1')) return 'HEVC';
  if (c.includes('avc1')) return 'H264';
  if (c.includes('vp9') || c.includes('vp09')) return 'VP9';
  if (c.includes('mp4a')) return 'AAC';
  if (c.includes('opus')) return 'Opus';
  return '';
}

const ytResolveLock = new Map();
async function resolveYouTube(tabId, pageUrl, pageTitle, force = false) {
  const vid = extractYtId(pageUrl);
  if (!vid) return;
  const cacheKey = 'yt_' + tabId;
  const statusKey = 'yts_' + tabId;
  if (!force) {
    const cached = (await S.get(cacheKey))[cacheKey];
    if (cached === vid) return;
  }
  const lockKey = tabId + ':' + vid;
  if (ytResolveLock.has(lockKey)) return ytResolveLock.get(lockKey);

  const p = (async () => {
    const origin = 'https://www.youtube.com';
    const meta = await readYtPageMeta(tabId, vid);
    const auth = await buildYtAuth(origin, meta);
    const clients = buildYtClientQueue(!!auth);
    const cpn = randCpn(16);

    // 按当前页面实验开关与登录态组装 PO Token 优先级候选列表（仅 WEBPO 客户端使用）
    const potCandidates = (meta.bindToVideoId
      ? [meta.potVid, meta.potUser, meta.potDatasync, meta.potVis]
      : (auth ? [meta.potUser, meta.potDatasync, meta.potVid, meta.potVis] : [meta.potVis, meta.potVid])
    ).filter(Boolean);
    const primaryPot = potCandidates[0] || '';

    // 聚合收集所有成功客户端返回的直链、音画合一与 HLS
    const collected = [];
    let gotDirectFull = false, lastReason = '';
    const ytRuleId = 9;
    for (const cli of clients) {
      if (cli.requireAuth && !auth) continue;
      if (gotDirectFull) break;
      try {
        const useAuth = !!(cli.useAuth && auth);
        const reqHeaders = [{ header: 'User-Agent', operation: 'set', value: cli.ua }];
        if (useAuth) {
          reqHeaders.push({ header: 'Origin', operation: 'set', value: origin });
          reqHeaders.push({ header: 'Referer', operation: 'set', value: pageUrl || origin + '/' });
        } else {
          reqHeaders.push({ header: 'Origin', operation: 'remove' });
          reqHeaders.push({ header: 'Referer', operation: 'remove' });
        }
        await chrome.declarativeNetRequest.updateSessionRules({
          removeRuleIds: [ytRuleId],
          addRules: [{
            id: ytRuleId, priority: 3,
            action: { type: 'modifyHeaders', requestHeaders: reqHeaders },
            condition: {
              urlFilter: '||youtube.com/youtubei/v1/player',
              initiatorDomains: [chrome.runtime.id],
              resourceTypes: ['xmlhttprequest', 'other'],
            },
          }],
        });

        const clientCtx = { ...cli.client };
        if (meta.visitorData) clientCtx.visitorData = meta.visitorData;
        const body = { videoId: vid, context: { client: clientCtx }, contentCheckOk: true, racyCheckOk: true };
        if (cli.webpo && meta.sts) {
          body.playbackContext = { contentPlaybackContext: { signatureTimestamp: meta.sts, html5Preference: 'HTML5_PREF_WANTS', vis: 0, splay: false, lactMilliseconds: '-1' } };
        }
        if (cli.webpo && primaryPot) {
          body.serviceIntegrityDimensions = { poToken: primaryPot };
        }
        const headers = {
          'Content-Type': 'application/json',
          'X-YouTube-Client-Name': cli.clientId,
          'X-YouTube-Client-Version': cli.client.clientVersion,
        };
        if (meta.visitorData) headers['X-Goog-Visitor-Id'] = meta.visitorData;
        if (useAuth) {
          headers.Authorization = auth.authorization;
          headers['X-Origin'] = origin;
          headers['X-Goog-AuthUser'] = auth.authUser;
          headers['X-Youtube-Bootstrap-Logged-In'] = 'true';
          if (auth.pageId) headers['X-Goog-PageId'] = auth.pageId;
        }

        const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
          method: 'POST',
          credentials: useAuth ? 'include' : 'omit',
          headers,
          body: JSON.stringify(body),
        });
        if (!res.ok) { lastReason = `${cli.name}: HTTP ${res.status}`; continue; }
        const j = await res.json();
        const ps = j && j.playabilityStatus;
        const sd = j && j.streamingData;
        const adpUrls = (sd && sd.adaptiveFormats || []).filter((f) => f.url);
        const fmtUrls = (sd && sd.formats || []).filter((f) => f.url);
        const hasHls = !!(sd && sd.hlsManifestUrl);
        if (adpUrls.length || fmtUrls.length || hasHls) {
          // 批量 0.1ms 解密所有 URL 的 n 参数（防 403 & 防限速）
          const allUrls = [...adpUrls.map((f) => f.url), ...fmtUrls.map((f) => f.url), ...(hasHls ? [sd.hlsManifestUrl] : [])];
          const nMap = await decipherYtNs(tabId, allUrls);

          // 真实头+尾双段 206 探活（自动验证直链与音频尾段均无 403）
          let validAdp = [], validFmt = [], directMode = { pot: '', webHeaders: false, omitCreds: !useAuth };
          const sample = adpUrls.find((f) => (f.mimeType || '').startsWith('video/mp4') && f.height >= 1080)
            || adpUrls.find((f) => (f.mimeType || '').startsWith('video/'))
            || adpUrls[0] || fmtUrls[0];
          if (sample) {
            const pr = await probeYtDirect(sample, cli, ytRuleId, nMap, potCandidates, cpn);
            if (pr.ok) {
              validAdp = adpUrls.map((f) => ({ ...f, url: applyNAndPot(f.url, nMap, pr.pot, cpn, false) }));
              validFmt = fmtUrls.map((f) => ({ ...f, url: applyNAndPot(f.url, nMap, pr.pot, cpn, false) }));
              directMode = pr;
            } else {
              lastReason = `${cli.name}: 直链 403${(!cli.webpo || meta.minterReady) ? '' : '（请按 F5 刷新当前 YouTube 页面以启用 PO Token）'}`;
            }
          }
          if (validAdp.length || validFmt.length || hasHls) {
            collected.push({ data: j, cli, adpUrls: validAdp, fmtUrls: validFmt, directMode, nMap, potCandidates, hlsUrl: sd.hlsManifestUrl || '' });
            if (validAdp.length >= 6) gotDirectFull = true;
          }
        } else if (ps && ps.status) {
          lastReason = `${cli.name}: ${ps.status}${ps.reason ? ' - ' + ps.reason : ''}`;
        }
      } catch (e) {
        lastReason = `${cli.name}: ${e && e.message || e}`;
        console.warn('[VG YT]', cli.name, e);
      }
    }
    chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ytRuleId] }).catch(() => {});

    if (!collected.length) {
      const needRefresh = auth && !meta.hasHook ? '（刚更新扩展，请先按 F5 刷新当前 YouTube 页面再点扫描）' : '';
      const hint = auth
        ? `YouTube 解析失败（${lastReason || '未返回可用流'}）${needRefresh}`
        : `YouTube 风控拦截（${lastReason || '需要登录'}），请先在当前浏览器登录 YouTube 后点“扫描”`;
      await S.set({ [statusKey]: hint });
      return;
    }

    const title = (collected[0].data.videoDetails && collected[0].data.videoDetails.title) || meta.title || pageTitle || vid;
    const durSec = parseInt((collected[0].data.videoDetails && collected[0].data.videoDetails.lengthSeconds) || '0') || 0;
    const ytThumb = `https://i.ytimg.com/vi/${vid}/mqdefault.jpg`;
    const rawItems = [];
    const seenKeys = new Set();

    // 1. 收集所有客户端返回的直链音频轨（全保留，同时选出最优 AAC 给 MP4 合流、最优 Opus 给 WebM/VP9 FFmpeg 合流）
    let bestAudioItem = null, bestOpusItem = null;
    for (const c of collected) {
      const auds = c.adpUrls.filter((f) => (f.mimeType || '').startsWith('audio/')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
      for (const f of auds) {
        const key = `itag_${f.itag}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const isMp4 = (f.mimeType || '').startsWith('audio/mp4');
        const codec = codecShort(f.mimeType) || (isMp4 ? 'AAC' : 'Opus');
        const kbps = Math.round((f.bitrate || 128000) / 1000);
        const item = {
          url: f.url, kind: 'file', ext: isMp4 ? 'm4a' : 'weba', size: parseInt(f.contentLength || '0') || 0,
          ct: (f.mimeType || '').split(';')[0],
          mediaType: 'audio', suffix: `.${codec.toLowerCase()}`,
          label: `${kbps}k ${codec}`, height: 0, bitrate: f.bitrate || 0, itag: f.itag,
          ua: c.cli.ua, webHeaders: !!c.directMode.webHeaders, forceFetch: true, chunkSize: 1 << 20, omitCreds: !!c.directMode.omitCreds,
          source: 'youtube', clientTag: c.cli.name, pageUrl, pageTitle: title,
          dedupKey: `yt|${vid}|${f.itag}`,
        };
        if (isMp4 && (!bestAudioItem || item.bitrate > bestAudioItem.bitrate)) bestAudioItem = item;
        if (!isMp4 && (!bestOpusItem || item.bitrate > bestOpusItem.bitrate)) bestOpusItem = item;
        rawItems.push(item);
      }
    }

    // 2. 收集所有客户端返回的直链视频轨（MP4 配 AAC 走纯 JS 秒合流，WebM/VP9 配 Opus 走 FFmpeg 无损合流！）
    for (const c of collected) {
      for (const f of c.adpUrls) {
        if (!(f.mimeType || '').startsWith('video/')) continue;
        const key = `itag_${f.itag}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const isMp4 = (f.mimeType || '').startsWith('video/mp4');
        const codec = codecShort(f.mimeType) || (isMp4 ? 'MP4' : 'WebM');
        const q = f.qualityLabel || `${f.height || 0}p`;
        const hTag = f.height >= 2160 ? '4K ' : f.height >= 1440 ? '2K ' : '';
        const pairedAudio = isMp4 ? (bestAudioItem || null) : (bestOpusItem || bestAudioItem || null);
        rawItems.push({
          url: f.url, kind: 'file', ext: isMp4 ? 'mp4' : 'webm', size: parseInt(f.contentLength || '0') || 0,
          ct: (f.mimeType || '').split(';')[0],
          mediaType: 'video', suffix: `_${q}_${codec}`,
          label: `${hTag}${q} ${codec}`.trim(),
          thumb: ytThumb, dur: durSec,
          width: f.width || 0, height: f.height || 0, bitrate: f.bitrate || 0, itag: f.itag,
          ua: c.cli.ua, webHeaders: !!c.directMode.webHeaders, forceFetch: true, chunkSize: 1 << 20, omitCreds: !!c.directMode.omitCreds,
          pairedAudio,
          source: 'youtube', clientTag: c.cli.name, pageUrl, pageTitle: title,
          dedupKey: `yt|${vid}|${f.itag}`,
        });
      }
      // 音画合一经典直链（如 360p itag 18）
      for (const f of c.fmtUrls) {
        const key = `itag_${f.itag}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const q = f.qualityLabel || `${f.height || 360}p`;
        rawItems.push({
          url: f.url, kind: 'file', ext: 'mp4', size: parseInt(f.contentLength || '0') || 0,
          ct: 'video/mp4', mediaType: '', suffix: `_${q}`,
          label: `${q} 含音直链`, thumb: ytThumb, dur: durSec, width: f.width || 0, height: f.height || 360, bitrate: f.bitrate || 0, itag: f.itag,
          ua: c.cli.ua, webHeaders: !!c.directMode.webHeaders, forceFetch: true, chunkSize: 1 << 20, omitCreds: !!c.directMode.omitCreds,
          source: 'youtube', clientTag: c.cli.name, pageUrl, pageTitle: title,
          dedupKey: `yt|${vid}|${f.itag}`,
        });
      }
    }

    // 3. 展开所有客户端返回的 HLS Master 清单（仅 WEBPO 客户端附加 /pot/，并对首+尾分片双探活！）
    const seenHlsUrl = new Set();
    for (const c of collected) {
      if (!c.hlsUrl || seenHlsUrl.has(c.hlsUrl)) continue;
      seenHlsUrl.add(c.hlsUrl);
      try {
        const hlsPot = c.cli.webpo ? ((c.potCandidates && c.potCandidates[0]) || '') : '';
        const hlsMasterUrl = applyNAndPot(c.hlsUrl, c.nMap, hlsPot, '', true);
        const useWebHdr = !!(c.cli.webpo && c.cli.useAuth);
        const reqHdrs = [{ header: 'User-Agent', operation: 'set', value: c.cli.ua }];
        if (useWebHdr) {
          reqHdrs.push({ header: 'Origin', operation: 'set', value: 'https://www.youtube.com' });
          reqHdrs.push({ header: 'Referer', operation: 'set', value: 'https://www.youtube.com/' });
        } else {
          reqHdrs.push({ header: 'Origin', operation: 'remove' });
          reqHdrs.push({ header: 'Referer', operation: 'remove' });
        }
        await chrome.declarativeNetRequest.updateSessionRules({
          removeRuleIds: [ytRuleId],
          addRules: [{
            id: ytRuleId, priority: 3,
            action: { type: 'modifyHeaders', requestHeaders: reqHdrs },
            condition: { urlFilter: '||googlevideo.com/', initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest', 'other'] },
          }],
        });
        const hlsCreds = useWebHdr ? 'include' : 'omit';
        const hlsRes = await fetch(hlsMasterUrl, { credentials: hlsCreds });
        if (!hlsRes.ok) { chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ytRuleId] }).catch(() => {}); continue; }
        const text = await hlsRes.text();
        const pl = self.VGParsers.parseM3U8(text, hlsMasterUrl);

        // 解密子播放列表 URL 里的 /n/.../
        const subUrls = [...pl.variants.map((v) => v.uri), ...Object.values(pl.audio || {})];
        const subNMap = await decipherYtNs(tabId, subUrls);

        // 对第一个变体的首+尾分片双探活，防止把 403 的 HLS 展示给用户
        let hlsAlive = true;
        if (pl.variants.length) {
          try {
            const probeVar = applyNAndPot(pl.variants[0].uri, subNMap, '', '', true);
            const vr = await fetch(probeVar, { credentials: hlsCreds });
            if (!vr.ok) hlsAlive = false;
            else {
              const vtxt = await vr.text();
              const vpl = self.VGParsers.parseM3U8(vtxt, probeVar);
              if (vpl.segments.length) {
                const s0Url = applyNAndPot(vpl.segments[0].url, subNMap, '', '', true);
                const sr0 = await fetch(s0Url, { credentials: hlsCreds, headers: { Range: 'bytes=0-1023' } });
                await sr0.body?.cancel?.().catch(() => {});
                if (sr0.status !== 200 && sr0.status !== 206) { hlsAlive = false; lastReason = `${c.cli.name} HLS 分片 ${sr0.status}`; }
                else if (vpl.segments.length > 1) {
                  const sLastUrl = applyNAndPot(vpl.segments[vpl.segments.length - 1].url, subNMap, '', '', true);
                  const srL = await fetch(sLastUrl, { credentials: hlsCreds, headers: { Range: 'bytes=0-1023' } });
                  await srL.body?.cancel?.().catch(() => {});
                  if (srL.status !== 200 && srL.status !== 206) { hlsAlive = false; lastReason = `${c.cli.name} HLS 尾片 ${srL.status}`; }
                }
              }
            }
          } catch { hlsAlive = false; }
        }
        chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ytRuleId] }).catch(() => {});
        if (!hlsAlive) continue;

        let pickedAudioUrl = null;
        for (const v of pl.variants) {
          const h = v.height || 0;
          const codec = codecFromRaw(v.codecs) || 'HLS';
          const fpsTag = v.fps > 30 ? String(v.fps) : '';
          const hlsKey = `hls_${h}_${fpsTag}_${codec}`;
          if (seenKeys.has(hlsKey)) continue;
          seenKeys.add(hlsKey);
          const q = h ? `${h}p${fpsTag}` : `${Math.round(v.bandwidth / 1000)}k`;
          const hTag = h >= 2160 ? '4K ' : h >= 1440 ? '2K ' : '';
          const rawAud = v.audio && pl.audio[v.audio] && pl.audio[v.audio] !== v.uri ? pl.audio[v.audio] : null;
          const aud = rawAud ? applyNAndPot(rawAud, subNMap, '', '', true) : null;
          if (aud && !pickedAudioUrl) pickedAudioUrl = aud;
          const estSize = durSec && v.bandwidth ? Math.round((durSec * v.bandwidth) / 8) : 0;
          rawItems.push({
            url: applyNAndPot(v.uri, subNMap, '', '', true), kind: 'hls', ext: 'mp4', size: estSize,
            mediaType: 'video', suffix: `_${q}_${codec}`,
            label: `${hTag}${q} ${codec} (HLS)`.trim(), thumb: ytThumb, dur: durSec, height: h, bitrate: v.bandwidth || 0,
            audioUrl: aud || '',
            ua: c.cli.ua, webHeaders: useWebHdr, omitCreds: !useWebHdr,
            source: 'youtube', clientTag: c.cli.name, pageUrl, pageTitle: title,
            dedupKey: `yt|${vid}|${hlsKey}`,
          });
        }
        if (pickedAudioUrl && !seenKeys.has('hls_audio')) {
          seenKeys.add('hls_audio');
          rawItems.push({
            url: pickedAudioUrl, kind: 'hls', ext: 'm4a', size: 0,
            mediaType: 'audio', suffix: '.audio',
            label: '音频轨 (HLS)', height: 0, bitrate: 128000,
            ua: c.cli.ua, webHeaders: useWebHdr, omitCreds: !useWebHdr,
            source: 'youtube', clientTag: c.cli.name, pageUrl, pageTitle: title,
            dedupKey: `yt|${vid}|hls_audio`,
          });
        }
        // HLS 清单内自带字幕轨（按语种去重，与 captionTracks 共享 seenSubLang）
        for (const sub of (pl.subtitles || [])) {
          const langNorm = (sub.lang || sub.name || '').toLowerCase();
          const sk = `sub_${langNorm}_man`;
          if (seenKeys.has(sk)) continue;
          seenKeys.add(sk);
          rawItems.push({
            url: sub.uri, kind: 'subtitle', ext: 'srt', rawExt: 'vtt', size: 0,
            mediaType: 'subtitle', lang: sub.lang || '', suffix: sub.lang ? `_${sub.lang}` : '_sub',
            label: `${sub.name}${sub.lang ? ' [' + sub.lang + ']' : ''}`,
            source: 'youtube', clientTag: 'HLS字幕', pageUrl, pageTitle: title,
            dedupKey: `yt|${vid}|${sk}`,
          });
        }
      } catch (e) {
        chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ytRuleId] }).catch(() => {});
        console.warn('[VG YT HLS]', c.cli.name, e);
      }
    }

    // 4. 提取 YouTube 官方全语种字幕轨（合并客户端返回 + 页面播放器 ytInitialPlayerResponse，含自动字幕 ASR，按语种去重）
    const allCapTracks = [];
    for (const c of collected) {
      const trs = c.data && c.data.captions && c.data.captions.playerCaptionsTracklistRenderer && c.data.captions.playerCaptionsTracklistRenderer.captionTracks;
      if (Array.isArray(trs) && trs.length) {
        for (const tr of trs) {
          allCapTracks.push({
            baseUrl: tr.baseUrl,
            languageCode: tr.languageCode || 'sub',
            kind: tr.kind || '',
            name: (tr.name && (tr.name.simpleText || (tr.name.runs && tr.name.runs.map((r) => r.text).join('')))) || tr.languageCode || 'sub',
          });
        }
        break;
      }
    }
    if (Array.isArray(meta.captionTracks)) allCapTracks.push(...meta.captionTracks);
    for (const tr of allCapTracks) {
      if (!tr || !tr.baseUrl) continue;
      const lang = tr.languageCode || 'sub';
      const isAsr = tr.kind === 'asr';
      const sk = `sub_${lang.toLowerCase()}_${isAsr ? 'asr' : 'man'}`;
      if (seenKeys.has(sk)) continue;
      seenKeys.add(sk);
      let subUrl = tr.baseUrl;
      try {
        const su = new URL(subUrl);
        if (!su.searchParams.has('fmt')) su.searchParams.set('fmt', 'json3');
        subUrl = su.toString();
      } catch {}
      rawItems.push({
        url: subUrl, kind: 'subtitle', ext: 'srt', rawExt: 'json3', size: 0,
        mediaType: 'subtitle', lang, suffix: `_${lang}${isAsr ? '_auto' : ''}`,
        label: `${tr.name || lang}${isAsr ? ' (自动)' : ''} [${lang}]`,
        source: 'youtube', clientTag: '字幕', pageUrl, pageTitle: title,
        dedupKey: `yt|${vid}|${sk}`,
      });
    }

    if (!rawItems.length) {
      await S.set({ [statusKey]: `YouTube 未解析出可下载版本（${lastReason || '无可用流'}）` });
      return;
    }

    // 统一按：视频 → 音频 → 字幕；分辨率高→低；可一键含音合流优先；高速直链优先于 HLS；MP4 优先于 WebM；码率高→低 排列
    const typeRank = (it) => (it.mediaType === 'subtitle' ? 2 : it.mediaType === 'audio' ? 1 : 0);
    rawItems.sort((a, b) => {
      const ra = typeRank(a), rb = typeRank(b);
      if (ra !== rb) return ra - rb;
      if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
      const aMerge = (a.pairedAudio || a.audioUrl) ? 1 : 0;
      const bMerge = (b.pairedAudio || b.audioUrl) ? 1 : 0;
      if (bMerge !== aMerge) return bMerge - aMerge;
      const aDirect = a.kind === 'file' ? 1 : 0;
      const bDirect = b.kind === 'file' ? 1 : 0;
      if (bDirect !== aDirect) return bDirect - aDirect;
      const aMp4 = a.ext === 'mp4' ? 1 : 0;
      const bMp4 = b.ext === 'mp4' ? 1 : 0;
      if (bMp4 !== aMp4) return bMp4 - aMp4;
      return (b.bitrate || 0) - (a.bitrate || 0);
    });
    const now = Date.now();
    rawItems.forEach((it, idx) => { it.time = now - idx; });

    await mutate(async () => {
      await S.set({ ['t' + tabId]: rawItems, [cacheKey]: vid, [statusKey]: '' });
      chrome.action.setBadgeBackgroundColor({ tabId, color: '#2563eb' }).catch(() => {});
      chrome.action.setBadgeText({ tabId, text: String(rawItems.length) }).catch(() => {});
    });
  })().finally(() => ytResolveLock.delete(lockKey));

  ytResolveLock.set(lockKey, p);
  return p;
}
function clearRules(task) {
  return chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [task.rule, task.rule + 1] }).catch(() => {});
}

let offscreenP = null;
function ensureOffscreen() {
  // 串行化：并发任务不会重复创建 offscreen 文档
  if (!offscreenP) {
    offscreenP = (async () => {
      const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (!ctx.length) {
        await chrome.offscreen.createDocument({
          url: OFFSCREEN_URL,
          reasons: ['BLOBS'],
          justification: '并发下载分片并在本地合并为文件',
        });
      }
    })().finally(() => { offscreenP = null; });
  }
  return offscreenP;
}

// 向 offscreen 发消息；其脚本尚未就绪时（Receiving end does not exist）自动重试
async function toOffscreen(msg) {
  let err;
  for (let i = 0; i < 30; i++) {
    try {
      await ensureOffscreen();
      return await chrome.runtime.sendMessage({ target: 'offscreen', ...msg });
    } catch (e) {
      err = e;
      if (!/Receiving end|establish connection/i.test(String(e && e.message))) throw e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw err;
}

async function startTask(item, page) {
  const prefs = await getPrefs();
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  let host = '';
  try { host = new URL(item.url).hostname; } catch {}
  const qSuffix = (item.source === 'youtube' || item.kind === 'subtitle') && item.label
    ? '_' + item.label.replace(/[\[\]()（）\s]+/g, '_').replace(/^_+|_+$/g, '')
    : '';
  const taskKind = item.kind === 'subtitle' ? 'subtitle' : (item.forceFetch ? 'fetchfile' : item.kind);
  const task = {
    id, url: item.url, audioUrl: item.audioUrl || '', kind: taskKind,
    ext: item.ext || (taskKind === 'subtitle' ? 'srt' : 'mp4'),
    rawExt: item.rawExt || '',
    suffix: item.suffix || '', size: item.size || 0,
    ua: item.ua || '', webHeaders: !!item.webHeaders, chunkSize: item.chunkSize || 0, omitCreds: !!item.omitCreds,
    title: cleanName((page.title || item.pageTitle) + qSuffix, host),
    pageUrl: page.url || item.pageUrl || '',
    status: 'running', phase: 'downloading', done: 0, total: item.size || 0, bytes: 0, bytesMode: !!item.forceFetch, created: Date.now(),
    rule: 10 + Math.floor(Math.random() * 1e6) * 2,
    finished: false, pending: 0, dls: [],
  };
  await mutate(async () => {
    const tasks = await getTasks();
    tasks[id] = task;
    await S.set({ tasks });
  });
  await launch(task, prefs);
  return id;
}

async function startMp3Task(item, page) {
  const prefs = await getPrefs();
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  let host = '';
  try { host = new URL(item.url).hostname; } catch {}
  const qSuffix = item.label ? '_' + item.label.replace(/\s+/g, '_') : '';
  const task = {
    id, url: item.url, kind: 'mp3', ext: 'mp3',
    srcKind: item.kind || 'file', srcExt: item.ext || 'm4a',
    suffix: '', size: item.size || 0,
    ua: item.ua || '', webHeaders: !!item.webHeaders, chunkSize: item.chunkSize || 0, omitCreds: !!item.omitCreds,
    title: cleanName((page.title || item.pageTitle) + qSuffix, host),
    pageUrl: page.url || item.pageUrl || '',
    status: 'running', phase: 'downloading', done: 0, total: item.size || 0, bytes: 0, bytesMode: item.kind !== 'hls', created: Date.now(),
    rule: 10 + Math.floor(Math.random() * 1e6) * 2,
    finished: false, pending: 0, dls: [],
  };
  await mutate(async () => {
    const tasks = await getTasks();
    tasks[id] = task;
    await S.set({ tasks });
  });
  await launch(task, prefs);
  return id;
}

async function startMergeTask(videoItem, audioItem, page) {
  const prefs = await getPrefs();
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  let host = '';
  try { host = new URL(videoItem.url).hostname; } catch {}
  const qSuffix = videoItem.label ? '_' + videoItem.label.replace(/\s+/g, '_') : '';
  const vExt = videoItem.ext || 'mp4';
  const aExt = audioItem.ext || 'm4a';
  const outExt = (vExt === 'webm' || aExt === 'weba') ? 'webm' : 'mp4';
  const task = {
    id, kind: 'merge', ext: outExt,
    videoUrl: videoItem.url, audioUrl: audioItem.url,
    videoSize: videoItem.size || 0, audioSize: audioItem.size || 0,
    videoExt: vExt, audioExt: aExt,
    ua: videoItem.ua || audioItem.ua || '',
    webHeaders: !!(videoItem.webHeaders || audioItem.webHeaders),
    chunkSize: videoItem.chunkSize || 0,
    omitCreds: !!videoItem.omitCreds,
    title: cleanName((page.title || videoItem.pageTitle) + qSuffix, host),
    pageUrl: page.url || videoItem.pageUrl || '',
    status: 'running', phase: 'downloading', done: 0, total: (videoItem.size || 0) + (audioItem.size || 0), bytes: 0, bytesMode: true,
    created: Date.now(),
    rule: 10 + Math.floor(Math.random() * 1e6) * 2,
    finished: false, pending: 0, dls: [],
  };
  await mutate(async () => {
    const tasks = await getTasks();
    tasks[id] = task;
    await S.set({ tasks });
  });
  await launch(task, prefs);
  return id;
}

async function launch(task, prefs) {
  try {
    if (task.kind === 'file') {
      let host = new URL(task.url).hostname;
      await setRules(task, [host]);
      const dlId = await chrome.downloads.download({
        url: task.url,
        filename: `VideoGrab/${task.title}${task.suffix || ''}.${task.ext}`,
        conflictAction: 'uniquify',
      });
      await patchTask(task.id, (t) => ({ dls: [...t.dls, { dlId, blob: null }], pending: t.pending + 1, finished: true, direct: true }));
      reconcile(dlId);
    } else {
      await toOffscreen({ type: 'start', task, prefs });
    }
  } catch (e) {
    await failTask(task.id, e);
  }
}

async function failTask(id, e) {
  const t = await patchTask(id, { status: 'error', error: String(e && e.message || e) });
  if (t) clearRules(t);
}

async function checkDone(id) {
  const t = await patchTask(id, (t) => (t.finished && t.pending <= 0 && t.status === 'running' ? { status: 'done' } : {}));
  if (t && t.status === 'done') clearRules(t);
}

// 处理下载状态变化。download() 返回前事件可能先到（任务里还没登记 dlId），所以找不到时重试
async function handleDl(dlId, state, tries = 8) {
  const tasks = await getTasks();
  const t = Object.values(tasks).find((x) => x.dls.some((d) => d.dlId === dlId));
  if (!t) {
    if (tries > 0) setTimeout(() => handleDl(dlId, state, tries - 1), 250);
    return;
  }
  const d = t.dls.find((x) => x.dlId === dlId);
  if (d.handled) return;
  if (state === 'complete') {
    await patchTask(t.id, (x) => ({ dls: x.dls.map((y) => (y.dlId === dlId ? { ...y, handled: true } : y)), pending: x.pending - 1 }));
    if (d.blob) chrome.runtime.sendMessage({ target: 'offscreen', type: 'revoke', url: d.blob }).catch(() => {});
    await checkDone(t.id);
  } else if (state === 'interrupted') {
    if (t.direct && !t.fellBack) {
      // 直链被拒（防盗链等）：改用 offscreen 的 fetch 流式下载，带 Referer
      const nt = await patchTask(t.id, (x) => ({ fellBack: true, direct: false, kind: 'fetchfile', pending: x.pending - 1, finished: false, dls: [] }));
      const prefs = await getPrefs();
      try {
        await toOffscreen({ type: 'start', task: nt, prefs });
      } catch (e) { await failTask(t.id, e); }
    } else {
      await failTask(t.id, '下载被中断');
    }
  }
}

chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state) handleDl(delta.id, delta.state.current);
});
async function reconcile(dlId) {
  const [d] = await chrome.downloads.search({ id: dlId });
  if (d && d.state !== 'in_progress') handleDl(dlId, d.state);
}

// ---------- 消息 ----------
chrome.runtime.onMessage.addListener((msg, sender, send) => {
  if (msg.target !== 'bg') return;
  (async () => {
    switch (msg.type) {
      case 'list': {
        try {
          const tab = await chrome.tabs.get(msg.tabId);
          if (tab && tab.url && extractYtId(tab.url)) await resolveYouTube(msg.tabId, tab.url, tab.title, !!msg.force);
        } catch {}
        const hint = (await S.get('yts_' + msg.tabId))['yts_' + msg.tabId] || '';
        const items = await getItems(msg.tabId);
        // 统一排序：当前播放置顶 → 视频在前、音频其次、字幕在后 → 同类型按分辨率高→低（4K/1080P/720P→360P）→ 码率/大小高→低 → 最新优先
        const catRank = (x) => (x.kind === 'subtitle' || x.mediaType === 'subtitle' ? 2 : (x.mediaType === 'audio' ? 1 : 0));
        items.sort((a, b) => {
          const act = (b.isActive ? 1 : 0) - (a.isActive ? 1 : 0);
          if (act) return act;
          const cr = catRank(a) - catRank(b);
          if (cr) return cr;
          const isFeed = a.source === 'douyin' || a.source === 'tiktok' || a.source === 'instagram';
          if (!isFeed) {
            const dh = (b.height || 0) - (a.height || 0);
            if (dh) return dh;
            const dm = ((b.pairedAudio || b.audioUrl) ? 1 : 0) - ((a.pairedAudio || a.audioUrl) ? 1 : 0);
            if (dm) return dm;
            const dd = (b.kind === 'file' ? 1 : 0) - (a.kind === 'file' ? 1 : 0);
            if (dd) return dd;
            const db = (b.bitrate || b.size || 0) - (a.bitrate || a.size || 0);
            if (db) return db;
          }
          return (b.time || 0) - (a.time || 0);
        });
        return { items, hint };
      }
      case 'setActiveMedia': {
        const tabId = msg.tabId || (sender && sender.tab && sender.tab.id);
        if (!tabId || tabId < 0) return { ok: false };
        const { awemeId = '', src = '', vidKey = '' } = msg;
        if (!awemeId && !src && !vidKey) return { ok: false };
        await mutate(async () => {
          const k = 't' + tabId;
          const items = (await S.get(k))[k] || [];
          const hit = items.find((i) =>
            (i.mediaType !== 'audio' && i.kind !== 'subtitle') && (
              (awemeId && i.awemeId === awemeId) ||
              (vidKey && (i.vidKey === vidKey || (i.url && i.url.includes(vidKey)))) ||
              (src && i.url && i.url.split('?')[0] === src.split('?')[0])
            )
          );
          if (hit) {
            for (const x of items) if (x.isActive) x.isActive = false;
            hit.isActive = true;
            hit.time = Date.now();
            await S.set({ [k]: items });
          }
        });
        return { ok: true };
      }
      case 'addItems': {
        const tab = await chrome.tabs.get(msg.tabId);
        for (const url of (msg.urls || [])) {
          const c = classify(url, '', 0, 'media');
          if (c) await addItem(msg.tabId, { url: c.url || url, kind: c.kind, ext: c.ext, rawExt: c.rawExt || '', lang: c.lang || '', size: c.size || 0, ct: '', suffix: c.suffix || '', mediaType: c.mediaType || '', label: c.label || '', dedupKey: c.dedupKey || '', unsupported: c.unsupported || '', pageUrl: tab.url || '', pageTitle: tab.title || '', time: Date.now() });
        }
        for (const tr of (msg.tracks || [])) {
          if (!tr || !tr.url) continue;
          const rawExt = (/\.(vtt|srt|ass|ssa|ttml)(?:$|\?)/i.exec(tr.url) || [])[1] || 'vtt';
          await addItem(msg.tabId, {
            url: tr.url, kind: 'subtitle', ext: (rawExt === 'ass' || rawExt === 'ssa') ? rawExt : 'srt',
            rawExt: rawExt.toLowerCase(), lang: tr.lang || '', size: 0, ct: '',
            suffix: tr.lang ? `_${tr.lang}` : '_sub', mediaType: 'subtitle',
            label: tr.label || (tr.lang ? `字幕 (${tr.lang})` : '页面字幕'),
            pageUrl: tab.url || '', pageTitle: tab.title || '', time: Date.now(),
          });
        }
        return { ok: true };
      }
      case 'siteMedia': {
        const tabId = msg.tabId || (sender && sender.tab && sender.tab.id);
        if (!tabId || tabId < 0) return { ok: false };
        const pUrl = msg.pageUrl || (sender && sender.tab && sender.tab.url) || '';
        const pTitle = msg.pageTitle || (sender && sender.tab && sender.tab.title) || '';
        for (const it of (msg.items || [])) {
          if (it.mpdXml) {
            // 展开 Facebook / Instagram 内联 DASH MPD XML → 自动配对视频 + 音频实现一键合流
            const { videos, audios } = self.VGParsers.parseInlineMpd(it.mpdXml);
            const bestAud = audios[0] ? {
              url: audios[0].url, kind: 'file', ext: 'm4a', size: 0, mediaType: 'audio',
              suffix: '.audio', label: `${(it.source || 'DASH').toUpperCase()} 音频`,
              forceFetch: true, source: it.source || 'site', pageUrl: pUrl, pageTitle: pTitle,
            } : null;
            if (bestAud) await addItem(tabId, { ...bestAud, time: Date.now() });
            for (const v of videos.slice(0, 6)) {
              const q = v.qLabel || (v.h ? `${v.h}p` : 'DASH');
              await addItem(tabId, {
                url: v.url, kind: 'file', ext: 'mp4', size: 0, mediaType: 'video',
                suffix: `_${q}`, label: `${(it.source || 'DASH').toUpperCase()} ${q}`,
                height: v.h || 0, bitrate: v.bw || 0, forceFetch: true,
                pairedAudio: bestAud, source: it.source || 'site',
                pageUrl: pUrl, pageTitle: pTitle, time: Date.now(),
              });
            }
            continue;
          }
          if (!it.url || !/^https?:\/\//i.test(it.url)) continue;
          await addItem(tabId, {
            url: it.url, kind: it.kind || 'file', ext: it.ext || 'mp4', rawExt: it.rawExt || '',
            lang: it.lang || '', size: it.size || 0, ct: it.ct || '', suffix: it.suffix || '',
            mediaType: it.mediaType || '', label: it.label || '', author: it.author || '',
            thumb: it.thumb || '', dur: it.dur || 0, qualityTag: it.qualityTag || '',
            awemeId: it.awemeId || '', vidKey: it.vidKey || '', isActive: !!it.isActive,
            pairedAudio: it.pairedAudio || null,
            width: it.width || 0, height: it.height || 0, bitrate: it.bitrate || 0, forceFetch: !!it.forceFetch,
            source: it.source || 'site', dedupKey: it.dedupKey || '',
            pageUrl: pUrl, pageTitle: it.pageTitle || pTitle, time: Date.now(),
          });
        }
        return { ok: true };
      }
      case 'download':
        if (msg.item.unsupported) return { error: 'YouTube 暂不支持' };
        return { id: await startTask(msg.item, msg.page || {}) };
      case 'toMp3':
        return { id: await startMp3Task(msg.item, msg.page || {}) };
      case 'merge':
        if (msg.video?.unsupported || msg.audio?.unsupported) return { error: 'YouTube 暂不支持' };
        return { id: await startMergeTask(msg.video, msg.audio, msg.page || {}) };
      case 'clearItems':
        await S.remove(['t' + msg.tabId, 'yt_' + msg.tabId, 'yts_' + msg.tabId]);
        chrome.action.setBadgeText({ tabId: msg.tabId, text: '' }).catch(() => {});
        return { ok: true };
      case 'tasks': {
        const tasks = Object.values(await getTasks()).sort((a, b) => b.created - a.created);
        for (const t of tasks) {
          if ((t.status === 'running' || t.status === 'paused') && t.direct && t.dls[0]) {
            const [d] = await chrome.downloads.search({ id: t.dls[0].dlId });
            if (d) {
              t.bytes = d.bytesReceived; t.total = d.totalBytes; t.done = d.bytesReceived; t.bytesMode = true;
              if (d.paused && t.status === 'running') t.status = 'paused';
            }
          }
        }
        return { tasks };
      }
      case 'pause': {
        const t = await patchTask(msg.id, (x) => (x.status === 'running' ? { status: 'paused', phase: 'paused' } : {}));
        if (t) {
          if (t.direct && t.dls[0]) chrome.downloads.pause(t.dls[0].dlId).catch(() => {});
          else chrome.runtime.sendMessage({ target: 'offscreen', type: 'pause', id: msg.id }).catch(() => {});
        }
        return { ok: true };
      }
      case 'resume': {
        const t = await patchTask(msg.id, (x) => (x.status === 'paused' ? { status: 'running', phase: 'downloading' } : {}));
        if (t) {
          if (t.direct && t.dls[0]) chrome.downloads.resume(t.dls[0].dlId).catch(() => {});
          else chrome.runtime.sendMessage({ target: 'offscreen', type: 'resume', id: msg.id }).catch(() => {});
        }
        return { ok: true };
      }
      case 'retry': {
        const t = await patchTask(msg.id, (x) => ({
          status: 'running', phase: 'downloading', error: '', done: 0, bytes: 0, finished: false, pending: 0, dls: [], fellBack: false,
          direct: x.kind === 'file',
        }));
        if (t) await launch(t, await getPrefs());
        return { ok: true };
      }
      case 'cancel': {
        const t = await patchTask(msg.id, { status: 'cancelled' });
        if (t) {
          for (const d of t.dls) chrome.downloads.cancel(d.dlId).catch(() => {});
          chrome.runtime.sendMessage({ target: 'offscreen', type: 'cancel', id: msg.id }).catch(() => {});
          clearRules(t);
        }
        return { ok: true };
      }
      case 'clear':
        await mutate(async () => {
          const tasks = await getTasks();
          for (const [id, t] of Object.entries(tasks)) if (t.status !== 'running' && t.status !== 'paused') delete tasks[id];
          await S.set({ tasks });
        });
        return { ok: true };
      // ---- 来自 offscreen ----
      case 'progress':
        await patchTask(msg.id, (t) => (t.status === 'running' || t.status === 'paused'
          ? { done: msg.done, total: msg.total, bytes: msg.bytes, bytesMode: !!msg.bytesMode, phase: t.status === 'paused' ? 'paused' : (msg.phase || 'downloading') }
          : {}));
        return { ok: true };
      case 'dnr': {
        const t = (await getTasks())[msg.id];
        if (t) await setRules(t, msg.hosts);
        return { ok: true };
      }
      case 'save': {
        const t = (await getTasks())[msg.id];
        if (!t || t.status === 'cancelled') return { ok: false };
        const dlId = await chrome.downloads.download({
          url: msg.url,
          filename: `VideoGrab/${t.title}${msg.suffix || ''}.${msg.ext}`,
          conflictAction: 'uniquify',
        });
        await patchTask(msg.id, (x) => ({ dls: [...x.dls, { dlId, blob: msg.url }], pending: x.pending + 1 }));
        reconcile(dlId);
        return { ok: true };
      }
      case 'done':
        await patchTask(msg.id, { finished: true });
        await checkDone(msg.id);
        return { ok: true };
      case 'error':
        await failTask(msg.id, msg.error);
        return { ok: true };
    }
  })().then(send).catch((e) => send({ error: String(e && e.message || e) }));
  return true;
});
