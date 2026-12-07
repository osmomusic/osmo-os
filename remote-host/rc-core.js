/* Osmo Remote — connection core (Osmo Softwares)
 * Shared by the viewer inside Osmo OS (a copy is inlined in index.html) and by Osmo Remote Host.
 *
 * How a connection works
 *  1. Both sides meet through public MQTT servers (two, for redundancy), which only pass the WebRTC
 *     connection offer between them. These messages are encrypted (AES-GCM) with a key derived from
 *     the password, so the servers and anyone listening see nothing useful, and messages from people
 *     without the password are ignored. After that, video and control travel directly between the
 *     two computers, encrypted by WebRTC (DTLS-SRTP).
 *  2. The password is never sent. The host sends a random challenge; the viewer answers with
 *     HMAC-SHA256(key, challenge + both DTLS fingerprints), where key = PBKDF2(password, host ID).
 *     Binding the fingerprints means a man in the middle (even the signaling server) cannot relay
 *     the login. The host then proves it knows the password too, so a fake host is detected.
 *  3. Only after a successful login does the host add its screen to the connection.
 */
(function (root) {
  'use strict';
  const BROKERS = root.OSMO_RC_SIG || ['wss://broker.emqx.io:8084/mqtt', 'wss://test.mosquitto.org:8081']; // override only for local tests
  const TOPIC = 'osmo-remote/v1/';
  const ICE = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];
  const KDF_ITER = 310000;
  const enc = new TextEncoder();
  const b64 = (u8) => btoa(String.fromCharCode(...new Uint8Array(u8)));
  const unb64 = (s) => Uint8Array.from(atob(String(s)), (c) => c.charCodeAt(0));
  const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
  function randInt(n) { const lim = Math.floor(4294967296 / n) * n, b = new Uint32Array(1); do crypto.getRandomValues(b); while (b[0] >= lim); return b[0] % n; }

  /* ---------- IDs and passwords ---------- */
  const PW_ABC = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alike characters (0/o, 1/l/i)
  function newId() { let s = String(1 + randInt(9)); for (let i = 0; i < 8; i++) s += randInt(10); return s; }
  function newOneTime(len = 10) { let s = ''; for (let i = 0; i < len; i++) s += PW_ABC[randInt(PW_ABC.length)]; return s; }
  const cleanId = (v) => String(v || '').replace(/\D/g, '');
  const fmtId = (id) => cleanId(id).replace(/(\d{3})(?=\d)/g, '$1 ');
  const fmtPw = (p) => String(p).replace(/(.{5})(?=.)/g, '$1-');
  const normPw = (p) => String(p || '').trim();

  async function deriveKey(password, id) {
    const base = await crypto.subtle.importKey('raw', enc.encode(normPw(password)), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('osmo-remote:' + cleanId(id)), iterations: KDF_ITER }, base, 256);
    return new Uint8Array(bits);
  }
  async function hmac(keyBytes, ...parts) {
    const k = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(parts.join('|'))));
  }
  function same(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; }
  const fp = (sdp) => { const m = /a=fingerprint:(\S+) ([0-9A-Fa-f:]+)/.exec(sdp || ''); return m ? (m[1] + ' ' + m[2]).toLowerCase() : ''; };
  const bind = (pc) => [fp(pc.localDescription && pc.localDescription.sdp), fp(pc.remoteDescription && pc.remoteDescription.sdp)].sort().join('/');

  /* ---------- message encryption for signaling ---------- */
  async function sigKey(pwKey) { // separate AES key, derived from the password key
    const raw = await hmac(pwKey, 'signal-aes');
    return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  }
  async function seal(k, obj, outer) {
    const iv = rand(12), ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, enc.encode(JSON.stringify(obj)));
    return JSON.stringify({ v: 1, iv: b64(iv), ct: b64(ct), ...(outer || {}) });
  }
  async function open(k, text) {
    try { const m = JSON.parse(text); if (m.v !== 1) return null; return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(m.iv) }, k, unb64(m.ct)))); } catch (e) { return null; }
  }

  /* ---------- signaling over MQTT (minimal MQTT 3.1.1 over WebSocket, QoS 0) ---------- */
  const td = new TextDecoder();
  const vlen = (n) => { const o = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; o.push(b); } while (n); return o; };
  const mstr = (x) => { const b = typeof x === 'string' ? enc.encode(x) : x; return [b.length >> 8, b.length & 255, ...b]; };
  const pkt = (h, body) => new Uint8Array([h, ...vlen(body.length), ...body]);
  class Broker {
    constructor(url, topic, onText, onState) { this.url = url; this.topic = topic; this.onText = onText; this.onState = onState; this.closed = false; this.tries = 0; this.ok = false; this.open(); }
    open() {
      if (this.closed) return;
      let ws; try { ws = this.ws = new WebSocket(this.url, 'mqtt'); } catch (e) { return this.retry(); }
      ws.binaryType = 'arraybuffer'; let buf = new Uint8Array(0);
      ws.onopen = () => ws.send(pkt(0x10, [...mstr('MQTT'), 4, 2, 0, 60, ...mstr('osmo' + b64(rand(9)).replace(/[^a-z0-9]/gi, ''))]));
      ws.onmessage = (e) => {
        const d = new Uint8Array(e.data), nb = new Uint8Array(buf.length + d.length); nb.set(buf); nb.set(d, buf.length); buf = nb;
        while (buf.length >= 2) {
          let i = 1, mul = 1, len = 0, c; do { if (i >= buf.length) return; c = buf[i++]; len += (c & 127) * mul; mul *= 128; } while (c & 128);
          if (buf.length < i + len) return;
          const type = buf[0] >> 4, body = buf.slice(i, i + len); buf = buf.slice(i + len);
          if (type === 2) { if (body[1] !== 0) return ws.close(); ws.send(pkt(0x82, [0, 1, ...mstr(this.topic), 0])); }
          else if (type === 9) { this.ok = true; this.tries = 0; this.onState(); }
          else if (type === 3) { const tl = (body[0] << 8) | body[1]; if (body.length - 2 - tl > 64000) continue; this.onText(td.decode(body.slice(2 + tl))); }
        }
      };
      ws.onclose = () => { clearInterval(this.ping); this.ok = false; this.onState(); this.retry(); };
      ws.onerror = () => {};
      this.ping = setInterval(() => { if (ws.readyState === 1) ws.send(new Uint8Array([0xC0, 0])); }, 25000);
    }
    retry() { if (!this.closed) setTimeout(() => this.open(), Math.min(30000, 1500 * 2 ** this.tries++)); }
    publish(topic, text) { if (this.ok && this.ws.readyState === 1) this.ws.send(pkt(0x30, [...mstr(topic), ...enc.encode(text)])); }
    close() { this.closed = true; clearInterval(this.ping); try { this.ws.send(new Uint8Array([0xE0, 0])); this.ws.close(); } catch (e) {} }
  }
  // listens on one topic on every broker; drops duplicates (the same message arrives once per broker)
  class Signal {
    constructor(topic, { onText, onState } = {}) {
      const seen = new Set();
      this.onState = onState || (() => {});
      this.list = BROKERS.map((u) => new Broker(u, topic, (t) => { const h = t.length + ':' + t.slice(-40); if (seen.has(h)) return; seen.add(h); if (seen.size > 500) seen.clear(); onText && onText(t); }, () => this.state()));
      this.state();
    }
    state() { this.onState(this.list && this.list.some((b) => b.ok) ? 'open' : 'connecting'); }
    publish(topic, text) { this.list.forEach((b) => b.publish(topic, text)); }
    close() { this.list.forEach((b) => b.close()); }
  }

  /* ---------- viewer: connect to a host ---------- */
  // events: onState(state, detail), onStream(MediaStream), onInfo(info)
  function connect(hostId, password, ev = {}) {
    const id = cleanId(hostId), me = b64(rand(12)).replace(/[^a-z0-9]/gi, '').slice(0, 14);
    const st = (s, d) => ev.onState && ev.onState(s, d);
    if (id.length !== 9) { st('bad-id'); return null; }
    const pc = new RTCPeerConnection({ iceServers: ICE });
    const dc = pc.createDataChannel('osmo', { ordered: true });
    let sig, key, skey, authed = false, done = false, called = false, vn = b64(rand(16));
    const fail = (s, d) => { if (done) return; done = true; st(s, d); api.close(true); };
    const timer = setTimeout(() => fail('timeout'), 30000);
    const keyP = deriveKey(password, id).then(async (k) => { key = k; skey = await sigKey(k); return k; });
    const toHost = async (o) => sig && skey && sig.publish(TOPIC + id, await seal(skey, { ...o, from: me }, { from: me }));
    pc.ontrack = (e) => { ev.onStream && ev.onStream(e.streams[0] || new MediaStream([e.track])); };
    pc.onicecandidate = (e) => { if (e.candidate && !authed) toHost({ t: 'CANDIDATE', c: e.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => { if (/failed|closed/.test(pc.connectionState)) fail(authed ? 'ended' : 'unreachable'); else if (pc.connectionState === 'disconnected' && authed) st('unstable'); else if (pc.connectionState === 'connected' && authed) st('connected'); };
    dc.onmessage = async (e) => {
      let m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m.t === 'hello' && typeof m.nonce === 'string') {
        st('auth');
        const mac = await hmac(key, 'viewer', m.nonce, vn, bind(pc));
        dc.send(JSON.stringify({ t: 'auth', vn, mac: b64(mac) }));
      } else if (m.t === 'ok') {
        const want = await hmac(key, 'host', vn, bind(pc));
        if (!same(want, unb64(m.mac || ''))) return fail('fake-host'); // the other side does not know the password
        authed = true; clearTimeout(timer); sig && sig.close(); sig = null;
        ev.onInfo && ev.onInfo({ name: String(m.name || '').slice(0, 60), control: !!m.control });
        st('connected');
      } else if (m.t === 'sdp' && authed && m.sdp && m.sdp.type === 'offer') {
        await pc.setRemoteDescription(m.sdp);
        await pc.setLocalDescription(await pc.createAnswer());
        dc.send(JSON.stringify({ t: 'sdp', sdp: pc.localDescription }));
      } else if (m.t === 'ice' && authed && m.c) { pc.addIceCandidate(m.c).catch(() => {}); }
      else if (m.t === 'denied') fail('denied');
      else if (m.t === 'busy') fail('busy');
      else if (m.t === 'locked') fail('locked', m.wait | 0);
      else if (m.t === 'bye') fail('ended');
      else if (m.t === 'info' && authed) ev.onInfo && ev.onInfo({ name: String(m.name || '').slice(0, 60), control: !!m.control });
    };
    const api = {
      send(o) { if (authed && dc.readyState === 'open') dc.send(JSON.stringify(o)); },
      close(silent) { clearTimeout(timer); done = true; try { if (dc.readyState === 'open') dc.send(JSON.stringify({ t: 'bye' })); } catch (e) {} try { sig && sig.close(); } catch (e) {} try { pc.close(); } catch (e) {} if (!silent) st('closed'); },
      get authed() { return authed; }
    };
    sig = new Signal(TOPIC + id + '/' + me, {
      onState: async (s) => {
        if (s !== 'open' || called) return;
        called = true; st('calling');
        await keyP;
        pc.addTransceiver('video', { direction: 'recvonly' });
        await pc.setLocalDescription(await pc.createOffer());
        // send twice, a second apart, in case one broker connected a moment later
        const offer = { t: 'OFFER', sdp: pc.localDescription };
        toHost(offer); setTimeout(() => !authed && !done && toHost(offer), 1200);
      },
      onText: async (text) => {
        if (!skey) return;
        if (/^\{"v":0,"t":"denied"\}$/.test(text)) return fail('denied'); // the host could not read our message: wrong password
        const p = await open(skey, text); if (!p || typeof p.t !== 'string') return; // not from the host: ignored
        if (p.t === 'ANSWER' && p.sdp && !pc.currentRemoteDescription) await pc.setRemoteDescription(p.sdp).catch(() => fail('unreachable'));
        else if (p.t === 'CANDIDATE' && p.c) pc.addIceCandidate(p.c).catch(() => {});
        else if (p.t === 'REJECT') fail(p.reason === 'busy' ? 'busy' : 'locked', p.wait | 0);
      }
    });
    return api;
  }

  /* ---------- host: accept connections ---------- */
  // opts: id, keys() -> [Uint8Array...] (one-time and fixed password keys), name, control(),
  //       getStream() -> Promise<MediaStream>, onInput(msg), onState(state, detail), onFail()
  function host(opts) {
    const id = cleanId(opts.id), st = (s, d) => opts.onState && opts.onState(s, d);
    let session = null, fails = 0, lockUntil = 0;
    // a message is accepted only if it decrypts with a current password; anything else is ignored
    let skeys = [], skeyFor = new Map();
    async function refreshKeys() { skeys = []; skeyFor = new Map(); for (const k of opts.keys()) if (k) { const sk = await sigKey(k); skeys.push(sk); skeyFor.set(sk, k); } }
    let busyDecrypt = Promise.resolve(), lastDenied = 0;
    const deniedTo = new Set();
    const reply = async (sk, peer, o) => sig.publish(TOPIC + id + '/' + peer, await seal(sk, o));
    const sig = new Signal(TOPIC + id, {
      onState: (s) => st('signal-' + s),
      onText: (text) => {
        busyDecrypt = busyDecrypt.then(async () => {
          if (text.length > 60000) return;
          let p = null, sk = null;
          for (const k of skeys) { p = await open(k, text); if (p) { sk = k; break; } }
          if (!p) { // wrong password: say so (plain, rate limited) so the viewer does not wait for nothing
            let o; try { o = JSON.parse(text); } catch (e) { return; }
            const f = o && o.v === 1 && typeof o.from === 'string' && /^[A-Za-z0-9]{6,20}$/.test(o.from) ? o.from : null;
            if (!f || deniedTo.has(f) || Date.now() - lastDenied < 500) return;
            deniedTo.add(f); lastDenied = Date.now(); if (deniedTo.size > 200) deniedTo.clear();
            sig.publish(TOPIC + id + '/' + f, '{"v":0,"t":"denied"}');
            fails++; if (fails >= 10) { opts.onFail && opts.onFail(fails); }
            return st('denied', { fails, wait: 0 });
          }
          if (!p || typeof p.t !== 'string' || typeof p.from !== 'string' || !/^[A-Za-z0-9]{6,20}$/.test(p.from)) return;
          const from = p.from;
          if (p.t === 'OFFER' && p.sdp && p.sdp.type === 'offer') {
            if (session && session.peer === from) return; // the same offer, sent twice
            if (Date.now() < lockUntil) return reply(sk, from, { t: 'REJECT', reason: 'locked', wait: Math.ceil((lockUntil - Date.now()) / 1000) });
            if (session && session.authed) return reply(sk, from, { t: 'REJECT', reason: 'busy' });
            if (session) session.end(true);
            session = accept(from, p.sdp, sk);
          } else if (p.t === 'CANDIDATE' && p.c && session && session.peer === from && !session.authed) session.pc.addIceCandidate(p.c).catch(() => {});
        }).catch(() => {});
      }
    });

    function accept(peer, offer, sk) {
      const pc = new RTCPeerConnection({ iceServers: ICE });
      const s = { peer, pc, authed: false, nonce: b64(rand(32)), dc: null, stream: null, ended: false };
      const unauthTimer = setTimeout(() => { if (!s.authed) s.end(true); }, 25000);
      pc.onicecandidate = (e) => {
        if (!e.candidate) return;
        if (!s.authed) reply(sk, peer, { t: 'CANDIDATE', c: e.candidate.toJSON() });
        else s.dc && s.dc.readyState === 'open' && s.dc.send(JSON.stringify({ t: 'ice', c: e.candidate.toJSON() }));
      };
      pc.onconnectionstatechange = () => { if (/failed|closed/.test(pc.connectionState)) s.end(); };
      pc.ondatachannel = (e) => {
        const dc = s.dc = e.channel;
        dc.onopen = () => dc.send(JSON.stringify({ t: 'hello', nonce: s.nonce, v: 1 }));
        dc.onmessage = async (ev) => {
          if (typeof ev.data !== 'string' || ev.data.length > 8192) return;
          let m; try { m = JSON.parse(ev.data); } catch (x) { return; }
          if (!s.authed) {
            if (m.t !== 'auth' || s.tried) return;
            s.tried = true; // one attempt per connection
            const mac = unb64(m.mac || ''), vn = String(m.vn || '').slice(0, 64), b = bind(pc);
            let good = null;
            for (const k of opts.keys()) { if (k && same(await hmac(k, 'viewer', s.nonce, vn, b), mac)) good = k; }
            if (!good) {
              fails++;
              const wait = fails >= 3 ? Math.min(3600, 15 * 2 ** (fails - 3)) : 0;
              if (wait) lockUntil = Date.now() + wait * 1000;
              dc.send(JSON.stringify(wait ? { t: 'locked', wait } : { t: 'denied' }));
              st('denied', { fails, wait });
              opts.onFail && opts.onFail(fails);
              return setTimeout(() => s.end(true), 300);
            }
            fails = 0; s.authed = true; clearTimeout(unauthTimer);
            const info = opts.info ? opts.info() : {};
            dc.send(JSON.stringify({ t: 'ok', mac: b64(await hmac(good, 'host', vn, b)), name: opts.name || '', control: opts.control(), ...info }));
            st('connected', { peer });
            try {
              s.stream = await opts.getStream();
              if (s.ended) return s.stream.getTracks().forEach((t) => t.stop());
              s.stream.getTracks().forEach((t) => { t.contentHint = 'detail'; const snd = pc.addTrack(t, s.stream); const pr = snd.getParameters(); pr.degradationPreference = 'maintain-resolution'; pr.encodings = pr.encodings && pr.encodings.length ? pr.encodings : [{}]; pr.encodings[0].maxBitrate = 6e6; snd.setParameters(pr).catch(() => {}); t.onended = () => s.end(); });
              await pc.setLocalDescription(await pc.createOffer());
              dc.send(JSON.stringify({ t: 'sdp', sdp: pc.localDescription }));
            } catch (err) { st('capture-failed', String(err && err.message || err)); s.end(); }
            return;
          }
          if (m.t === 'sdp' && m.sdp && m.sdp.type === 'answer') return pc.setRemoteDescription(m.sdp).catch(() => {});
          if (m.t === 'ice' && m.c) return pc.addIceCandidate(m.c).catch(() => {});
          if (m.t === 'bye') return s.end();
          if (opts.control()) opts.onInput && opts.onInput(m);
        };
        dc.onclose = () => s.end();
      };
      s.end = (quiet) => {
        if (s.ended) return; s.ended = true; clearTimeout(unauthTimer);
        try { s.dc && s.dc.readyState === 'open' && s.dc.send(JSON.stringify({ t: 'bye' })); } catch (e) {}
        if (s.stream) s.stream.getTracks().forEach((t) => t.stop());
        try { pc.close(); } catch (e) {}
        if (session === s) session = null;
        if (s.authed && !quiet) st('ended'); else if (s.authed) st('ended');
      };
      (async () => {
        await pc.setRemoteDescription(offer);
        await pc.setLocalDescription(await pc.createAnswer());
        reply(sk, peer, { t: 'ANSWER', sdp: pc.localDescription });
      })().catch(() => s.end(true));
      return s;
    }

    refreshKeys();
    return {
      refreshKeys,
      disconnect() { if (session) session.end(); },
      notify(o) { if (session && session.authed && session.dc && session.dc.readyState === 'open') session.dc.send(JSON.stringify({ t: 'info', ...o })); },
      close() { if (session) session.end(); sig.close(); },
      get connected() { return !!(session && session.authed); }
    };
  }

  root.OsmoRC = { connect, host, deriveKey, newId, newOneTime, fmtId, fmtPw, cleanId, normPw, b64, unb64 };
})(typeof window !== 'undefined' ? window : globalThis);
