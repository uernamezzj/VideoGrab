/* VideoGrab Instagram 适配器（MAIN world，仅匹配 instagram.com）。
 * 支持：GraphQL/API + 首屏 JSON + React props，自动继承父节点封面/标题/作者/时长，1 视频 1 最佳画质去重，当前播放自动置顶。 */
(() => {
  if (window.__vgIgLoaded) return;
  window.__vgIgLoaded = true;

  const emit = (items) => {
    if (items && items.length) window.dispatchEvent(new CustomEvent('vg-site-media', { detail: { items } }));
  };

  function urlKey(u) {
    try {
      const segs = new URL(u).pathname.split('/').filter(Boolean);
      return segs[segs.length - 1] || u;
    } catch { return u; }
  }

  function pickThumb(obj) {
    if (!obj || typeof obj !== 'object') return '';
    if (obj.image_versions2 && Array.isArray(obj.image_versions2.candidates) && obj.image_versions2.candidates[0] && obj.image_versions2.candidates[0].url) {
      return obj.image_versions2.candidates[0].url;
    }
    if (Array.isArray(obj.display_resources) && obj.display_resources.length) {
      const last = obj.display_resources[obj.display_resources.length - 1];
      if (last && last.src) return last.src;
    }
    for (const k of ['thumbnail_url', 'display_url', 'cover_frame_url', 'poster', 'preview_url']) {
      if (typeof obj[k] === 'string' && /^https?:\/\//i.test(obj[k])) return obj[k];
    }
    return '';
  }

  function pickCaption(obj) {
    if (!obj || typeof obj !== 'object') return '';
    if (obj.caption && typeof obj.caption.text === 'string' && obj.caption.text.trim()) return obj.caption.text.trim();
    if (typeof obj.caption === 'string' && obj.caption.trim()) return obj.caption.trim();
    const edges = obj.edge_media_to_caption && obj.edge_media_to_caption.edges;
    if (Array.isArray(edges) && edges[0] && edges[0].node && edges[0].node.text) return edges[0].node.text.trim();
    return '';
  }

  function pickAuthor(obj) {
    if (!obj || typeof obj !== 'object') return '';
    const u = (obj.user && obj.user.username) || (obj.owner && obj.owner.username) || obj.username || '';
    return typeof u === 'string' ? u : '';
  }

  function currentReelCode() {
    const m = /\/(?:reels?|p)\/([A-Za-z0-9_-]+)/.exec(location.pathname);
    return m ? m[1] : '';
  }

  function collectFromObj(root, out, seen, depth = 0, ctx = {}) {
    if (!root || typeof root !== 'object' || depth > 14) return;
    if (Array.isArray(root)) {
      for (let i = 0; i < root.length && i < 80; i++) collectFromObj(root[i], out, seen, depth + 1, ctx);
      return;
    }
    const nextCtx = {
      thumb: pickThumb(root) || ctx.thumb || '',
      caption: pickCaption(root) || ctx.caption || '',
      author: pickAuthor(root) || ctx.author || '',
      code: (typeof root.code === 'string' && root.code) || (typeof root.shortcode === 'string' && root.shortcode) || ctx.code || '',
      dur: Number(root.video_duration || root.videoDuration || 0) || ctx.dur || 0,
    };
    const activeCode = currentReelCode();
    const isActive = !!(nextCtx.code && activeCode && nextCtx.code === activeCode);
    const title = (nextCtx.caption ? nextCtx.caption.replace(/\s+/g, ' ').slice(0, 56) : (nextCtx.author ? `@${nextCtx.author} 的视频` : 'Instagram 视频'));

    if (Array.isArray(root.video_versions) && root.video_versions.length) {
      // 同一条 Reel 只保留最高分辨率的最佳版本
      const best = root.video_versions
        .filter((v) => v && typeof v.url === 'string' && /^https?:\/\//i.test(v.url))
        .sort((a, b) => ((b.height || 0) - (a.height || 0)) || ((b.width || 0) - (a.width || 0)))[0];
      if (best) {
        const vk = urlKey(best.url);
        const dk = nextCtx.code ? `ig|${nextCtx.code}` : `ig|${vk}`;
        if (!seen.has(dk)) {
          seen.add(dk);
          const h = best.height || 0;
          out.push({
            url: best.url, kind: 'file', ext: 'mp4', mediaType: '',
            source: 'instagram', label: title,
            author: nextCtx.author ? `@${nextCtx.author}` : '',
            thumb: nextCtx.thumb, dur: Math.round(nextCtx.dur || 0),
            qualityTag: h ? `${h}p` : '', height: h,
            awemeId: nextCtx.code, vidKey: vk, isActive,
            dedupKey: dk, pageTitle: title,
          });
        }
      }
    }

    for (const k of ['sdSrc', 'videoUrl', 'video_url']) {
      const u = root[k];
      if (typeof u === 'string' && /^https?:\/\//i.test(u)) {
        const vk = urlKey(u);
        const dk = nextCtx.code ? `ig|${nextCtx.code}` : `ig|${vk}`;
        if (!seen.has(dk)) {
          seen.add(dk);
          out.push({
            url: u, kind: 'file', ext: 'mp4', mediaType: '',
            source: 'instagram', label: title,
            author: nextCtx.author ? `@${nextCtx.author}` : '',
            thumb: nextCtx.thumb, dur: Math.round(nextCtx.dur || 0),
            awemeId: nextCtx.code, vidKey: vk, isActive,
            dedupKey: dk, pageTitle: title,
          });
        }
      }
    }

    const dash = root.video_dash_manifest || root.dash_manifest;
    if (typeof dash === 'string' && (dash.includes('<MPD') || dash.includes('<Representation'))) {
      const sig = 'ig_mpd_' + (nextCtx.code || dash.length + '_' + dash.slice(0, 64));
      if (!seen.has(sig)) {
        seen.add(sig);
        out.push({ mpdXml: dash, source: 'instagram', label: title, thumb: nextCtx.thumb, dedupKey: sig });
      }
    }

    for (const k of Object.keys(root)) {
      const v = root[k];
      if (v && typeof v === 'object') collectFromObj(v, out, seen, depth + 1, nextCtx);
    }
  }

  function parseJsonText(text) {
    if (!text || (!text.includes('video_versions') && !text.includes('video_dash_manifest') && !text.includes('video_url'))) return;
    try {
      const out = [];
      collectFromObj(JSON.parse(text), out, new Set(), 0, {});
      emit(out);
    } catch {}
  }

  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open, origSend = XHR.send;
  XHR.open = function (m, u) { this.__vgU = String(u || ''); return origOpen.apply(this, arguments); };
  XHR.send = function () {
    this.addEventListener('readystatechange', function () {
      const u = this.__vgU || this.responseURL || '';
      if (this.readyState === 4 && /\/(graphql\/query|api\/v1\/)/i.test(u)) {
        try { if (typeof this.responseText === 'string') parseJsonText(this.responseText); } catch {}
      }
    });
    return origSend.apply(this, arguments);
  };

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      const u = typeof input === 'string' ? input : (input && input.url) || '';
      const p = origFetch.apply(this, arguments);
      if (/\/(graphql\/query|api\/v1\/)/i.test(u)) {
        p.then((res) => res && res.clone && res.clone().text().then(parseJsonText).catch(() => {})).catch(() => {});
      }
      return p;
    };
  }

  function findActiveInfo(targetV) {
    let v = targetV;
    if (!v) {
      const vids = [...document.querySelectorAll('video')];
      v = vids.find((x) => !x.paused && x.readyState >= 2) || vids[0];
    }
    const src = (v && (v.currentSrc || v.src)) || '';
    return { awemeId: currentReelCode(), src, vidKey: urlKey(src) };
  }
  window.__vgGetActive = () => findActiveInfo(null);
  document.addEventListener('play', (e) => {
    if (e.target && e.target.tagName === 'VIDEO') {
      const info = findActiveInfo(e.target);
      if (info.awemeId || info.src) window.dispatchEvent(new CustomEvent('vg-site-active', { detail: info }));
    }
  }, true);

  function scanPage() {
    const out = [], seen = new Set();
    document.querySelectorAll('video').forEach((vid) => {
      let el = vid;
      const vPoster = vid.poster || '';
      for (let step = 0; el && step < 12; step++, el = el.parentElement) {
        const pk = Object.keys(el).find((k) => k.includes('reactProps'));
        if (!pk) continue;
        try {
          const props = el[pk] && el[pk].children ? el[pk].children.props : el[pk];
          collectFromObj(props, out, seen, 0, { thumb: vPoster });
        } catch {}
      }
    });
    document.querySelectorAll('script[type="application/json"]').forEach((s) => {
      if (s.__vgScanned) return;
      const t = s.textContent || '';
      if (t.includes('video_versions') || t.includes('video_dash_manifest')) {
        s.__vgScanned = true;
        parseJsonText(t);
      }
    });
    emit(out);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(scanPage, 800));
  else setTimeout(scanPage, 800);
  window.addEventListener('load', () => setTimeout(scanPage, 1500));
})();
