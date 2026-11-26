/* 纯函数解析器：M3U8（含字幕轨）/ 变体选择 / 时长解析 / 字幕转 SRT / 内联 MPD 提取。浏览器与 Node 通用。 */
(function (root) {
  function attrs(s) {
    const o = {};
    const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    let m;
    while ((m = re.exec(s))) {
      let v = m[2];
      if (v[0] === '"') v = v.slice(1, -1);
      o[m[1]] = v;
    }
    return o;
  }

  function resH(r) {
    const m = /x(\d+)/i.exec(r || '');
    return m ? +m[1] : 0;
  }

  // "n@o" -> [start, end]
  function parseRange(s, lastEndStart) {
    const [n, o] = String(s).split('@');
    const off = o !== undefined ? +o : lastEndStart || 0;
    return [off, off + +n - 1];
  }

  function parseM3U8(text, base) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const r = { variants: [], audio: {}, subtitles: [], segments: [], ended: false, map: null };
    let seq = 0, key = null, dur = 0, range = null, pendingVar = null;
    const lastEnd = {};
    for (const line of lines) {
      if (line[0] === '#') {
        if (line.startsWith('#EXT-X-STREAM-INF:')) pendingVar = attrs(line.slice(18));
        else if (line.startsWith('#EXT-X-MEDIA:')) {
          const a = attrs(line.slice(13));
          if (a.TYPE === 'AUDIO' && a.URI) {
            const g = a['GROUP-ID'];
            if (!r.audio[g] || a.DEFAULT === 'YES') r.audio[g] = new URL(a.URI, base).href;
          } else if (a.TYPE === 'SUBTITLES' && a.URI) {
            r.subtitles.push({
              uri: new URL(a.URI, base).href,
              lang: a.LANGUAGE || '',
              name: a.NAME || a.LANGUAGE || '字幕',
              group: a['GROUP-ID'] || '',
            });
          }
        } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = parseInt(line.slice(22)) || 0;
        else if (line.startsWith('#EXTINF:')) dur = parseFloat(line.slice(8)) || 0;
        else if (line.startsWith('#EXT-X-KEY:')) {
          const a = attrs(line.slice(11));
          key = a.METHOD === 'NONE' ? null : { method: a.METHOD, uri: a.URI ? new URL(a.URI, base).href : null, iv: a.IV || null };
        } else if (line.startsWith('#EXT-X-MAP:')) {
          const a = attrs(line.slice(11));
          if (!r.map) {
            r.map = { url: new URL(a.URI, base).href };
            if (a.BYTERANGE) r.map.range = parseRange(a.BYTERANGE, 0);
          }
        } else if (line.startsWith('#EXT-X-BYTERANGE:')) range = line.slice(17);
        else if (line === '#EXT-X-ENDLIST') r.ended = true;
      } else {
        const url = new URL(line, base).href;
        if (pendingVar) {
          r.variants.push({
            uri: url,
            bandwidth: +pendingVar.BANDWIDTH || 0,
            height: resH(pendingVar.RESOLUTION),
            fps: Math.round(+pendingVar['FRAME-RATE'] || 0),
            codecs: pendingVar.CODECS || '',
            audio: pendingVar.AUDIO || null,
          });
          pendingVar = null;
        } else {
          const seg = { url, dur, seq: seq++, key };
          if (range) {
            seg.range = parseRange(range, lastEnd[url]);
            lastEnd[url] = seg.range[1] + 1;
            range = null;
          }
          r.segments.push(seg);
        }
      }
    }
    return r;
  }

  // quality: 'best' | 'lowest' | '1080' | '720' | '480' ...
  function pickVariant(vs, quality) {
    const s = vs.slice().sort((a, b) => (a.height - b.height) || (a.bandwidth - b.bandwidth));
    if (quality === 'lowest') return s[0];
    if (quality === 'best' || !quality) return s[s.length - 1];
    const cap = +quality;
    let pick = null;
    for (const v of s) if (v.height && v.height <= cap) pick = v;
    return pick || s[0];
  }

  function parseDur(s) {
    const m = /P(?:\d+Y)?(?:\d+M)?(?:(\d+)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?/.exec(s || '');
    if (!m) return 0;
    return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
  }

  // ---------- 字幕格式统一转标准 SRT ----------
  function fmtSrtTime(sec) {
    const ms = Math.max(0, Math.round((Number(sec) || 0) * 1000));
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const r = ms % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(r).padStart(3, '0')}`;
  }

  function unescapeXml(s) {
    return String(s || '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }

  function vttToSrt(vttText) {
    const lines = String(vttText || '').replace(/\r\n?/g, '\n').split('\n');
    const cues = [];
    let i = 0;
    while (i < lines.length) {
      const l = lines[i].trim();
      if (!l || l.startsWith('WEBVTT') || l.startsWith('NOTE') || l.startsWith('STYLE') || l.startsWith('REGION')) { i++; continue; }
      let timeLine = l;
      if (!l.includes('-->') && i + 1 < lines.length && lines[i + 1].includes('-->')) {
        i++;
        timeLine = lines[i].trim();
      }
      if (timeLine.includes('-->')) {
        const parts = timeLine.split('-->');
        const normT = (t) => {
          const clean = t.trim().split(/\s+/)[0].replace('.', ',');
          const segs = clean.split(':');
          if (segs.length === 2) return '00:' + segs[0].padStart(2, '0') + ':' + segs[1];
          if (segs.length === 3) return segs[0].padStart(2, '0') + ':' + segs[1].padStart(2, '0') + ':' + segs[2];
          return clean;
        };
        const st = normT(parts[0]), ed = normT(parts[1] || '');
        const body = [];
        i++;
        while (i < lines.length && lines[i].trim() !== '') {
          body.push(lines[i].replace(/<[^>]+>/g, '').trim());
          i++;
        }
        const txt = body.filter(Boolean).join('\n');
        if (txt) cues.push(`${cues.length + 1}\n${st} --> ${ed}\n${txt}`);
      } else {
        i++;
      }
    }
    return cues.join('\n\n') + (cues.length ? '\n' : '');
  }

  function biliJsonToSrt(data) {
    const obj = typeof data === 'string' ? JSON.parse(data) : data;
    const body = (obj && obj.body) || (Array.isArray(obj) ? obj : []);
    return body.map((c, idx) => `${idx + 1}\n${fmtSrtTime(c.from)} --> ${fmtSrtTime(c.to)}\n${String(c.content || '').trim()}`).join('\n\n') + (body.length ? '\n' : '');
  }

  function ytJson3ToSrt(data) {
    const obj = typeof data === 'string' ? JSON.parse(data) : data;
    const evs = (obj && obj.events) || [];
    const cues = [];
    for (const ev of evs) {
      if (!ev.segs || !ev.segs.length) continue;
      const txt = ev.segs.map((s) => s.utf8 || '').join('').replace(/\n+/g, '\n').trim();
      if (!txt) continue;
      const st = (ev.tStartMs || 0) / 1000;
      const ed = ((ev.tStartMs || 0) + (ev.dDurationMs || 2500)) / 1000;
      cues.push(`${cues.length + 1}\n${fmtSrtTime(st)} --> ${fmtSrtTime(ed)}\n${txt}`);
    }
    return cues.join('\n\n') + (cues.length ? '\n' : '');
  }

  function xmlTimedTextToSrt(xmlText) {
    const cues = [];
    // YouTube timedtext XML (<text start="1.2" dur="3.4">...</text> 或 srv3 <p t="1200" d="3400">...)
    const reText = /<text\b[^>]*start="([\d.]+)"[^>]*?(?:dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/gi;
    let m;
    while ((m = reText.exec(xmlText))) {
      const st = parseFloat(m[1]) || 0;
      const dur = parseFloat(m[2]) || 2.5;
      const txt = unescapeXml(m[3].replace(/<[^>]+>/g, '')).trim();
      if (txt) cues.push(`${cues.length + 1}\n${fmtSrtTime(st)} --> ${fmtSrtTime(st + dur)}\n${txt}`);
    }
    if (!cues.length) {
      const reP = /<p\b[^>]*t="(\d+)"[^>]*?(?:d="(\d+)")?[^>]*>([\s\S]*?)<\/p>/gi;
      while ((m = reP.exec(xmlText))) {
        const st = (+m[1] || 0) / 1000;
        const dur = (+m[2] || 2500) / 1000;
        const txt = unescapeXml(m[3].replace(/<[^>]+>/g, '')).trim();
        if (txt) cues.push(`${cues.length + 1}\n${fmtSrtTime(st)} --> ${fmtSrtTime(st + dur)}\n${txt}`);
      }
    }
    return cues.join('\n\n') + (cues.length ? '\n' : '');
  }

  function normalizeSubtitleToSrt(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (s[0] === '{' || s[0] === '[') {
      try {
        const j = JSON.parse(s);
        if (j && j.events) return ytJson3ToSrt(j);
        if (j && (j.body || Array.isArray(j))) return biliJsonToSrt(j);
      } catch {}
    }
    if (/^WEBVTT/i.test(s)) return vttToSrt(s);
    if (/<(?:text|p)\b[^>]*>/i.test(s)) {
      const out = xmlTimedTextToSrt(s);
      if (out) return out;
    }
    // 已经是 SRT（带 00:00:01,000 --> 00:00:02,000）
    if (/\d{2}:\d{2}:\d{2},\d{3}\s*-->/.test(s)) return s + '\n';
    // 裸 VTT 时间戳
    if (/\d{2}:\d{2}\.\d{3}\s*-->/.test(s)) return vttToSrt('WEBVTT\n\n' + s);
    return s;
  }

  // 解析 Facebook / Instagram 内联 DASH MPD XML（无 DOMParser 依赖，SW/Content 通用）
  function parseInlineMpd(xmlStr) {
    const xml = String(xmlStr || '');
    const videos = [], audios = [];
    const repRe = /<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/gi;
    let m;
    while ((m = repRe.exec(xml))) {
      const attrStr = m[1], inner = m[2];
      const baseM = /<BaseURL[^>]*>([\s\S]*?)<\/BaseURL>/i.exec(inner);
      if (!baseM) continue;
      const url = unescapeXml(baseM[1].trim());
      if (!/^https?:\/\//i.test(url)) continue;
      const mime = (/mimeType="([^"]+)"/i.exec(attrStr) || [])[1] || '';
      const codecs = (/codecs="([^"]+)"/i.exec(attrStr) || [])[1] || '';
      const h = parseInt((/height="(\d+)"/i.exec(attrStr) || [])[1] || '0') || 0;
      const bw = parseInt((/bandwidth="(\d+)"/i.exec(attrStr) || [])[1] || '0') || 0;
      const qLabel = (/FBQualityLabel="([^"]+)"/i.exec(attrStr) || [])[1] || (h ? `${h}p` : '');
      const isAud = mime.startsWith('audio/') || /mp4a|opus/i.test(codecs) && !h;
      if (isAud) audios.push({ url, mime, codecs, bw });
      else videos.push({ url, mime, codecs, h, bw, qLabel });
    }
    videos.sort((a, b) => (b.h - a.h) || (b.bw - a.bw));
    audios.sort((a, b) => b.bw - a.bw);
    return { videos, audios };
  }

  const api = {
    attrs, parseM3U8, pickVariant, parseDur, resH,
    vttToSrt, biliJsonToSrt, ytJson3ToSrt, xmlTimedTextToSrt, normalizeSubtitleToSrt, parseInlineMpd,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VGParsers = api;
})(typeof self !== 'undefined' ? self : this);
