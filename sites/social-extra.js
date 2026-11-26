/* VideoGrab 多平台合集适配器（MAIN world，严格限定在 Twitter/X、Vimeo、Dailymotion、Twitch、SoundCloud、B站、Naver 加载）。 */
(() => {
  if (window.__vgExtraLoaded) return;
  window.__vgExtraLoaded = true;

  const host = location.hostname.toLowerCase();
  const emit = (items, force = false) => {
    if (items && items.length) window.dispatchEvent(new CustomEvent('vg-site-media', { detail: { items, force } }));
  };

  function deepFind(obj, key, res = [], depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 16) return res;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) deepFind(obj[i], key, res, depth + 1);
      return res;
    }
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] != null) res.push(obj[key]);
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (v && typeof v === 'object') deepFind(v, key, res, depth + 1);
    }
    return res;
  }

  function handleResponse(url, text) {
    if (!url || !text) return;
    // 1. Twitter / X GraphQL video_info
    if (/(?:^|\.)(?:x|twitter)\.com$/.test(host) && /\/graphql\//i.test(url) && text.includes('video_info')) {
      try {
        const j = JSON.parse(text);
        const out = [], seen = new Set();
        const walkTw = (o, d = 0) => {
          if (!o || typeof o !== 'object' || d > 16) return;
          if (Array.isArray(o)) { for (const x of o) walkTw(x, d + 1); return; }
          if (o.video_info && Array.isArray(o.video_info.variants)) {
            const poster = o.media_url_https || '';
            const dur = o.video_info.duration_millis ? Math.round(o.video_info.duration_millis / 1000) : 0;
            for (const v of o.video_info.variants) {
              if (!v || !v.url || seen.has(v.url)) continue;
              seen.add(v.url);
              const isHls = (v.content_type || '').includes('mpegURL') || /\.m3u8/i.test(v.url);
              const resM = /\/(\d+)x(\d+)\//.exec(v.url);
              const h = resM ? Math.min(+resM[1], +resM[2]) : 0;
              out.push({
                url: v.url, kind: isHls ? 'hls' : 'file', ext: 'mp4', mediaType: '',
                source: 'twitter', label: isHls ? 'X/Twitter HLS' : `X/Twitter ${h ? h + 'p' : Math.round((v.bitrate || 0) / 1000) + 'k'}`,
                thumb: poster, dur, height: h, bitrate: v.bitrate || 0,
              });
            }
          }
          for (const k of Object.keys(o)) if (o[k] && typeof o[k] === 'object') walkTw(o[k], d + 1);
        };
        walkTw(j);
        emit(out);
      } catch {}
      return;
    }

    // 2. Vimeo player config（含多清晰度 MP4 + HLS + 字幕 text_tracks + 封面）
    if (/vimeo\.com$/.test(host) && /player\.vimeo\.com\/video\/\d+\/config/i.test(url)) {
      try {
        const j = JSON.parse(text);
        const files = j && j.request && j.request.files;
        const vThumb = (j && j.video && j.video.thumbs && (j.video.thumbs['640'] || Object.values(j.video.thumbs)[0])) || '';
        const vDur = (j && j.video && j.video.duration) || 0;
        const out = [];
        if (files) {
          for (const p of (files.progressive || [])) {
            if (!p.url) continue;
            out.push({ url: p.url, kind: 'file', ext: 'mp4', mediaType: '', source: 'vimeo', label: `Vimeo ${p.quality || (p.height + 'p')}`, thumb: vThumb, dur: vDur, height: p.height || 0 });
          }
          const hlsCdn = files.hls && files.hls.cdns;
          if (hlsCdn) {
            const first = Object.values(hlsCdn)[0];
            if (first && first.url) out.push({ url: first.url, kind: 'hls', ext: 'mp4', mediaType: 'video', source: 'vimeo', label: 'Vimeo HLS', thumb: vThumb, dur: vDur });
          }
        }
        for (const t of ((j && j.request && j.request.text_tracks) || [])) {
          if (t && t.url) {
            const su = new URL(t.url, 'https://player.vimeo.com').href;
            out.push({ url: su, kind: 'subtitle', ext: 'srt', mediaType: 'subtitle', source: 'vimeo', label: `字幕 ${t.label || t.lang || ''}`.trim(), lang: t.lang || '' });
          }
        }
        emit(out);
      } catch {}
      return;
    }

    // 3. Dailymotion metadata（含清晰度与字幕）
    if (/dailymotion\.com$/.test(host) && /\/(?:player\/metadata\/video|video)\/[\w]+/i.test(url)) {
      try {
        const j = JSON.parse(text);
        const out = [];
        for (const [q, list] of Object.entries(j.qualities || {})) {
          for (const item of (list || [])) {
            if (!item.url) continue;
            const isHls = (item.type || '').includes('mpegURL') || /\.m3u8/i.test(item.url);
            out.push({ url: item.url, kind: isHls ? 'hls' : 'file', ext: 'mp4', mediaType: '', source: 'dailymotion', label: `Dailymotion ${q}`, height: parseInt(q) || 0 });
          }
        }
        const subs = (j.subtitles && j.subtitles.data) || {};
        for (const [lang, s] of Object.entries(subs)) {
          const su = (s.urls && s.urls[0]) || s.url;
          if (su) out.push({ url: su, kind: 'subtitle', ext: 'srt', mediaType: 'subtitle', source: 'dailymotion', label: `字幕 ${s.label || lang}`, lang });
        }
        emit(out);
      } catch {}
      return;
    }

    // 4. Twitch Clips GraphQL
    if (/twitch\.tv$/.test(host) && /gql\.twitch\.tv\/gql/i.test(url) && text.includes('videoQualities')) {
      try {
        const j = JSON.parse(text);
        const tok = deepFind(j, 'playbackAccessToken')[0];
        const quals = deepFind(j, 'videoQualities')[0] || [];
        if (tok && tok.signature && tok.value) {
          const qs = new URLSearchParams({ sig: tok.signature, token: tok.value }).toString();
          const out = quals.filter((q) => q.sourceURL).map((q) => ({
            url: `${q.sourceURL}?${qs}`, kind: 'file', ext: 'mp4', mediaType: '',
            source: 'twitch', label: `Twitch ${q.quality}p${q.frameRate > 30 ? Math.round(q.frameRate) : ''}`,
            height: parseInt(q.quality) || 0,
          }));
          emit(out);
        }
      } catch {}
      return;
    }

    // 5. SoundCloud audio tracks
    if (/soundcloud\.com$/.test(host) && /api-(?:v2|widget)\.soundcloud\.com/i.test(url)) {
      try {
        const j = JSON.parse(text);
        const tracks = Array.isArray(j) ? j : (j.tracks || j.collection || [j]);
        const out = [];
        for (const tr of tracks) {
          const tcs = tr && tr.media && tr.media.transcodings;
          if (!Array.isArray(tcs)) continue;
          for (const tc of tcs) {
            if (!tc.url) continue;
            const isHls = tc.format && tc.format.protocol === 'hls';
            out.push({
              url: tc.url, kind: isHls ? 'hls' : 'file', ext: 'mp3', mediaType: 'audio',
              source: 'soundcloud', label: `SoundCloud ${(tr.title || '音频').slice(0, 28)}`,
            });
          }
        }
        emit(out);
      } catch {}
      return;
    }

    // 6. Bilibili：字幕 API + 视频详情 view API（SPA 切视频时更新准确封面/标题）+ 全清晰度 playurl（严格校验 bvid 防侧边栏预加载混入）
    if (/bilibili\.(?:com|tv)$/.test(host)) {
      if (/\/x\/web-interface\/view(?:\?|$)/i.test(url)) {
        try {
          const j = JSON.parse(text);
          const d = j && j.data;
          if (d && d.bvid) {
            let pic = d.pic || '';
            if (pic.startsWith('//')) pic = 'https:' + pic;
            if (pic.startsWith('http://')) pic = 'https://' + pic.slice(7);
            biliViewCache[d.bvid.toLowerCase()] = { title: d.title || '', pic, dur: d.duration || 0, bvid: d.bvid };
          }
        } catch {}
        return;
      }
      if (/\/x\/player\/(?:wbi\/)?v2\?/i.test(url)) {
        try {
          const reqBvid = biliBvidFromUrl(url);
          const pageBvid = biliPageBvid();
          if (reqBvid && pageBvid && reqBvid !== pageBvid) return;
          const j = JSON.parse(text);
          const subs = j && j.data && j.data.subtitle && j.data.subtitle.subtitles;
          if (Array.isArray(subs) && subs.length) {
            const out = subs.filter((s) => s.subtitle_url).map((s) => {
              const su = s.subtitle_url.startsWith('//') ? 'https:' + s.subtitle_url : s.subtitle_url;
              return {
                url: su, kind: 'subtitle', ext: 'srt', mediaType: 'subtitle',
                source: 'bilibili', label: `B站字幕 ${s.lan_doc || s.lan || ''}`.trim(), lang: s.lan || '',
              };
            });
            emit(out);
          }
        } catch {}
        return;
      }
      if (/\/(?:x\/player\/(?:wbi\/)?playurl|pgc\/player\/web\/(?:v2\/)?playurl)\?/i.test(url)) {
        try {
          const reqBvid = biliBvidFromUrl(url);
          const pageBvid = biliPageBvid();
          // 关键：忽略侧边栏悬停预览 / “接下来播放” 预加载的其它视频 playurl，防止串台！
          if (reqBvid && pageBvid && reqBvid !== pageBvid) return;
          emitBiliPlayinfo(JSON.parse(text));
        } catch {}
        return;
      }
    }

    // 7. Naver VOD
    if (/naver\.com$/.test(host) && /apis\.naver\.com\/neonplayer\/vodplay/i.test(url)) {
      try {
        const j = JSON.parse(text);
        const out = [];
        for (const v of ((j && j.videos && j.videos.list) || [])) {
          if (v && v.source) out.push({ url: v.source, kind: 'file', ext: 'mp4', mediaType: '', source: 'naver', label: `Naver ${v.encodingOption ? v.encodingOption.name : ''}`.trim() });
        }
        emit(out);
      } catch {}
    }
  }

  // B站：直接从 window.__playinfo__ / playurl 接口提取当前视频全清晰度（严格校验 bvid，杜绝侧边栏串台与 SPA 旧封面）
  const BILI_QN = { 127: '8K', 126: '杜比视界', 125: 'HDR', 120: '4K', 116: '1080P60', 112: '1080P+', 80: '1080P', 74: '720P60', 64: '720P', 32: '480P', 16: '360P' };
  const BILI_CODEC = { 7: 'H264', 12: 'HEVC', 13: 'AV1' };
  const biliViewCache = {};
  function biliPageBvid() {
    const m = /\/video\/(BV[A-Za-z0-9]+)/i.exec(location.pathname);
    return m ? m[1].toLowerCase() : '';
  }
  function biliBvidFromUrl(rawUrl) {
    try {
      const b = new URL(rawUrl, location.href).searchParams.get('bvid');
      return b ? b.toLowerCase() : '';
    } catch { return ''; }
  }
  function biliMeta() {
    const pageBvid = biliPageBvid();
    if (pageBvid && biliViewCache[pageBvid]) return biliViewCache[pageBvid];
    const st = window.__INITIAL_STATE__ || {};
    const vd = st.videoData || (st.epInfo && { title: st.epInfo.longTitle || st.epInfo.title, pic: st.epInfo.cover, duration: st.epInfo.duration, bvid: st.epInfo.bvid }) || {};
    const initBvid = String(vd.bvid || '').toLowerCase();
    // 只有当 __INITIAL_STATE__ 的 bvid 与当前地址栏一致时才信任其封面，避免 SPA 切视频后沿用上一个视频的旧封面
    const stateMatches = !pageBvid || !initBvid || initBvid === pageBvid;
    let pic = stateMatches ? (vd.pic || '') : '';
    if (!pic && stateMatches) {
      const og = document.querySelector('meta[property="og:image"]');
      if (og && og.content) pic = og.content;
    }
    if (pic && pic.startsWith('//')) pic = 'https:' + pic;
    if (pic && pic.startsWith('http://')) pic = 'https://' + pic.slice(7);
    return {
      title: (stateMatches && vd.title) || document.title || '',
      pic,
      dur: (stateMatches && vd.duration) || 0,
      bvid: pageBvid || initBvid || location.pathname,
    };
  }
  function emitBiliPlayinfo(info, force = false) {
    const data = info && (info.data || info.result || info);
    const dash = data && data.dash;
    if (!dash || (!Array.isArray(dash.video) && !Array.isArray(dash.audio))) return;
    const meta = biliMeta();
    const dur = dash.duration || meta.dur || 0;
    const auds = (dash.audio || []).slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
    const bestAudRaw = auds[0];
    const bestAud = bestAudRaw && (bestAudRaw.baseUrl || bestAudRaw.base_url) ? {
      url: bestAudRaw.baseUrl || bestAudRaw.base_url,
      kind: 'file', ext: 'm4a', size: dur && bestAudRaw.bandwidth ? Math.round((dur * bestAudRaw.bandwidth) / 8) : 0,
      mediaType: 'audio', suffix: '.audio', label: `B站 ${Math.round((bestAudRaw.bandwidth || 128000) / 1000)}k AAC`,
      source: 'bilibili', forceFetch: true, thumb: meta.pic, dur,
      dedupKey: `bili|${meta.bvid}|a|${bestAudRaw.id}`, pageTitle: meta.title,
    } : null;
    const out = [];
    if (bestAud) out.push(bestAud);
    const seenV = new Set();
    for (const v of (dash.video || [])) {
      const u = v.baseUrl || v.base_url;
      if (!u) continue;
      const qn = BILI_QN[v.id] || (v.height ? `${v.height}p` : String(v.id));
      const codec = BILI_CODEC[v.codecid] || (String(v.codecs || '').startsWith('av01') ? 'AV1' : String(v.codecs || '').startsWith('hev') ? 'HEVC' : 'H264');
      const k = `${v.id}_${codec}`;
      if (seenV.has(k)) continue;
      seenV.add(k);
      const estSz = dur && v.bandwidth ? Math.round((dur * v.bandwidth) / 8) : 0;
      out.push({
        url: u, kind: 'file', ext: 'mp4', size: estSz, mediaType: 'video',
        suffix: `_${qn}_${codec}`, label: `B站 ${qn} ${codec}`,
        thumb: meta.pic, dur, width: v.width || 0, height: v.height || 0, bitrate: v.bandwidth || 0,
        pairedAudio: bestAud, forceFetch: true, source: 'bilibili',
        dedupKey: `bili|${meta.bvid}|v|${k}`, pageTitle: meta.title,
      });
    }
    emit(out, force);
  }
  if (/bilibili\.(?:com|tv)$/.test(host)) {
    window.__vgBiliRescan = () => { if (window.__playinfo__) emitBiliPlayinfo(window.__playinfo__, true); };
    const bootBili = () => { if (window.__playinfo__) emitBiliPlayinfo(window.__playinfo__); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(bootBili, 400));
    else setTimeout(bootBili, 400);
    window.addEventListener('load', () => setTimeout(bootBili, 1000));
  }

  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open, origSend = XHR.send;
  XHR.open = function (m, u) { this.__vgU = String(u || ''); return origOpen.apply(this, arguments); };
  XHR.send = function () {
    this.addEventListener('readystatechange', function () {
      if (this.readyState === 4) {
        try { if (typeof this.responseText === 'string') handleResponse(this.responseURL || this.__vgU, this.responseText); } catch {}
      }
    });
    return origSend.apply(this, arguments);
  };

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      const u = typeof input === 'string' ? input : (input && input.url) || '';
      const p = origFetch.apply(this, arguments);
      p.then((res) => {
        if (!res || !res.clone) return;
        const ct = (res.headers && res.headers.get('content-type')) || '';
        if (ct.includes('json') || ct.includes('text')) {
          res.clone().text().then((t) => handleResponse(res.url || u, t)).catch(() => {});
        }
      }).catch(() => {});
      return p;
    };
  }
})();
