/* VideoGrab YouTube MAIN-world 轻量化助手（仅注入 youtube.com）：
 * 1. 复用页面原生 BotGuard 铸造正版 PO Token（供 4K 直链与 HLS 过 403）；
 * 2. 复用页面内存中的 window._yt_player 构造器 0.1ms 解密 n 签名（零 AST/沙箱开销）。 */
(() => {
  if (window.__vgYt) return;
  const st = { minter: null, ready: false, bgChallenge: null, ctorName: null, nCache: new Map() };

  const b64ToU8 = (s) => {
    s = s.replace(/[-_.]/g, (c) => ({ '-': '+', _: '/', '.': '=' }[c]));
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  const u8ToB64 = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_');

  function parseCreate(arr) {
    let n = [];
    if (arr.length > 1 && typeof arr[1] === 'string') {
      const u = b64ToU8(arr[1]);
      n = JSON.parse(new TextDecoder().decode(u.map((b) => (b + 97) & 0xff)) || '[]');
    } else if (arr.length && typeof arr[0] === 'object') {
      n = arr[0];
    }
    return { program: n[4], globalName: n[5] };
  }

  async function initMinter(createData, genData) {
    try {
      let chal = null;
      if (createData) chal = parseCreate(createData);
      else if (st.bgChallenge) chal = st.bgChallenge;
      else if (window.ytAtR) chal = JSON.parse(window.ytAtR).bgChallenge;
      if (!chal || !chal.globalName || !window[chal.globalName]) return;

      let resSnap;
      const snapP = new Promise((r) => { resSnap = r; });
      await window[chal.globalName].a(chal.program, (snapFn) => resSnap(snapFn), true, undefined, () => {}, [[], []]);
      const webPoSignalOutput = [];
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('snap timeout')), 4000);
        snapP.then((snapFn) => snapFn(() => { clearTimeout(timer); resolve(); }, [undefined, undefined, webPoSignalOutput, undefined]));
      });
      const [integrityToken, ttl] = genData;
      const rawMint = await webPoSignalOutput[0](b64ToU8(integrityToken));
      if (typeof rawMint !== 'function') return;
      st.minter = {
        expiry: Date.now() + (ttl || 3600) * 1000,
        async mint(binding) {
          const bytes = await rawMint(new TextEncoder().encode(binding));
          return u8ToB64(bytes);
        },
      };
      st.ready = true;
    } catch {}
  }

  // 轻量拦截 BotGuard 握手 XHR（仅匹配 3 条路径，其余零开销直通）
  const X = XMLHttpRequest.prototype;
  const origOpen = X.open, origSend = X.send;
  X.open = function (m, u) { this.__vgUrl = u; return origOpen.apply(this, arguments); };
  X.send = function () {
    this.addEventListener('readystatechange', () => {
      if (this.readyState !== 4) return;
      const u = this.responseURL || this.__vgUrl || '';
      if (/^https?:\/\/(?:(?:jnn-pa\.googleapis\.com\/\$rpc\/google\.internal\.waa\.v1\.Waa)|(?:[^.]+\.youtube\.com\/api\/jnn\/v1))\/(?:Create|GenerateIT)/i.test(u)) {
        const api = u.match(/(v1\.Waa|jnn\/v1)\/(\w+)/)?.[2];
        try {
          st[api] = JSON.parse(this.response);
          if (api === 'GenerateIT') initMinter(st.Create, st.GenerateIT);
        } catch {}
      } else if (/[^.]+\.youtube\.com\/youtubei\/v1\/att\/get/i.test(u)) {
        try { st.bgChallenge = JSON.parse(this.response).bgChallenge; } catch {}
      }
    });
    return origSend.apply(this, arguments);
  };

  // 拦截 window.ytAtN 捕获首屏 bgChallenge
  try {
    let orig = window.ytAtN;
    const wrap = (fn) => (typeof fn !== 'function' ? fn : new Proxy(fn, {
      apply(t, th, args) {
        try { if (args?.[0]?.R) st.bgChallenge = JSON.parse(args[0].R).bgChallenge; } catch {}
        return Reflect.apply(t, th, args);
      },
    }));
    if (orig) window.ytAtN = wrap(orig);
    else Object.defineProperty(window, 'ytAtN', { configurable: true, get: () => orig, set: (v) => { orig = wrap(v); } });
  } catch {}

  // 自动定位页面 base.js 里的 URL 构造器名（例如 g.Xo）
  async function findCtor() {
    if (st.ctorName && window._yt_player && window._yt_player[st.ctorName]) return window._yt_player[st.ctorName];
    try {
      const baseEl = document.querySelector('script[src$="base.js"]');
      if (baseEl && baseEl.src) {
        const js = await (await fetch(baseEl.src)).text();
        const m = js.match(/new g\.([A-Za-z0-9_$]+)\([a-zA-Z],!0\)\)\.get\("n"\)/);
        if (m && window._yt_player && window._yt_player[m[1]]) {
          st.ctorName = m[1];
          return window._yt_player[m[1]];
        }
      }
    } catch {}
    // 兜底扫描 _yt_player 里的构造器
    if (window._yt_player) {
      for (const [k, fn] of Object.entries(window._yt_player)) {
        if (fn && fn.prototype && typeof fn.prototype.get === 'function' && fn.length > 1 && /\.url/.test(fn.toString())) {
          st.ctorName = k;
          return fn;
        }
      }
    }
    return null;
  }

  async function decipherOneN(ctor, rawN) {
    if (!rawN) return rawN;
    if (st.nCache.has(rawN)) return st.nCache.get(rawN);
    try {
      const inst = new ctor('https://rr1.googlevideo.com/videoplayback?expire=1799999999&n=' + encodeURIComponent(rawN), true);
      let out = inst && inst.get ? inst.get('n') : null;
      if (out === rawN && inst) {
        const skip = new Set(['constructor', 'clone', 'set', 'get', 'toString']);
        for (const k of Object.getOwnPropertyNames(Object.getPrototypeOf(inst))) {
          if (!skip.has(k) && typeof inst[k] === 'function') { try { inst[k](); } catch {} }
        }
        out = inst.get('n');
      }
      if (out && typeof out === 'string' && out !== rawN) {
        st.nCache.set(rawN, out);
        return out;
      }
    } catch {}
    return rawN;
  }

  window.__vgYt = {
    async waitMinter(maxMs = 3000) {
      const t0 = Date.now();
      while (!st.ready && Date.now() - t0 < maxMs) await new Promise((r) => setTimeout(r, 120));
      return st.ready;
    },
    async mint(binding) {
      if (!binding || !st.ready || !st.minter) return '';
      try { return await st.minter.mint(binding); } catch { return ''; }
    },
    async decipherNList(nValues) {
      const ctor = await findCtor();
      const map = {};
      if (!ctor) return map;
      for (const n of nValues) {
        if (n && !(n in map)) map[n] = await decipherOneN(ctor, n);
      }
      return map;
    },
  };
})();
