/* 纯 JS 毫秒级 fMP4 (ISOBMFF) 音视频无损合流器。
 * 原理：只将 moov/moof 读入内存改写 track_ID 与 sequence_number，mdat 保持 Blob.slice 零拷贝引用，
 * 零 WASM 依赖，2GB 视频也能低内存毫秒级合成单个带声音的 MP4。浏览器与 Node 通用。 */
(function (root) {
  function readType(u8, off) {
    return String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
  }
  function writeType(u8, off, type) {
    for (let i = 0; i < 4; i++) u8[off + i] = type.charCodeAt(i);
  }
  function makeBox(type, parts) {
    let total = 8;
    for (const p of parts) total += p.byteLength;
    const out = new Uint8Array(total);
    new DataView(out.buffer).setUint32(0, total);
    writeType(out, 4, type);
    let pos = 8;
    for (const p of parts) { out.set(p, pos); pos += p.byteLength; }
    return out;
  }

  function parseSubBoxes(u8, start, end) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const list = [];
    let off = start;
    while (off + 8 <= end) {
      let size = dv.getUint32(off);
      const type = readType(u8, off + 4);
      let hdr = 8;
      if (size === 1) {
        if (off + 16 > end) break;
        size = Number(dv.getBigUint64(off + 8));
        hdr = 16;
      } else if (size === 0) {
        size = end - off;
      }
      if (size < hdr || off + size > end) break;
      list.push({ type, off, size, hdr, data: u8.subarray(off, off + size), body: u8.subarray(off + hdr, off + size) });
      off += size;
    }
    return list;
  }

  async function scanTopLevel(blob) {
    const len = blob.size;
    let off = 0;
    let ftyp = null;
    let moov = null;
    const frags = [];
    let pendingMoof = null;

    while (off + 8 <= len) {
      const headBuf = await blob.slice(off, Math.min(off + 16, len)).arrayBuffer();
      const u8 = new Uint8Array(headBuf);
      const dv = new DataView(headBuf);
      let size = dv.getUint32(0);
      const type = readType(u8, 4);
      let hdr = 8;
      if (size === 1) {
        if (headBuf.byteLength < 16) return null;
        size = Number(dv.getBigUint64(8));
        hdr = 16;
      } else if (size === 0) {
        size = len - off;
      }
      if (size < hdr || off + size > len) return null;

      if (type === 'ftyp' && !ftyp) {
        ftyp = new Uint8Array(await blob.slice(off, off + size).arrayBuffer());
      } else if (type === 'moov' && !moov) {
        moov = new Uint8Array(await blob.slice(off, off + size).arrayBuffer());
      } else if (type === 'moof') {
        pendingMoof = { off, size };
      } else if (type === 'mdat' && pendingMoof) {
        frags.push({ moofOff: pendingMoof.off, moofSize: pendingMoof.size, mdatOff: off, mdatSize: size });
        pendingMoof = null;
      }
      off += size;
    }
    if (!moov || !frags.length) return null;
    return { blob, ftyp, moov, frags };
  }

  function getTkhdTrackId(trakBytes) {
    const subs = parseSubBoxes(trakBytes, 8, trakBytes.byteLength);
    const tkhd = subs.find((b) => b.type === 'tkhd');
    if (!tkhd) return null;
    const dv = new DataView(tkhd.body.buffer, tkhd.body.byteOffset, tkhd.body.byteLength);
    const ver = tkhd.body[0];
    const idOff = ver === 1 ? 20 : 12;
    if (idOff + 4 > tkhd.body.byteLength) return null;
    return dv.getUint32(idOff);
  }

  function cloneAndRewriteTrak(trakBytes, newId) {
    const copy = new Uint8Array(trakBytes);
    const subs = parseSubBoxes(copy, 8, copy.byteLength);
    const tkhd = subs.find((b) => b.type === 'tkhd');
    if (!tkhd) return null;
    const dv = new DataView(tkhd.body.buffer, tkhd.body.byteOffset, tkhd.body.byteLength);
    const ver = tkhd.body[0];
    const idOff = ver === 1 ? 20 : 12;
    if (idOff + 4 > tkhd.body.byteLength) return null;
    dv.setUint32(idOff, newId);
    return copy;
  }

  function rewriteTrex(trexBytes, idMap) {
    const copy = new Uint8Array(trexBytes);
    if (copy.byteLength < 16) return copy;
    const dv = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
    const oldId = dv.getUint32(12);
    if (idMap.has(oldId)) dv.setUint32(12, idMap.get(oldId));
    return copy;
  }

  function rewriteMoof(moofBytes, seqNum, idMap) {
    const copy = new Uint8Array(moofBytes);
    const subs = parseSubBoxes(copy, 8, copy.byteLength);
    for (const b of subs) {
      if (b.type === 'mfhd' && b.body.byteLength >= 8) {
        const dv = new DataView(b.body.buffer, b.body.byteOffset, b.body.byteLength);
        dv.setUint32(4, seqNum);
      } else if (b.type === 'traf') {
        const tsubs = parseSubBoxes(b.data, b.hdr, b.size);
        const tfhd = tsubs.find((x) => x.type === 'tfhd');
        if (tfhd && tfhd.body.byteLength >= 8) {
          const dv = new DataView(tfhd.body.buffer, tfhd.body.byteOffset, tfhd.body.byteLength);
          const flags = (tfhd.body[1] << 16) | (tfhd.body[2] << 8) | tfhd.body[3];
          // 若存在绝对文件偏移 base-data-offset 且未设 default-base-is-moof，安全回退不合并
          if ((flags & 0x000001) && !(flags & 0x020000)) return null;
          if (idMap) {
            const oldId = dv.getUint32(4);
            if (idMap.has(oldId)) dv.setUint32(4, idMap.get(oldId));
          }
        }
      }
    }
    return copy;
  }

  /**
   * 合并两个 fMP4 Blob（视频 + 音频）为单个标准带声音的 MP4 Blob。
   * 若任一输入不是标准 fMP4 或包含无法安全重写的盒子，返回 null（由调用方安全回退）。
   */
  async function mergeFmp4(videoBlob, audioBlob) {
    const v = await scanTopLevel(videoBlob);
    const a = await scanTopLevel(audioBlob);
    if (!v || !a) return null;

    const vSubs = parseSubBoxes(v.moov, 8, v.moov.byteLength);
    const aSubs = parseSubBoxes(a.moov, 8, a.moov.byteLength);
    const vMvhdBox = vSubs.find((b) => b.type === 'mvhd');
    if (!vMvhdBox) return null;

    let maxId = 0;
    for (const b of vSubs) {
      if (b.type === 'trak') {
        const id = getTkhdTrackId(b.data);
        if (id && id > maxId) maxId = id;
      }
    }
    if (!maxId) return null;

    const idMap = new Map();
    const newATraks = [];
    for (const b of aSubs) {
      if (b.type === 'trak') {
        const oldId = getTkhdTrackId(b.data);
        if (!oldId) return null;
        const newId = ++maxId;
        idMap.set(oldId, newId);
        const rw = cloneAndRewriteTrak(b.data, newId);
        if (!rw) return null;
        newATraks.push(rw);
      }
    }
    if (!newATraks.length) return null;

    // 更新 mvhd 的 next_track_ID
    const mvhdCopy = new Uint8Array(vMvhdBox.data);
    if (mvhdCopy.byteLength >= 108) {
      const dv = new DataView(mvhdCopy.buffer, mvhdCopy.byteOffset, mvhdCopy.byteLength);
      dv.setUint32(mvhdCopy.byteLength - 4, maxId + 1);
    }

    // 合并 mvex（保留视频的 mehd/trex，追加改写后的音频 trex）
    const vMvex = vSubs.find((b) => b.type === 'mvex');
    const aMvex = aSubs.find((b) => b.type === 'mvex');
    const mvexParts = [];
    if (vMvex) {
      for (const b of parseSubBoxes(vMvex.data, vMvex.hdr, vMvex.size)) mvexParts.push(b.data);
    }
    if (aMvex) {
      for (const b of parseSubBoxes(aMvex.data, aMvex.hdr, aMvex.size)) {
        if (b.type === 'trex') mvexParts.push(rewriteTrex(b.data, idMap));
      }
    }

    const moovParts = [mvhdCopy];
    for (const b of vSubs) {
      if (b.type === 'mvhd' || b.type === 'mvex') continue;
      moovParts.push(b.data);
    }
    for (const t of newATraks) moovParts.push(t);
    if (mvexParts.length) moovParts.push(makeBox('mvex', mvexParts));

    const mergedMoov = makeBox('moov', moovParts);

    // 默认 ftyp（若视频缺失则使用音频或标准 iso5）
    const ftyp = v.ftyp || a.ftyp || makeBox('ftyp', [new Uint8Array([
      0x69, 0x73, 0x6f, 0x35, 0, 0, 0, 1, 0x69, 0x73, 0x6f, 0x35, 0x64, 0x61, 0x73, 0x68,
    ])]);

    // 按比例交错排列视频和音频分片，兼顾流畅播放与快进 seek
    const out = [ftyp, mergedMoov];
    let vi = 0, ai = 0, seq = 1;
    const vLen = v.frags.length, aLen = a.frags.length;
    while (vi < vLen || ai < aLen) {
      const pickVideo = vi < vLen && (ai >= aLen || vi / vLen <= ai / aLen);
      const src = pickVideo ? v : a;
      const frag = src.frags[pickVideo ? vi++ : ai++];
      const moofRaw = new Uint8Array(await src.blob.slice(frag.moofOff, frag.moofOff + frag.moofSize).arrayBuffer());
      const moofFixed = rewriteMoof(moofRaw, seq++, pickVideo ? null : idMap);
      if (!moofFixed) return null;
      out.push(moofFixed);
      out.push(src.blob.slice(frag.mdatOff, frag.mdatOff + frag.mdatSize));
    }
    return new Blob(out, { type: 'video/mp4' });
  }

  const api = { mergeFmp4 };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VGMp4Merge = api;
})(typeof self !== 'undefined' ? self : this);
