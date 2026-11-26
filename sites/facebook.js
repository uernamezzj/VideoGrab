/* VideoGrab Facebook 适配器（MAIN world，仅匹配 facebook.com / fb.watch）。 */
(() => {
  if (window.__vgFbLoaded) return;
  window.__vgFbLoaded = true;

  const emit = (items) => {
    if (items && items.length) window.dispatchEvent(new CustomEvent('vg-site-media', { detail: { items } }));
  };

  function unescJsonStr(s) {
    try { return JSON.parse('"' + s.replace(/"/g, '\\"') + '"'); } catch {
      return s.replace(/\\\//g, '/').replace(/\\u0025/gi, '%').replace(/\\u0026/gi, '&').replace(/\\u003C/gi, '<').replace(/\\u003E/gi, '>');
    }
  }

  const FIELD_RE = /"(progressive_url|browser_native_hd_url|browser_native_sd_url|playable_url_quality_hd|playable_url|hd_src_no_ratelimit|sd_src_no_ratelimit|hd_src|sd_src|dash_manifest|dash_manifest_url|manifest_xml|manifest_url)"\s*:\s*"((?:[^"\\]|\\.)+)"/g;

  function extractFromText(text) {
    if (!text || text.length < 40) return;
    if (!/(?:playable_url|browser_native_|progressive_url|dash_manifest|hd_src|sd_src|manifest_xml)/.test(text)) return;
    const out = [];
    const seen = new Set();
    let m;
    FIELD_RE.lastIndex = 0;
    while ((m = FIELD_RE.exec(text))) {
      const k = m[1];
      const val = unescJsonStr(m[2]);
      if (!val) continue;
      if (k === 'dash_manifest' || k === 'manifest_xml') {
        if (val.includes('<MPD') || val.includes('<Representation')) {
          const sig = 'fb_mpd_' + val.length + '_' + val.slice(0, 64);
          if (!seen.has(sig)) {
            seen.add(sig);
            out.push({ mpdXml: val, source: 'facebook', label: 'Facebook DASH', dedupKey: sig });
          }
        }
        continue;
      }
      if (!/^https?:\/\//i.test(val) || seen.has(val)) continue;
      seen.add(val);
      if (k === 'dash_manifest_url' || k === 'manifest_url') {
        out.push({ url: val, kind: 'dash', ext: 'mp4', mediaType: 'video', source: 'facebook', label: 'Facebook DASH' });
      } else {
        const isHd = /hd/i.test(k);
        out.push({
          url: val, kind: 'file', ext: 'mp4', mediaType: '',
          source: 'facebook', label: isHd ? 'FB 高清 HD' : 'FB 标清 SD',
          height: isHd ? 1080 : 480, suffix: isHd ? '_HD' : '_SD',
        });
      }
    }
    emit(out);
  }

  // 1. 拦截 XHR /api/graphql/ 响应
  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open, origSend = XHR.send;
  XHR.open = function (m, u) { this.__vgM = m; this.__vgU = String(u || ''); return origOpen.apply(this, arguments); };
  XHR.send = function () {
    this.addEventListener('readystatechange', function () {
      if (this.readyState === 4 && /\/api\/graphql/i.test(this.__vgU || this.responseURL || '')) {
        try { if (typeof this.responseText === 'string') extractFromText(this.responseText); } catch {}
      }
    });
    return origSend.apply(this, arguments);
  };

  // 2. 拦截 fetch /api/graphql/
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      const u = typeof input === 'string' ? input : (input && input.url) || '';
      const p = origFetch.apply(this, arguments);
      if (/\/api\/graphql/i.test(u)) {
        p.then((res) => res && res.clone && res.clone().text().then(extractFromText).catch(() => {})).catch(() => {});
      }
      return p;
    };
  }

  // 3. 首屏静态 JSON <script> 扫描（Reels / Watch 直达页）
  function scanScripts() {
    document.querySelectorAll('script[type="application/json"], script:not([src])').forEach((s) => {
      if (s.__vgScanned) return;
      const t = s.textContent || '';
      if (t.length > 200 && /(?:browser_native_|playable_url|dash_manifest)/.test(t)) {
        s.__vgScanned = true;
        extractFromText(t);
      }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(scanScripts, 600));
  else setTimeout(scanScripts, 600);
  window.addEventListener('load', () => setTimeout(scanScripts, 1200));
})();
