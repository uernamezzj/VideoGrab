/* VideoGrab 下载引擎：并发拉分片/Range 提速 → 支持真暂停/续传 → AES-128 解密 → 纯 JS 秒合流 + 按需 FFmpeg WASM（WebM/VP9合流、转MP3、封装兜底）+ 字幕转 SRT。 */
const { parseM3U8, pickVariant, parseDur, normalizeSubtitleToSrt } = self.VGParsers;
const { mergeFmp4 } = self.VGMp4Merge;
const { muxStreams, convertToMp3, remuxToMp4 } = self.VGFFmpeg;
const running = new Map();

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.target !== 'offscreen') return;
  if (msg.type === 'start') run(msg.task, msg.prefs);
  else if (msg.type === 'pause') {
    const c = running.get(msg.id);
    if (c) { c.paused = true; report(c, true, c.bytesMode, 'paused'); }
  } else if (msg.type === 'resume') {
    const c = running.get(msg.id);
    if (c) {
      c.paused = false;
      const ws = c.pauseWaiters.splice(0);
      ws.forEach((fn) => fn());
      report(c, true, c.bytesMode, c.phase === 'paused' ? 'downloading' : c.phase);
    }
  } else if (msg.type === 'cancel') {
    const c = running.get(msg.id);
    if (c) {
      c.cancelled = true;
      c.paused = false;
      c.pauseWaiters.splice(0).forEach((fn) => fn());
      c.ctl.abort();
    }
  } else if (msg.type === 'revoke') URL.revokeObjectURL(msg.url);
});

const toBg = (m) => chrome.runtime.sendMessage({ target: 'bg', ...m }).catch(() => {});

async function waitIfPaused(ctx) {
  while (ctx.paused && !ctx.cancelled) {
    await new Promise((r) => ctx.pauseWaiters.push(r));
  }
  if (ctx.cancelled) throw new Error('cancelled');
}

async function run(task, prefs) {
  const ctx = {
    id: task.id, task, prefs, ctl: new AbortController(), cancelled: false,
    paused: false, pauseWaiters: [], phase: 'downloading',
    bytesMode: task.kind === 'merge' || task.kind === 'fetchfile' || task.kind === 'mp3',
    hosts: new Set(), done: 0, total: task.total || 0, bytes: 0, last: 0, keys: new Map(),
  };
  running.set(task.id, ctx);
  try {
    report(ctx, true, ctx.bytesMode, 'downloading');
    if (task.kind === 'hls') await runHls(ctx);
    else if (task.kind === 'dash') await runDash(ctx);
    else if (task.kind === 'merge') await runMerge(ctx);
    else if (task.kind === 'mp3') await runToMp3(ctx);
    else if (task.kind === 'subtitle') await runSubtitle(ctx);
    else await runFile(ctx);
    if (!ctx.cancelled) { report(ctx, true, ctx.bytesMode, 'saving'); await toBg({ type: 'done', id: ctx.id }); }
  } catch (e) {
    if (!ctx.cancelled) await toBg({ type: 'error', id: ctx.id, error: e && e.message ? e.message : String(e) });
  } finally {
    running.delete(task.id);
  }
}

function report(ctx, force, bytesMode, phase) {
  const now = Date.now();
  if (phase) ctx.phase = phase;
  if (bytesMode !== undefined) ctx.bytesMode = !!bytesMode;
  if (!force && now - ctx.last < 200) return;
  ctx.last = now;
  toBg({ type: 'progress', id: ctx.id, done: ctx.done, total: ctx.total, bytes: ctx.bytes, bytesMode: ctx.bytesMode, phase: ctx.phase });
}

// ---------- 网络 ----------
async function ensureHost(ctx, url) {
  const host = new URL(url).hostname;
  if (ctx.hosts.has(host)) return;
  ctx.hosts.add(host);
  await chrome.runtime.sendMessage({ target: 'bg', type: 'dnr', id: ctx.id, hosts: [...ctx.hosts] });
}

async function net(ctx, url, init = {}, tries = 4) {
  await waitIfPaused(ctx);
  await ensureHost(ctx, url);
  let err;
  for (let i = 0; i < tries; i++) {
    await waitIfPaused(ctx);
    if (ctx.cancelled) throw new Error('cancelled');
    const reqCtl = new AbortController();
    const onCancel = () => reqCtl.abort();
    ctx.ctl.signal.addEventListener('abort', onCancel, { once: true });
    const timer = setTimeout(() => reqCtl.abort(), 25000);
    try {
      const creds = ctx.task.omitCreds ? 'omit' : 'include';
      const res = await fetch(url, { credentials: creds, ...init, signal: reqCtl.signal });
      clearTimeout(timer);
      ctx.ctl.signal.removeEventListener('abort', onCancel);
      if (!res.ok && res.status !== 206) throw new Error('HTTP ' + res.status + ' ' + url.slice(0, 80));
      return res;
    } catch (e) {
      clearTimeout(timer);
      ctx.ctl.signal.removeEventListener('abort', onCancel);
      if (ctx.cancelled) throw new Error('cancelled');
      err = e;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw err;
}
const fetchText = async (ctx, url) => (await net(ctx, url)).text();

async function pool(ctx, n, count, fn) {
  let i = 0;
  const worker = async () => {
    while (!ctx.cancelled) {
      await waitIfPaused(ctx);
      const k = i++;
      if (k >= count) break;
      try { await fn(k); } catch (e) { ctx.ctl.abort(); throw e; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, count) }, worker));
  if (ctx.cancelled) throw new Error('cancelled');
}

// ---------- 分片下载（HLS / DASH 共用） ----------
async function getKey(ctx, uri) {
  if (!ctx.keys.has(uri)) {
    ctx.keys.set(uri, (async () => {
      const buf = await (await net(ctx, uri)).arrayBuffer();
      return crypto.subtle.importKey('raw', buf, 'AES-CBC', false, ['decrypt']);
    })());
  }
  return ctx.keys.get(uri);
}
function ivBytes(seg) {
  const iv = new Uint8Array(16);
  if (seg.key.iv) {
    const hex = seg.key.iv.replace(/^0x/i, '').padStart(32, '0');
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
  } else {
    new DataView(iv.buffer).setUint32(12, seg.seq >>> 0);
  }
  return iv;
}

async function fetchOne(ctx, seg) {
  await waitIfPaused(ctx);
  const init = seg.range ? { headers: { Range: `bytes=${seg.range[0]}-${seg.range[1]}` } } : {};
  const res = await net(ctx, seg.url, init);
  let buf = await res.arrayBuffer();
  if (seg.key) {
    if (seg.key.method !== 'AES-128') throw new Error('不支持的加密方式: ' + seg.key.method);
    const key = await getKey(ctx, seg.key.uri);
    buf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBytes(seg) }, key, buf);
  }
  ctx.bytes += buf.byteLength;
  ctx.done++;
  report(ctx);
  return new Blob([buf]);
}

async function fetchSegments(ctx, list, mapSeg) {
  const blobs = new Array(list.length);
  await pool(ctx, ctx.prefs.concurrency || 8, list.length, async (i) => { blobs[i] = await fetchOne(ctx, list[i]); });
  let init = null;
  if (mapSeg) init = await fetchOne(ctx, mapSeg);
  return { init, blobs };
}

// ---------- 大文件并发 Range 拉取（支持真暂停续传；不支持 Range 时自动回退单流） ----------
async function fetchBlobSmart(ctx, url, knownSize = 0) {
  const CHUNK = ctx.task.chunkSize || (2 << 20);
  let total = knownSize;
  let supportsRange = !!(ctx.task.chunkSize && knownSize > 0);

  if (!supportsRange) {
    try {
      const probe = await net(ctx, url, { headers: { Range: 'bytes=0-0' } }, 2);
      if (probe.status === 206) {
        const cr = /\/(\d+)$/.exec(probe.headers.get('content-range') || '');
        if (cr) { total = +cr[1]; supportsRange = true; }
        await probe.body?.cancel?.().catch(() => {});
      } else if (probe.ok) {
        const ct = probe.headers.get('content-type') || 'video/mp4';
        const cl = +probe.headers.get('content-length') || 0;
        if (cl) ctx.total += Math.max(0, cl - knownSize);
        return await streamToBlob(ctx, probe, ct);
      }
    } catch {}
  }

  if (supportsRange && total > CHUNK) {
    if (total > knownSize) ctx.total += (total - knownSize);
    const count = Math.ceil(total / CHUNK);
    const blobs = new Array(count);
    const conc = Math.min(ctx.prefs.concurrency || 8, 8);
    await pool(ctx, conc, count, async (i) => {
      const s = i * CHUNK;
      const e = Math.min(total - 1, s + CHUNK - 1);
      const res = await net(ctx, url, { headers: { Range: `bytes=${s}-${e}` } });
      const buf = await res.arrayBuffer();
      ctx.bytes += buf.byteLength;
      ctx.done = ctx.bytes;
      report(ctx, false, true);
      blobs[i] = new Blob([buf]);
    });
    return new Blob(blobs, { type: 'video/mp4' });
  }

  const res = await net(ctx, url);
  const cl = +res.headers.get('content-length') || 0;
  if (cl && !knownSize) ctx.total += cl;
  return await streamToBlob(ctx, res, res.headers.get('content-type') || 'video/mp4');
}

async function streamToBlob(ctx, res, mime) {
  const reader = res.body.getReader();
  const parts = [];
  let buf = [], bufSize = 0;
  for (;;) {
    await waitIfPaused(ctx);
    const { done, value } = await reader.read();
    if (done) break;
    buf.push(value); bufSize += value.length; ctx.bytes += value.length; ctx.done = ctx.bytes;
    if (bufSize > 8 << 20) { parts.push(new Blob(buf)); buf = []; bufSize = 0; }
    report(ctx, false, true);
  }
  if (buf.length) parts.push(new Blob(buf));
  return new Blob(parts, { type: mime });
}

// ---------- 合并输出 ----------
async function head(blob, n) { return new Uint8Array(await blob.slice(0, n).arrayBuffer()); }

async function transmux(blobs) {
  const t = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: false });
  const out = [];
  let got = false;
  t.on('data', (s) => {
    if (!got) { out.push(new Blob([s.initSegment])); got = true; }
    out.push(new Blob([s.data]));
  });
  let inSize = 0;
  for (const b of blobs) { inSize += b.size; t.push(new Uint8Array(await b.arrayBuffer())); }
  t.flush();
  const blob = new Blob(out, { type: 'video/mp4' });
  return got && blob.size > inSize * 0.5 ? blob : null;
}

async function build(ctx, init, blobs) {
  const b0 = blobs.length ? await head(blobs[0], 4) : new Uint8Array(4);
  if (b0[0] === 0x47) {
    report(ctx, true, ctx.bytesMode, 'merging');
    try {
      const mp4 = await transmux(blobs);
      if (mp4) return { blob: mp4, ext: 'mp4' };
    } catch (e) { console.warn('transmux failed, try ffmpeg', e); }
    const tsBlob = new Blob(blobs, { type: 'video/mp2t' });
    try {
      report(ctx, true, ctx.bytesMode, 'ffmpeg');
      return await remuxToMp4(tsBlob, 'ts');
    } catch (e) { console.warn('ffmpeg remux ts failed, fallback ts', e); }
    return { blob: tsBlob, ext: 'ts' };
  }
  if (!init && (b0[0] === 0x49 || b0[0] === 0xff)) return { blob: new Blob(blobs, { type: 'audio/aac' }), ext: 'aac' };
  return { blob: new Blob(init ? [init, ...blobs] : blobs, { type: 'video/mp4' }), ext: 'mp4' };
}

async function save(ctx, blob, suffix, ext) {
  if (ctx.cancelled) return;
  report(ctx, true, ctx.bytesMode, 'saving');
  const url = URL.createObjectURL(blob);
  await chrome.runtime.sendMessage({ target: 'bg', type: 'save', id: ctx.id, url, suffix, ext });
}

async function saveMergedOrPair(ctx, vBlob, aBlob, vExt = 'mp4', aExt = 'm4a') {
  const isPureMp4 = vExt === 'mp4' && (aExt === 'm4a' || aExt === 'mp4');
  // 1. MP4 + AAC 优先走纯 JS 零拷贝秒合流（0.05s，不启动 WASM）
  if (isPureMp4) {
    report(ctx, true, ctx.bytesMode, 'merging');
    try {
      const merged = await mergeFmp4(vBlob, aBlob);
      if (merged) {
        await save(ctx, merged, '', 'mp4');
        return;
      }
    } catch (e) { console.warn('mergeFmp4 failed, try ffmpeg', e); }
  }
  // 2. WebM/VP9 + Opus、跨封装或纯 JS 兜底：按需启动 FFmpeg WASM 无损合流（-c copy）
  report(ctx, true, ctx.bytesMode, 'ffmpeg');
  try {
    const res = await muxStreams(vBlob, aBlob, vExt, aExt, '');
    if (res && res.blob && res.blob.size > 0) {
      await save(ctx, res.blob, '', res.ext);
      return;
    }
  } catch (e) { console.warn('ffmpeg muxStreams failed, fallback pair', e); }
  await save(ctx, vBlob, '.video', vExt);
  await save(ctx, aBlob, '.audio', aExt);
}

// ---------- 直链（回退通道：带 Referer + 大文件并发 Range） ----------
async function runFile(ctx) {
  ctx.total = ctx.task.size || 0;
  const blob = await fetchBlobSmart(ctx, ctx.task.url, ctx.task.size || 0);
  await save(ctx, blob, ctx.task.suffix || '', ctx.task.ext);
}

// ---------- 音频一键转 MP3（按需 FFmpeg libmp3lame） ----------
async function runToMp3(ctx) {
  let blob, inExt = ctx.task.srcExt || 'm4a';
  if (ctx.task.srcKind === 'hls') {
    let url = ctx.task.url;
    let pl = parseM3U8(await fetchText(ctx, url), url);
    if (pl.variants.length) {
      url = pickVariant(pl.variants, 'best').uri;
      pl = parseM3U8(await fetchText(ctx, url), url);
    }
    ctx.total = pl.segments.length + (pl.map ? 1 : 0);
    report(ctx, true, false, 'downloading');
    const main = await fetchSegments(ctx, pl.segments, pl.map);
    const built = await build(ctx, main.init, main.blobs);
    blob = built.blob;
    inExt = built.ext;
  } else {
    ctx.total = ctx.task.size || 0;
    report(ctx, true, true, 'downloading');
    blob = await fetchBlobSmart(ctx, ctx.task.url, ctx.task.size || 0);
  }
  if (inExt === 'mp3') {
    await save(ctx, blob, ctx.task.suffix || '', 'mp3');
    return;
  }
  report(ctx, true, ctx.bytesMode, 'converting');
  const res = await convertToMp3(blob, inExt);
  await save(ctx, res.blob, ctx.task.suffix || '', 'mp3');
}

// ---------- 字幕下载（支持 VTT / SRT / ASS / YouTube timedtext / B站 JSON / HLS VTT 列表，自动转标准 UTF-8 SRT） ----------
async function runSubtitle(ctx) {
  let url = ctx.task.url;
  const rawExt = (ctx.task.rawExt || '').toLowerCase();
  let text = await fetchText(ctx, url);
  // YouTube timedtext 若 json3 返回空，自动回退 vtt / 原始 XML
  if ((!text || !text.trim()) && /youtube\.com\/api\/timedtext/i.test(url)) {
    for (const fmt of ['vtt', 'srv3', '']) {
      try {
        const u = new URL(url);
        if (fmt) u.searchParams.set('fmt', fmt);
        else u.searchParams.delete('fmt');
        const t2 = await fetchText(ctx, u.toString());
        if (t2 && t2.trim()) { text = t2; break; }
      } catch {}
    }
  }
  let finalText = text;
  // HLS 字幕播放列表（#EXTM3U 包裹多段 .vtt 分片）
  if (/^\s*#EXTM3U/i.test(text)) {
    const pl = parseM3U8(text, url);
    const parts = [];
    ctx.total = pl.segments.length;
    for (const seg of pl.segments) {
      parts.push(await fetchText(ctx, seg.url));
      ctx.done++;
      report(ctx, false, false);
    }
    finalText = parts.join('\n\n');
  }
  const keepNative = rawExt === 'ass' || rawExt === 'ssa';
  const outExt = keepNative ? rawExt : 'srt';
  const outText = keepNative ? finalText : normalizeSubtitleToSrt(finalText);
  if (!outText || !outText.trim()) throw new Error('字幕内容为空');
  const blob = new Blob([outText], { type: 'text/plain;charset=utf-8' });
  ctx.bytes = blob.size;
  ctx.done = blob.size;
  ctx.total = blob.size;
  await save(ctx, blob, ctx.task.suffix || '', outExt);
}

// ---------- B站/YouTube 音视频分离流 一键合并下载 ----------
async function runMerge(ctx) {
  const { videoUrl, audioUrl, videoSize = 0, audioSize = 0, videoExt = 'mp4', audioExt = 'm4a' } = ctx.task;
  ctx.total = videoSize + audioSize;
  report(ctx, true, true, 'downloading');
  const [vBlob, aBlob] = await Promise.all([
    fetchBlobSmart(ctx, videoUrl, videoSize),
    fetchBlobSmart(ctx, audioUrl, audioSize),
  ]);
  await saveMergedOrPair(ctx, vBlob, aBlob, videoExt, audioExt);
}

// ---------- HLS ----------
async function runHls(ctx) {
  let url = ctx.task.url;
  let pl = parseM3U8(await fetchText(ctx, url), url);
  let audioUrl = ctx.task.audioUrl || null;
  if (pl.variants.length) {
    const v = pickVariant(pl.variants, ctx.prefs.quality);
    if (v.audio && pl.audio[v.audio] && pl.audio[v.audio] !== v.uri) audioUrl = pl.audio[v.audio];
    url = v.uri;
    pl = parseM3U8(await fetchText(ctx, url), url);
  }
  if (!pl.segments.length) throw new Error('播放列表为空');
  let apl = null;
  if (audioUrl) apl = parseM3U8(await fetchText(ctx, audioUrl), audioUrl);
  ctx.total = pl.segments.length + (pl.map ? 1 : 0) + (apl ? apl.segments.length + (apl.map ? 1 : 0) : 0);
  report(ctx, true, false, 'downloading');

  const main = await fetchSegments(ctx, pl.segments, pl.map);
  const out = await build(ctx, main.init, main.blobs);
  if (apl) {
    const a = await fetchSegments(ctx, apl.segments, apl.map);
    const ao = await build(ctx, a.init, a.blobs);
    if (out.ext === 'mp4' && ao.ext === 'mp4') {
      await saveMergedOrPair(ctx, out.blob, ao.blob, 'mp4', 'm4a');
    } else {
      await save(ctx, out.blob, '', out.ext);
      await save(ctx, ao.blob, '.audio', ao.ext === 'mp4' ? 'm4a' : ao.ext);
    }
  } else {
    const ext = ctx.task.ext === 'm4a' && out.ext === 'mp4' ? 'm4a' : out.ext;
    await save(ctx, out.blob, '', ext);
  }
}

// ---------- DASH ----------
const kids = (el, name) => [...el.children].filter((c) => c.localName === name);
const kid = (el, name) => kids(el, name)[0] || null;
function baseOf(el, parent) {
  const b = kid(el, 'BaseURL');
  return b ? new URL(b.textContent.trim(), parent).href : parent;
}

function dashSegments(tr, dur) {
  const { rep, set, base } = tr;
  const fill = (t, x) =>
    t.replace(/\$(RepresentationID|Bandwidth|Number|Time)(%0(\d+)d)?\$/g, (m, k, f, w) => {
      let v = k === 'RepresentationID' ? tr.id : k === 'Bandwidth' ? tr.bw : x[k];
      v = String(v);
      return w ? v.padStart(+w, '0') : v;
    }).replace(/\$\$/g, '$');
  const tpl = kid(rep, 'SegmentTemplate') || kid(set, 'SegmentTemplate');
  if (tpl) {
    const ts = +tpl.getAttribute('timescale') || 1;
    const start = +tpl.getAttribute('startNumber') || 1;
    const init = tpl.getAttribute('initialization');
    const media = tpl.getAttribute('media');
    const segs = [];
    const tl = kid(tpl, 'SegmentTimeline');
    if (tl) {
      let t = 0, n = start;
      for (const S of kids(tl, 'S')) {
        if (S.hasAttribute('t')) t = +S.getAttribute('t');
        const d = +S.getAttribute('d');
        const r = Math.max(0, +(S.getAttribute('r') || 0));
        for (let i = 0; i <= r; i++) { segs.push(new URL(fill(media, { Number: n, Time: t }), base).href); t += d; n++; }
      }
    } else {
      const d = +tpl.getAttribute('duration');
      if (!d || !dur) throw new Error('DASH：无法确定分片数量');
      const count = Math.ceil((dur * ts) / d);
      for (let i = 0; i < count; i++) segs.push(new URL(fill(media, { Number: start + i, Time: i * d }), base).href);
    }
    return { init: init ? new URL(fill(init, {}), base).href : null, segs };
  }
  const sl = kid(rep, 'SegmentList') || kid(set, 'SegmentList');
  if (sl) {
    const ini = kid(sl, 'Initialization');
    return {
      init: ini ? new URL(ini.getAttribute('sourceURL'), base).href : null,
      segs: kids(sl, 'SegmentURL').map((s) => new URL(s.getAttribute('media'), base).href),
    };
  }
  return { init: null, segs: [base], single: true };
}

async function runDash(ctx) {
  const url = ctx.task.url;
  const doc = new DOMParser().parseFromString(await fetchText(ctx, url), 'application/xml');
  const mpd = doc.documentElement;
  const period = kid(mpd, 'Period');
  if (!period) throw new Error('无法解析 MPD');
  const dur = parseDur(period.getAttribute('duration')) || parseDur(mpd.getAttribute('mediaPresentationDuration'));
  const pBase = baseOf(period, baseOf(mpd, url));

  const tracks = { video: [], audio: [] };
  for (const set of kids(period, 'AdaptationSet')) {
    const sBase = baseOf(set, pBase);
    for (const rep of kids(set, 'Representation')) {
      const mime = rep.getAttribute('mimeType') || set.getAttribute('mimeType') || '';
      const type = set.getAttribute('contentType') || mime.split('/')[0];
      if (!tracks[type]) continue;
      tracks[type].push({
        id: rep.getAttribute('id'), bw: +rep.getAttribute('bandwidth') || 0,
        h: +rep.getAttribute('height') || 0, rep, set, base: baseOf(rep, sBase),
      });
    }
  }
  const pickBy = (arr, q) => {
    const s = arr.slice().sort((a, b) => (a.h - b.h) || (a.bw - b.bw));
    if (!s.length) return null;
    if (q === 'lowest') return s[0];
    if (q === 'best' || !q) return s[s.length - 1];
    let p = null;
    for (const t of s) if (t.h && t.h <= +q) p = t;
    return p || s[0];
  };
  const chosen = [];
  const v = pickBy(tracks.video, ctx.prefs.quality);
  const a = pickBy(tracks.audio, 'best');
  if (v) chosen.push({ type: 'video', tr: v, suffix: '.video', ext: 'mp4' });
  if (a) chosen.push({ type: 'audio', tr: a, suffix: '.audio', ext: 'm4a' });
  if (!chosen.length) throw new Error('MPD 中没有可下载的轨道');
  if (chosen.length === 1) chosen[0].suffix = '';

  for (const c of chosen) { c.plan = dashSegments(c.tr, dur); ctx.total += c.plan.segs.length + (c.plan.init ? 1 : 0); }
  report(ctx, true, false, 'downloading');
  const outMap = {};
  for (const c of chosen) {
    const list = c.plan.segs.map((u, i) => ({ url: u, seq: i }));
    const mapSeg = c.plan.init ? { url: c.plan.init, seq: 0 } : null;
    const { init, blobs } = await fetchSegments(ctx, list, mapSeg);
    outMap[c.type] = new Blob(init ? [init, ...blobs] : blobs, { type: 'video/mp4' });
  }
  if (outMap.video && outMap.audio) {
    await saveMergedOrPair(ctx, outMap.video, outMap.audio, 'mp4', 'm4a');
  } else {
    const only = chosen[0];
    await save(ctx, outMap[only.type], '', only.ext);
  }
}
