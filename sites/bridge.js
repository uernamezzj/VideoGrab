/* VideoGrab 站点适配器桥接脚本（ISOLATED world，仅在已适配的大站域名加载，零全局开销）。 */
(() => {
  if (window.__vgBridgeLoaded) return;
  window.__vgBridgeLoaded = true;

  const sent = new Set();
  function forward(detail) {
    if (!detail || !Array.isArray(detail.items) || !detail.items.length) return;
    const fresh = [];
    for (const it of detail.items) {
      if (!it || (!it.url && !it.mpdXml)) continue;
      const key = it.dedupKey || (it.url ? it.url.split('#')[0] : 'mpd:' + (it.mpdXml || '').slice(0, 120));
      // 若带 isActive 或 force 标记允许重新上报
      if (sent.has(key) && !it.isActive && !detail.force) continue;
      sent.add(key);
      fresh.push(it);
    }
    if (!fresh.length) return;
    chrome.runtime.sendMessage({
      target: 'bg',
      type: 'siteMedia',
      items: fresh,
      pageUrl: location.href,
      pageTitle: document.title || '',
    }).catch(() => {});
  }

  function forwardActive(detail) {
    if (!detail || (!detail.awemeId && !detail.src && !detail.vidKey)) return;
    chrome.runtime.sendMessage({
      target: 'bg',
      type: 'setActiveMedia',
      awemeId: detail.awemeId || '',
      src: detail.src || '',
      vidKey: detail.vidKey || '',
    }).catch(() => {});
  }

  window.addEventListener('vg-site-media', (e) => forward(e && e.detail));
  document.addEventListener('vg-site-media', (e) => forward(e && e.detail));
  window.addEventListener('vg-site-active', (e) => forwardActive(e && e.detail));
})();
