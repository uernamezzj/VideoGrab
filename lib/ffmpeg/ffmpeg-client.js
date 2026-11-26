/* VideoGrab 按需懒加载 FFmpeg WASM 客户端：平时 0 内存占用，仅在需要 WebM/VP9 合流、转 MP3 或特殊封装兜底时才拉起 Worker，空闲 60s 自动销毁释放内存。 */
(function (root) {
  let worker = null;
  let loadP = null;
  let msgSeq = 1;
  let idleTimer = null;
  let activeJobs = 0;
  let jobChain = Promise.resolve();
  const pending = new Map();
  let curProgressCb = null;
  let lastLogs = [];

  function scheduleIdleKill() {
    clearTimeout(idleTimer);
    if (activeJobs > 0 || !worker) return;
    idleTimer = setTimeout(() => {
      if (activeJobs === 0 && worker) {
        try { worker.terminate(); } catch {}
        worker = null;
        loadP = null;
      }
    }, 60000);
  }

  function callWorker(type, data, transfer = []) {
    return new Promise((resolve, reject) => {
      if (!worker) return reject(new Error('FFmpeg worker 未启动'));
      const id = msgSeq++;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, type, data }, transfer);
    });
  }

  async function ensureLoaded() {
    clearTimeout(idleTimer);
    if (loadP) return loadP;
    loadP = (async () => {
      const workerUrl = chrome.runtime.getURL('lib/ffmpeg/worker.js');
      const coreURL = chrome.runtime.getURL('lib/ffmpeg/core.js');
      const wasmURL = chrome.runtime.getURL('lib/ffmpeg/core.wasm');
      worker = new Worker(workerUrl);
      worker.onmessage = ({ data: { id, type, data } }) => {
        if (type === 'PROGRESS') {
          if (curProgressCb && data && typeof data.progress === 'number') {
            try { curProgressCb(Math.max(0, Math.min(1, data.progress))); } catch {}
          }
          return;
        }
        if (type === 'LOG') {
          if (data && data.message) {
            lastLogs.push(data.message);
            if (lastLogs.length > 30) lastLogs.shift();
          }
          return;
        }
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        if (type === 'ERROR') p.reject(new Error(String(data || 'FFmpeg worker error')));
        else p.resolve(data);
      };
      worker.onerror = (err) => {
        for (const p of pending.values()) p.reject(new Error(err.message || 'FFmpeg worker crashed'));
        pending.clear();
        worker = null;
        loadP = null;
      };
      await callWorker('LOAD', { coreURL, wasmURL });
    })().catch((e) => {
      if (worker) { try { worker.terminate(); } catch {} }
      worker = null;
      loadP = null;
      throw e;
    });
    return loadP;
  }

  function withJob(fn) {
    const p = jobChain.then(async () => {
      activeJobs++;
      clearTimeout(idleTimer);
      try {
        await ensureLoaded();
        return await fn();
      } finally {
        activeJobs--;
        curProgressCb = null;
        scheduleIdleKill();
      }
    });
    jobChain = p.catch(() => {});
    return p;
  }

  async function safeUnlink(paths) {
    for (const p of paths) {
      try { await callWorker('DELETE_FILE', { path: p }); } catch {}
    }
  }

  const normExt = (e) => (e === 'weba' ? 'webm' : (e || 'mp4'));

  async function muxStreams(vBlob, aBlob, vExt = 'mp4', aExt = 'm4a', outExt = '', onProgress = null) {
    return withJob(async () => {
      const uid = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
      const vPath = `v_${uid}.${normExt(vExt)}`;
      const aPath = `a_${uid}.${normExt(aExt)}`;
      const isWebm = vExt === 'webm' || aExt === 'weba' || aExt === 'opus' || aExt === 'webm';
      const targetExt = outExt || (isWebm ? 'webm' : 'mp4');
      const outPath = `o_${uid}.${targetExt}`;
      const created = [vPath, aPath, outPath];
      try {
        const [vb, ab] = await Promise.all([vBlob.arrayBuffer(), aBlob.arrayBuffer()]);
        const vu = new Uint8Array(vb), au = new Uint8Array(ab);
        await callWorker('WRITE_FILE', { path: vPath, data: vu }, [vu.buffer]);
        await callWorker('WRITE_FILE', { path: aPath, data: au }, [au.buffer]);
        curProgressCb = onProgress;
        lastLogs = [];
        const args = ['-i', vPath, '-i', aPath, '-c', 'copy'];
        if (targetExt === 'mp4') args.push('-movflags', '+faststart');
        args.push(outPath);
        let ret = await callWorker('EXEC', { args, timeout: -1 });
        let finalPath = outPath, finalExt = targetExt;
        // 若容器不兼容（如 VP9 + AAC 放进 webm/mp4 失败），自动无损封装进 MKV
        if (ret !== 0 && targetExt !== 'mkv') {
          finalExt = 'mkv';
          finalPath = `o_${uid}.mkv`;
          created.push(finalPath);
          lastLogs = [];
          ret = await callWorker('EXEC', { args: ['-i', vPath, '-i', aPath, '-c', 'copy', finalPath], timeout: -1 });
        }
        if (ret !== 0) throw new Error('FFmpeg 合流失败 (code=' + ret + '): ' + lastLogs.slice(-3).join(' | '));
        const outBytes = await callWorker('READ_FILE', { path: finalPath });
        const mime = finalExt === 'webm' ? 'video/webm' : finalExt === 'mkv' ? 'video/x-matroska' : 'video/mp4';
        return { blob: new Blob([outBytes], { type: mime }), ext: finalExt };
      } finally {
        await safeUnlink(created);
      }
    });
  }

  async function convertToMp3(inBlob, inExt = 'm4a', onProgress = null) {
    return withJob(async () => {
      const uid = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
      const inPath = `in_${uid}.${normExt(inExt)}`;
      const outPath = `out_${uid}.mp3`;
      try {
        const ab = await inBlob.arrayBuffer();
        const u8 = new Uint8Array(ab);
        await callWorker('WRITE_FILE', { path: inPath, data: u8 }, [u8.buffer]);
        curProgressCb = onProgress;
        lastLogs = [];
        const ret = await callWorker('EXEC', {
          args: ['-i', inPath, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', outPath],
          timeout: -1,
        });
        if (ret !== 0) throw new Error('FFmpeg 转 MP3 失败 (code=' + ret + '): ' + lastLogs.slice(-3).join(' | '));
        const outBytes = await callWorker('READ_FILE', { path: outPath });
        return { blob: new Blob([outBytes], { type: 'audio/mpeg' }), ext: 'mp3' };
      } finally {
        await safeUnlink([inPath, outPath]);
      }
    });
  }

  async function remuxToMp4(inBlob, inExt = 'ts', onProgress = null) {
    return withJob(async () => {
      const uid = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
      const inPath = `in_${uid}.${inExt || 'ts'}`;
      const outPath = `out_${uid}.mp4`;
      try {
        const ab = await inBlob.arrayBuffer();
        const u8 = new Uint8Array(ab);
        await callWorker('WRITE_FILE', { path: inPath, data: u8 }, [u8.buffer]);
        curProgressCb = onProgress;
        lastLogs = [];
        const ret = await callWorker('EXEC', {
          args: ['-i', inPath, '-c', 'copy', '-movflags', '+faststart', outPath],
          timeout: -1,
        });
        if (ret !== 0) throw new Error('FFmpeg 封装 MP4 失败 (code=' + ret + ')');
        const outBytes = await callWorker('READ_FILE', { path: outPath });
        return { blob: new Blob([outBytes], { type: 'video/mp4' }), ext: 'mp4' };
      } finally {
        await safeUnlink([inPath, outPath]);
      }
    });
  }

  root.VGFFmpeg = { muxStreams, convertToMp3, remuxToMp4 };
})(typeof self !== 'undefined' ? self : this);
