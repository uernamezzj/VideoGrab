const $ = (id) => document.getElementById(id);
const bg = (m) => chrome.runtime.sendMessage({ target: 'bg', ...m });
let tab = null;
let lastBytes = {};
let lastItemsSig = '';
let allItems = [];
let visibleItems = [];
let activeFilter = 'all';
let pageThumb = '';
let videoThumbs = {};

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmtSize(n) {
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < 3) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + u[i];
}
function fmtDur(sec) {
  sec = Math.round(Number(sec) || 0);
  if (!sec || sec < 1) return '';
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
function nameOf(url) {
  try {
    const p = new URL(url).pathname.split('/').filter(Boolean).pop() || new URL(url).hostname;
    return decodeURIComponent(p);
  } catch { return url; }
}

function itemCat(it) {
  if (it.kind === 'subtitle' || it.mediaType === 'subtitle') return 'subtitle';
  if (it.mediaType === 'audio' || /^(mp3|m4a|aac|ogg|opus|wav|flac|weba)$/i.test(it.ext || '')) return 'audio';
  return 'video';
}

// ---- 设置 ----
async function loadPrefs() {
  const p = (await chrome.storage.local.get('prefs')).prefs || {};
  $('quality').value = p.quality || 'best';
  $('concurrency').value = String(p.concurrency || 8);
}
function savePrefs() {
  chrome.storage.local.set({ prefs: { quality: $('quality').value, concurrency: +$('concurrency').value } });
}
$('settingsBtn').onclick = () => { $('settings').hidden = !$('settings').hidden; };
$('quality').onchange = savePrefs;
$('concurrency').onchange = savePrefs;

// ---- 页面 DOM 扫描：video / audio / source / track(字幕) / 首帧与封面抓图 / 直链 ----
async function scanDom() {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => {
        const out = new Set();
        const tracks = [];
        const thumbs = {};
        let bestPageThumb = '';
        const add = (u) => { if (u && !/^(blob|data):/.test(u)) { try { out.add(new URL(u, location.href).href); } catch {} } };
        const snapVideo = (v) => {
          if (v.poster) { try { return new URL(v.poster, location.href).href; } catch {} }
          if (v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0) {
            try {
              const c = document.createElement('canvas');
              c.width = 160;
              c.height = Math.max(60, Math.round((160 * v.videoHeight) / v.videoWidth));
              c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
              return c.toDataURL('image/jpeg', 0.65);
            } catch {}
          }
          return '';
        };
        document.querySelectorAll('video').forEach((v) => {
          add(v.currentSrc); add(v.src);
          const t = snapVideo(v);
          if (t) {
            if (!bestPageThumb) bestPageThumb = t;
            if (v.currentSrc && !/^(blob|data):/.test(v.currentSrc)) thumbs[v.currentSrc] = t;
            if (v.src && !/^(blob|data):/.test(v.src)) thumbs[v.src] = t;
          }
        });
        document.querySelectorAll('audio,source').forEach((e) => { add(e.currentSrc); add(e.src); });
        if (!bestPageThumb) {
          const og = document.querySelector('meta[property="og:image"], meta[name="twitter:image"], meta[itemprop="thumbnailUrl"]');
          if (og && og.content) { try { bestPageThumb = new URL(og.content, location.href).href; } catch {} }
        }
        document.querySelectorAll('track[src]').forEach((t) => {
          const kind = (t.kind || 'subtitles').toLowerCase();
          if (kind === 'metadata' || kind === 'chapters') return;
          try {
            const url = new URL(t.src, location.href).href;
            if (!/^(blob|data):/.test(url)) tracks.push({ url, lang: t.srclang || '', label: t.label || (t.srclang ? `字幕 (${t.srclang})` : '页面字幕') });
          } catch {}
        });
        document.querySelectorAll('a[href]').forEach((a) => {
          if (/\.(mp4|m4v|webm|mkv|mov|flv|mp3|m4a|aac|ogg|wav|flac|m3u8|mpd|vtt|srt|ass|ssa)(\?|#|$)/i.test(a.pathname + a.search)) add(a.href);
        });
        return { urls: [...out], tracks, thumbs, pageThumb: bestPageThumb };
      },
    });
    for (const r of res) {
      if (!r || !r.result) continue;
      if (r.result.thumbs) Object.assign(videoThumbs, r.result.thumbs);
      if (r.result.pageThumb && !pageThumb) pageThumb = r.result.pageThumb;
    }
    const urls = [...new Set(res.flatMap((r) => (r.result && r.result.urls) || []))];
    const tracks = res.flatMap((r) => (r.result && r.result.tracks) || []);
    const tabHost = new URL(tab.url || 'http://x').hostname;
    const isFeedSite = /(?:^|\.)(?:douyin|tiktok|instagram)\.com$/i.test(tabHost);
    const isBili = /(?:^|\.)bilibili\.(?:com|tv)$/i.test(tabHost);
    if (isFeedSite) {
      try {
        const act = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: () => (typeof window.__vgGetActive === 'function' ? window.__vgGetActive() : null),
        });
        const info = act && act[0] && act[0].result;
        if (info && (info.awemeId || info.src || info.vidKey)) {
          await bg({ type: 'setActiveMedia', tabId: tab.id, awemeId: info.awemeId, src: info.src, vidKey: info.vidKey });
        }
      } catch {}
      if (tracks.length) await bg({ type: 'addItems', tabId: tab.id, urls: [], tracks });
    } else {
      if (isBili) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            world: 'MAIN',
            func: () => { if (typeof window.__vgBiliRescan === 'function') window.__vgBiliRescan(); },
          });
        } catch {}
      }
      if (urls.length || tracks.length) await bg({ type: 'addItems', tabId: tab.id, urls, tracks });
    }
  } catch {}
}

function updateFilterBar() {
  const counts = { all: allItems.length, video: 0, audio: 0, subtitle: 0 };
  for (const it of allItems) counts[itemCat(it)]++;
  const labels = { all: '全部', video: '视频', audio: '音频', subtitle: '字幕' };
  $('filters').querySelectorAll('.tab').forEach((btn) => {
    const f = btn.dataset.f;
    btn.classList.toggle('active', f === activeFilter);
    btn.textContent = counts[f] ? `${labels[f]} (${counts[f]})` : labels[f];
  });
}

function renderListOnly(hint = '') {
  updateFilterBar();
  $('mergeBox').hidden = (activeFilter === 'audio' || activeFilter === 'subtitle');
  visibleItems = activeFilter === 'all' ? allItems : allItems.filter((it) => itemCat(it) === activeFilter);
  $('items').innerHTML = visibleItems.length
    ? visibleItems.map((it, i) => {
        const cat = itemCat(it);
        const isYt = it.source === 'youtube';
        const isSite = !!(it.source && it.source !== 'youtube');
        const willMerge = !!(it.pairedAudio || (it.kind === 'hls' && it.audioUrl));
        const showSize = it.pairedAudio ? (it.size || 0) + (it.pairedAudio.size || 0) : it.size;
        const mergeTargetExt = it.ext === 'webm' ? 'WEBM' : 'MP4';

        let titleLine = '';
        if (cat === 'subtitle') {
          titleLine = it.label || nameOf(it.url);
        } else if (isYt || (isSite && it.label)) {
          titleLine = `${it.label || it.ext.toUpperCase()}${willMerge ? ' · 含音合流' : ''}`;
        } else {
          titleLine = `${it.mediaType === 'audio' ? '[音频] ' : it.mediaType === 'video' ? `[视频${it.label ? ' ' + it.label : ''}] ` : ''}${nameOf(it.url)}`;
        }

        const resStr = (it.width && it.height) ? `${it.width}×${it.height}` : (it.height ? `${it.height}p` : '');
        let metaLine = '';
        if (cat === 'subtitle') {
          metaLine = `转标准 ${esc((it.ext || 'srt').toUpperCase())}${it.lang ? ' · ' + it.lang : ''}${it.source ? ' · ' + it.source.toUpperCase() : ''}`;
        } else if (isYt) {
          const mergeHint = willMerge
            ? (mergeTargetExt === 'WEBM' ? ' (FFmpeg无损→WEBM)' : ' (含音→MP4)')
            : (it.mediaType === 'video' ? ' (纯视频 ' + it.ext.toUpperCase() + ')' : '');
          metaLine = [resStr, `${fmtSize(showSize)}${mergeHint}`, it.itag ? `itag ${it.itag}` : '', it.clientTag].filter(Boolean).join(' · ');
        } else if (it.source === 'douyin' || it.source === 'tiktok') {
          const parts = [it.author, resStr || it.qualityTag, fmtDur(it.dur), fmtSize(showSize)].filter(Boolean);
          metaLine = parts.join(' · ') || (it.source === 'douyin' ? '抖音' : 'TikTok');
        } else {
          let host = '';
          try { host = new URL(it.url).hostname; } catch {}
          const parts = [resStr, fmtSize(showSize) ? `${fmtSize(showSize)}${willMerge ? ` (含音→${mergeTargetExt})` : ''}` : '', host, it.source ? it.source.toUpperCase() : ''].filter(Boolean);
          metaLine = parts.join(' · ');
        }

        const tagCls = it.unsupported ? 'yt' : cat === 'subtitle' ? 'subtitle' : willMerge ? 'merge' : it.kind;
        const tagTxt = it.unsupported ? 'YT'
          : cat === 'subtitle' ? '字幕'
          : willMerge ? mergeTargetExt
          : it.kind === 'file' ? esc((it.ext || 'FILE').toUpperCase())
          : it.kind.toUpperCase();

        const mp3Btn = cat === 'audio' && (it.ext || '').toLowerCase() !== 'mp3'
          ? `<button class="mp3btn" data-mp3="${i}" title="用 FFmpeg 转换为 MP3">MP3</button>`
          : '';
        const dlText = cat === 'subtitle' ? (it.ext || 'SRT').toUpperCase() : '下载';
        const durStr = fmtDur(it.dur);
        const exactThumb = it.thumb || videoThumbs[it.url] || '';
        const canNativeFrame = cat === 'video' && it.kind === 'file' && /^(mp4|webm|mov|m4v)$/i.test(it.ext || '') && !it.forceFetch && !/\.m4s(\?|$)/i.test(it.url);
        let leftVisual = `<span class="tag ${tagCls}">${tagTxt}</span>`;
        if (cat === 'video') {
          if (exactThumb) {
            leftVisual = `<div class="thumb-wrap" data-preview="${i}" title="点击预览"><img src="${esc(exactThumb)}" referrerpolicy="no-referrer" loading="lazy"><span class="thumb-tag">${tagTxt}</span>${durStr ? `<span class="thumb-dur">${esc(durStr)}</span>` : ''}</div>`;
          } else if (canNativeFrame) {
            leftVisual = `<div class="thumb-wrap" data-preview="${i}" title="点击预览首帧/播放"><video src="${esc(it.url)}#t=0.5" preload="metadata" muted playsinline></video><span class="thumb-tag">${tagTxt}</span></div>`;
          } else if (pageThumb) {
            leftVisual = `<div class="thumb-wrap" data-preview="${i}" title="点击预览"><img src="${esc(pageThumb)}" referrerpolicy="no-referrer" loading="lazy"><span class="thumb-tag">${tagTxt}</span>${durStr ? `<span class="thumb-dur">${esc(durStr)}</span>` : ''}</div>`;
          }
        }
        const liveBadge = it.isActive ? `<span class="badge-live">当前播放</span>` : '';

        return `
        <div class="row${it.isActive ? ' active-item' : ''}">
          ${leftVisual}
          <div class="info">
            <div class="name" title="${esc(titleLine)}">${liveBadge}${esc(titleLine)}</div>
            <div class="meta">${esc(metaLine)}</div>
          </div>
          <div class="btns">
            <button class="ghost" data-copy="${i}">复制</button>
            ${mp3Btn}
            <button data-dl="${i}" ${it.unsupported ? 'disabled' : ''}>${dlText}</button>
          </div>
        </div>`;
      }).join('')
    : `<div class="empty">${esc(hint || (activeFilter === 'subtitle' ? '当前页面暂未发现字幕轨。' : '暂未发现资源。播放视频后会自动出现；也可点右上角“扫描”。'))}</div>`;
}

// ---- 渲染当前页面资源 ----
async function renderItems(force = false, forceYt = false) {
  const { items, hint } = await bg({ type: 'list', tabId: tab.id, force: forceYt });
  const sig = (hint || '') + '\n' + items.map((i) => `${i.url}|${i.size}|${i.kind}|${i.unsupported || ''}`).join('\n');
  if (!force && sig === lastItemsSig) return;
  lastItemsSig = sig;
  allItems = items;

  $('count').textContent = items.length ? `(${items.length})` : '';

  const hasPerRowMerge = items.some((i) => i.pairedAudio || i.source === 'douyin' || i.source === 'tiktok');
  const videos = items.filter((i) => i.mediaType === 'video' && !i.unsupported && i.kind === 'file').sort((a, b) => (b.size || 0) - (a.size || 0));
  const audios = items.filter((i) => i.mediaType === 'audio' && !i.unsupported && i.kind === 'file').sort((a, b) => (b.size || 0) - (a.size || 0));
  if (!hasPerRowMerge && videos.length && audios.length) {
    const bestV = videos[0], bestA = audios[0];
    const totalSz = fmtSize((bestV.size || 0) + (bestA.size || 0));
    const qTag = bestV.label ? `[${bestV.label}] ` : '';
    $('mergeBox').innerHTML = `
      <div class="row merge">
        <span class="tag merge">合流</span>
        <div class="info">
          <div class="name">${esc(qTag)}合并下载完整视频（带声音）</div>
          <div class="meta">视频 ${esc(fmtSize(bestV.size))} + 音频 ${esc(fmtSize(bestA.size))}${totalSz ? ' · 约 ' + esc(totalSz) : ''}</div>
        </div>
        <button id="mergeBtn">合并下载</button>
      </div>`;
    $('mergeBtn').onclick = async (e) => {
      const btn = e.target;
      btn.disabled = true; btn.textContent = '已开始';
      await bg({ type: 'merge', video: bestV, audio: bestA, page: { title: tab.title, url: tab.url } });
      renderTasks();
      setTimeout(() => { btn.disabled = false; btn.textContent = '合并下载'; }, 1200);
    };
  } else {
    $('mergeBox').innerHTML = '';
  }

  renderListOnly(hint);
}

$('filters').onclick = (e) => {
  const f = e.target.dataset.f;
  if (!f || f === activeFilter) return;
  activeFilter = f;
  renderListOnly();
};

$('items').addEventListener('error', (e) => {
  if (e.target && (e.target.tagName === 'IMG' || e.target.tagName === 'VIDEO') && e.target.parentElement) {
    e.target.parentElement.style.display = 'none';
  }
}, true);

function openPreview(it) {
  const modal = $('previewModal'), body = $('pvBody');
  $('pvTitle').textContent = it.label || it.pageTitle || nameOf(it.url);
  const thumb = it.thumb || videoThumbs[it.url] || pageThumb || '';
  const canPlay = it.kind === 'file' && /^(mp4|webm|mov|m4v)$/i.test(it.ext || '') && !it.forceFetch && !/\.m4s(\?|$)/i.test(it.url);
  if (canPlay) {
    body.innerHTML = `<video src="${esc(it.url)}" ${thumb ? `poster="${esc(thumb)}"` : ''} controls autoplay muted playsinline></video>`;
  } else if (thumb) {
    body.innerHTML = `<img src="${esc(thumb)}" referrerpolicy="no-referrer">`;
  } else {
    body.innerHTML = `<div class="empty">该流格式需下载后播放预览</div>`;
  }
  modal.hidden = false;
}
function closePreview() {
  $('previewModal').hidden = true;
  $('pvBody').innerHTML = '';
}
$('pvClose').onclick = closePreview;
$('previewModal').onclick = (e) => { if (e.target === $('previewModal')) closePreview(); };

$('items').onclick = async (e) => {
  const pvEl = e.target.closest && e.target.closest('[data-preview]');
  if (pvEl) {
    const it = visibleItems[pvEl.dataset.preview];
    if (it) openPreview(it);
    return;
  }
  const dl = e.target.dataset.dl, cp = e.target.dataset.copy, mp3 = e.target.dataset.mp3;
  if (dl !== undefined) {
    const btn = e.target;
    const oldText = btn.textContent;
    btn.disabled = true; btn.textContent = '已开始';
    const it = visibleItems[dl];
    const pageInfo = { title: (it.source === 'douyin' || it.source === 'tiktok') && it.pageTitle ? it.pageTitle : tab.title, url: tab.url };
    if (it.pairedAudio) {
      await bg({ type: 'merge', video: it, audio: it.pairedAudio, page: pageInfo });
    } else {
      await bg({ type: 'download', item: it, page: pageInfo });
    }
    renderTasks();
    setTimeout(() => { btn.disabled = false; btn.textContent = oldText; }, 1200);
  } else if (mp3 !== undefined) {
    const btn = e.target;
    btn.disabled = true; btn.textContent = '转码中';
    const it = visibleItems[mp3];
    const pageInfo = { title: (it.source === 'douyin' || it.source === 'tiktok') && it.pageTitle ? it.pageTitle : tab.title, url: tab.url };
    await bg({ type: 'toMp3', item: it, page: pageInfo });
    renderTasks();
    setTimeout(() => { btn.disabled = false; btn.textContent = 'MP3'; }, 1200);
  } else if (cp !== undefined) {
    navigator.clipboard.writeText(visibleItems[cp].url);
    e.target.textContent = '已复制';
    setTimeout(() => { e.target.textContent = '复制'; }, 1200);
  }
};

// ---- 渲染置顶下载任务（带百分比、阶段、实时速度、暂停/继续、取消、重试） ----
async function renderTasks() {
  const { tasks } = await bg({ type: 'tasks' });
  const now = Date.now();
  $('tasksWrap').hidden = !tasks.length;
  if (!tasks.length) { $('tasks').innerHTML = ''; return; }
  const activeCnt = tasks.filter((t) => t.status === 'running' || t.status === 'paused').length;
  $('taskCount').textContent = activeCnt ? `(${activeCnt} 进行中 / 共 ${tasks.length})` : `(${tasks.length})`;

  $('tasks').innerHTML = tasks.map((t) => {
    const rawPct = t.total > 0 ? Math.min(100, (t.done / t.total) * 100) : (t.status === 'done' ? 100 : 0);
    const pctStr = t.status === 'done' ? '100%' : (t.total > 0 ? rawPct.toFixed(1) + '%' : (t.bytes > 0 ? fmtSize(t.bytes) : '0%'));
    const prev = lastBytes[t.id];
    let speed = '';
    if (prev && t.status === 'running' && t.bytes >= prev.b && now > prev.t) {
      const bps = ((t.bytes - prev.b) * 1000) / (now - prev.t);
      if (bps > 0) speed = fmtSize(bps) + '/s';
    }
    lastBytes[t.id] = { b: t.bytes, t: now };

    const prog = t.bytesMode
      ? `${fmtSize(t.bytes) || '0B'}${t.total ? ' / ' + fmtSize(t.total) : ''}`
      : (t.total ? `${t.done}/${t.total} 片 · ${fmtSize(t.bytes) || '0B'}` : '准备中…');

    let stHtml = '';
    if (t.status === 'running') {
      if (t.phase === 'merging') stHtml = '正在纯 JS 无损合流…';
      else if (t.phase === 'ffmpeg') stHtml = '正在 FFmpeg 无损合流…';
      else if (t.phase === 'converting') stHtml = '正在 FFmpeg 转码 MP3…';
      else if (t.phase === 'saving') stHtml = '正在保存到磁盘…';
      else stHtml = `下载中 · ${prog}${speed ? ' · ' + speed : ''}`;
    } else if (t.status === 'paused') {
      stHtml = `<span class="paused-txt">已暂停 · ${prog}</span>`;
    } else if (t.status === 'done') {
      stHtml = `<span class="ok">已完成${t.bytes ? ' · ' + fmtSize(t.bytes) : ''}</span>`;
    } else if (t.status === 'error') {
      stHtml = `<span class="err">失败：${esc(t.error || '')}</span>`;
    } else {
      stHtml = '已取消';
    }

    const tagText = t.kind === 'merge' ? '合流'
      : t.kind === 'fetchfile' ? 'FILE'
      : t.kind === 'subtitle' ? '字幕'
      : t.kind === 'mp3' ? 'MP3'
      : t.kind.toUpperCase();
    const showBar = t.status === 'running' || t.status === 'paused';
    const isMuxPhase = t.phase === 'merging' || t.phase === 'ffmpeg' || t.phase === 'converting';
    const barCls = t.status === 'paused' ? 'paused' : (isMuxPhase ? 'merging' : '');

    let actionBtns = '';
    if (t.status === 'running') {
      actionBtns = `<button class="warn" data-pause="${t.id}">暂停</button><button class="ghost" data-cancel="${t.id}">取消</button>`;
    } else if (t.status === 'paused') {
      actionBtns = `<button class="okbtn" data-resume="${t.id}">继续</button><button class="ghost" data-cancel="${t.id}">取消</button>`;
    } else if (t.status === 'error' || t.status === 'cancelled') {
      actionBtns = `<button class="ghost" data-retry="${t.id}">重试</button>`;
    }

    return `
    <div class="row task ${esc(t.status)}">
      <span class="tag ${t.kind === 'fetchfile' ? 'file' : t.kind}">${esc(tagText)}</span>
      <div class="info">
        <div class="name-line">
          <div class="name" title="${esc(t.title)}">${esc(t.title)}</div>
          <span class="pct">${esc(pctStr)}</span>
        </div>
        <div class="meta">${stHtml}</div>
        ${showBar ? `<div class="bar"><i class="${barCls}" style="width:${rawPct}%"></i></div>` : ''}
      </div>
      <div class="btns">${actionBtns}</div>
    </div>`;
  }).join('');
}

$('tasks').onclick = async (e) => {
  const { pause, resume, cancel, retry } = e.target.dataset;
  if (pause) { await bg({ type: 'pause', id: pause }); renderTasks(); }
  else if (resume) { await bg({ type: 'resume', id: resume }); renderTasks(); }
  else if (cancel) { await bg({ type: 'cancel', id: cancel }); renderTasks(); }
  else if (retry) { await bg({ type: 'retry', id: retry }); renderTasks(); }
};
$('clear').onclick = async () => { await bg({ type: 'clear' }); renderTasks(); };
$('clearItems').onclick = async () => { await bg({ type: 'clearItems', tabId: tab.id }); renderItems(true); };
$('rescan').onclick = async () => { await scanDom(); renderItems(true, true); };

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await loadPrefs();
  await scanDom();
  renderItems(true);
  renderTasks();
  setInterval(renderTasks, 500);
  setInterval(() => renderItems(false), 2500);
})();
