/* VideoGrab TikTok & 抖音适配器（MAIN world，仅匹配 tiktok.com / douyin.com）。
 * 特性：1视频1条最佳无水印直链（杜绝几百条碎片）、自动提取封面缩略图/标题/作者/时长、自动识别当前正在播放的视频并置顶。 */
(() => {
  if (window.__vgTtLoaded) return;
  window.__vgTtLoaded = true;

  const isDouyin = /(^|\.)douyin\.com$/i.test(location.hostname);
  const tagName = isDouyin ? '抖音' : 'TikTok';
  const srcName = isDouyin ? 'douyin' : 'tiktok';

  const emit = (items) => {
    if (items && items.length) window.dispatchEvent(new CustomEvent('vg-site-media', { detail: { items } }));
  };

  function urlKey(u) {
    try {
      const p = new URL(u).pathname;
      const segs = p.split('/').filter(Boolean);
      return segs[segs.length - 1] || p;
    } catch { return ''; }
  }

  function pickCover(vid) {
    if (!vid || typeof vid !== 'object') return '';
    for (const c of [vid.cover, vid.origin_cover, vid.originCover, vid.dynamic_cover, vid.dynamicCover, vid.reflow_cover]) {
      if (typeof c === 'string' && /^https?:\/\//i.test(c)) return c;
      if (c && Array.isArray(c.url_list) && c.url_list.length) {
        const u = c.url_list.find((x) => typeof x === 'string' && /^https?:\/\//i.test(x) && !/\.heic(\?|$)/i.test(x)) || c.url_list[0];
        if (u && /^https?:\/\//i.test(u)) return u;
      }
    }
    return '';
  }

  function pickBestVideo(vid) {
    const candidates = [];
    const rates = vid.bitrateInfo || vid.bit_rate || [];
    for (const b of rates) {
      const pa = b.PlayAddr || b.play_addr || {};
      const urls = pa.UrlList || pa.url_list || [];
      const u = urls.find((x) => typeof x === 'string' && /^https?:\/\//i.test(x) && !/byteeffecttos|effectcdn/i.test(x));
      if (!u) continue;
      const h = b.Height || pa.height || pa.Height || vid.height || 0;
      const w = b.Width || pa.width || pa.Width || vid.width || 0;
      const bw = b.Bitrate || b.bit_rate || 0;
      const sz = parseInt(pa.DataSize || pa.data_size || '0') || 0;
      const isH265 = !!(b.is_h265 || b.CodecType === 1 || /h265|hevc|bytevc1/i.test(String(b.GearName || b.gear_name || '')));
      candidates.push({ url: u, h, w, bw, sz, isH265, uri: pa.uri || pa.Uri || '' });
    }
    if (candidates.length) {
      // 同清晰度优先 H264（全平台通用可播），按清晰度高→低、码率高→低选出唯一最佳直链
      candidates.sort((a, b) => {
        if (b.h !== a.h) return b.h - a.h;
        if (a.isH265 !== b.isH265) return a.isH265 ? 1 : -1;
        return b.bw - a.bw;
      });
      return candidates[0];
    }
    const fallbackUrls = [];
    if (vid.play_addr && Array.isArray(vid.play_addr.url_list)) fallbackUrls.push(...vid.play_addr.url_list);
    if (typeof vid.playAddr === 'string') fallbackUrls.push(vid.playAddr);
    if (typeof vid.downloadAddr === 'string') fallbackUrls.push(vid.downloadAddr);
    const u = fallbackUrls.find((x) => typeof x === 'string' && /^https?:\/\//i.test(x) && !/byteeffecttos|effectcdn/i.test(x));
    if (!u) return null;
    return {
      url: u,
      h: vid.height || (vid.play_addr && vid.play_addr.height) || 0,
      w: vid.width || (vid.play_addr && vid.play_addr.width) || 0,
      bw: vid.bitrate || 0,
      sz: parseInt(vid.size || (vid.play_addr && vid.play_addr.data_size) || '0') || 0,
      uri: (vid.play_addr && vid.play_addr.uri) || '',
    };
  }

  function getActiveIds() {
    const ids = new Set();
    const m1 = /\/video\/(\d+)/.exec(location.pathname);
    if (m1) ids.add(m1[1]);
    try {
      const mid = new URLSearchParams(location.search).get('modal_id');
      if (mid) ids.add(mid);
    } catch {}
    return ids;
  }

  function extractItem(item, out, seen, forceActive = false) {
    if (!item || typeof item !== 'object') return;
    const vid = item.video;
    const awemeId = String(item.aweme_id || item.awemeId || item.id || '');
    const author = (item.author && (item.author.nickname || item.author.uniqueId || item.author.unique_id)) || '';
    const rawDesc = String(item.desc || '').replace(/\s+/g, ' ').trim();
    const title = (rawDesc || (author ? `@${author} 的视频` : `${tagName} 视频`)).slice(0, 60);
    const activeIds = getActiveIds();
    const isActive = forceActive || (awemeId && activeIds.has(awemeId));

    if (vid && typeof vid === 'object') {
      const best = pickBestVideo(vid);
      if (best && best.url) {
        const dedupKey = awemeId ? `${srcName}|v|${awemeId}` : `${srcName}|v|${urlKey(best.url)}`;
        if (!seen.has(dedupKey)) {
          seen.add(dedupKey);
          const rawDur = Number(vid.duration || item.duration || 0);
          const dur = rawDur > 1000 ? Math.round(rawDur / 1000) : Math.round(rawDur);
          const resTag = best.h ? `${best.h}p` : '';
          out.push({
            url: best.url,
            kind: 'file',
            ext: 'mp4',
            size: best.sz || 0,
            mediaType: '',
            source: srcName,
            label: title,
            author: author ? `@${author}` : '',
            thumb: pickCover(vid),
            dur,
            width: best.w || 0,
            height: best.h || 0,
            bitrate: best.bw || 0,
            awemeId,
            vidKey: best.uri || urlKey(best.url),
            qualityTag: resTag,
            isActive: !!isActive,
            dedupKey,
            pageTitle: title,
            forceFetch: true,
          });
        }
      }

      // TikTok 字幕轨
      const subs = vid.subtitleInfos || (vid.claInfo && vid.claInfo.captionInfos) || [];
      for (const s of subs) {
        const su = s.Url || s.url || (Array.isArray(s.urlList) && s.urlList[0]);
        if (!su || !/^https?:\/\//i.test(su)) continue;
        const lang = s.LanguageCodeName || s.language || 'sub';
        const sk = `${srcName}|sub|${awemeId || urlKey(su)}|${lang}`;
        if (seen.has(sk)) continue;
        seen.add(sk);
        out.push({
          url: su, kind: 'subtitle', ext: 'srt', mediaType: 'subtitle',
          source: srcName, label: `${title.slice(0, 24)} · 字幕 (${lang})`, lang,
          dedupKey: sk, pageTitle: title,
        });
      }
    }

    // 原声配乐（仅保留非空且按 music.id 去重）
    const mu = item.music && (item.music.playUrl || (item.music.play_url && (item.music.play_url.uri || (item.music.play_url.url_list && item.music.play_url.url_list[0]))));
    if (typeof mu === 'string' && /^https?:\/\//i.test(mu)) {
      const mid = String((item.music && (item.music.id_str || item.music.id)) || urlKey(mu));
      const mk = `${srcName}|a|${mid}`;
      if (!seen.has(mk)) {
        seen.add(mk);
        const mTitle = (item.music && item.music.title) || (author ? `@${author} 原声` : '原声音频');
        out.push({
          url: mu, kind: 'file', ext: 'mp3', mediaType: 'audio',
          source: srcName, label: `${tagName}原声：${String(mTitle).slice(0, 36)}`,
          author: author ? `@${author}` : '',
          thumb: pickCover(vid),
          awemeId,
          isActive: false,
          dedupKey: mk, suffix: '.audio', pageTitle: mTitle, forceFetch: true,
        });
      }
    }
  }

  function walkObj(obj, out, seen, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 10) return;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length && i < 40; i++) walkObj(obj[i], out, seen, depth + 1);
      return;
    }
    if (obj.video && (obj.video.playAddr || obj.video.bitrateInfo || obj.video.play_addr || obj.video.bit_rate)) {
      extractItem(obj, out, seen, false);
      return;
    }
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (v && typeof v === 'object') walkObj(v, out, seen, depth + 1);
    }
  }

  function handleJson(text) {
    if (!text || (!text.includes('playAddr') && !text.includes('bitrateInfo') && !text.includes('play_addr') && !text.includes('bit_rate'))) return;
    try {
      const out = [];
      walkObj(JSON.parse(text), out, new Set());
      emit(out);
    } catch {}
  }

  const API_RE = /\/(api\/(?:item|recommend|post|search|creator|related)|aweme\/v1\/web\/)/i;
  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open, origSend = XHR.send;
  XHR.open = function (m, u) { this.__vgU = String(u || ''); return origOpen.apply(this, arguments); };
  XHR.send = function () {
    this.addEventListener('readystatechange', function () {
      if (this.readyState === 4 && API_RE.test(this.__vgU || this.responseURL || '')) {
        try { if (typeof this.responseText === 'string') handleJson(this.responseText); } catch {}
      }
    });
    return origSend.apply(this, arguments);
  };

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      const u = typeof input === 'string' ? input : (input && input.url) || '';
      const p = origFetch.apply(this, arguments);
      if (API_RE.test(u)) {
        p.then((res) => res && res.clone && res.clone().text().then(handleJson).catch(() => {})).catch(() => {});
      }
      return p;
    };
  }

  // 查找当前正在播放 / 屏幕正中的 <video>，提取其 awemeId 与 src 通知后台置顶
  function findActiveVideoInfo(targetVideo) {
    let v = targetVideo;
    if (!v) {
      const activeSlide = document.querySelector('[data-e2e="feed-active-video"] video');
      if (activeSlide) v = activeSlide;
    }
    if (!v) {
      const vids = [...document.querySelectorAll('video')];
      v = vids.find((x) => !x.paused && x.readyState >= 2 && x.offsetWidth > 100);
      if (!v) {
        let bestArea = 0;
        const vh = window.innerHeight || 800;
        for (const x of vids) {
          const r = x.getBoundingClientRect();
          const ih = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
          const area = ih * Math.max(0, r.width);
          if (area > bestArea) { bestArea = area; v = x; }
        }
      }
    }
    let awemeId = [...getActiveIds()][0] || '';
    let src = (v && (v.currentSrc || v.src || (v.querySelector('source') && v.querySelector('source').src))) || '';
    if (v) {
      // 向上查找 React Fiber 里的 awemeInfo / item，同时补抓漏掉的数据
      let el = v;
      for (let i = 0; el && i < 14; i++, el = el.parentElement) {
        const fk = Object.keys(el).find((k) => k.includes('reactFiber') || k.includes('reactProps'));
        if (!fk) continue;
        try {
          let f = el[fk];
          for (let j = 0; f && j < 10; j++, f = f.return) {
            const p = f.pendingProps || f.memoizedProps || f;
            const cand = p && (p.awemeInfo || p.aweme || p.item || p.videoData || p.data);
            if (cand && typeof cand === 'object' && (cand.aweme_id || cand.awemeId || cand.id) && cand.video) {
              awemeId = String(cand.aweme_id || cand.awemeId || cand.id);
              const out = [];
              extractItem(cand, out, new Set(), true);
              emit(out);
              break;
            }
          }
          if (awemeId) break;
        } catch {}
      }
    }
    return { awemeId, src, vidKey: urlKey(src) };
  }

  function notifyActive(targetVideo) {
    const info = findActiveVideoInfo(targetVideo);
    if (info.awemeId || info.src) {
      window.dispatchEvent(new CustomEvent('vg-site-active', { detail: info }));
    }
  }

  // 监听任意 <video> 开始播放，实时把当前播放视频置顶
  document.addEventListener('play', (e) => {
    if (e.target && e.target.tagName === 'VIDEO') notifyActive(e.target);
  }, true);

  // 供 popup 扫描时即时查询当前屏幕正在看的视频
  window.__vgGetActive = () => findActiveVideoInfo(null);

  function scanPage() {
    for (const id of ['__UNIVERSAL_DATA_FOR_REHYDRATION__', 'SIGI_STATE', 'RENDER_DATA']) {
      const el = document.getElementById(id);
      if (el && el.textContent) {
        let t = el.textContent;
        if (id === 'RENDER_DATA') { try { t = decodeURIComponent(t); } catch {} }
        handleJson(t);
      }
    }
    notifyActive(null);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(scanPage, 800));
  else setTimeout(scanPage, 800);
  window.addEventListener('load', () => setTimeout(scanPage, 1500));
})();
