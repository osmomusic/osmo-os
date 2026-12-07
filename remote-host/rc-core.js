/* Osmo Remote — connection core (Osmo Softwares)
 * Shared by the viewer inside Osmo OS (a copy is inlined in index.html) and by Osmo Remote Host.
 *
 * How a connection works
 *  1. Both sides meet through a public PeerJS signaling server, which only passes the WebRTC
 *     connection offer between them. After that, video and control travel directly between the
 *     two computers, encrypted by WebRTC (DTLS-SRTP).
 *  2. The password is never sent. The host sends a random challenge; the viewer answers with
 *     HMAC-SHA256(key, challenge + both DTLS fingerprints), where key = PBKDF2(password, host ID).
 *     Binding the fingerprints means a man in the middle (even the signaling server) cannot relay
 *     the login. The host then proves it knows the password too, so a fake host is detected.
 *  3. Only after a successful login does the host add its screen to the connection.
 */
(function (root) {
  'use strict';
  const SIG_URL = root.OSMO_RC_SIG || 'wss://0.peerjs.com/peerjs?key=peerjs'; // override only for local tests
  const ICE = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];
  const PREFIX = 'osmorc-';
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

  /* ---------- signaling (PeerJS server protocol) ---------- */
  class Signal {
    constructor(peerId, { onMessage, onState, reconnect = false } = {}) {
      this.id = peerId; this.onMessage = onMessage || (() => {}); this.onState = onState || (() => {});
      this.reconnect = reconnect; this.closed = false; this.tries = 0; this.open();
    }
    open() {
      if (this.closed) return;
      const token = b64(rand(9)).replace(/[^a-z0-9]/gi, '');
      const ws = this.ws = new WebSocket(`${SIG_URL}&id=${encodeURIComponent(this.id)}&token=${token}`);
      this.onState('connecting');
      ws.onmessage = (e) => {
        let m; try { m = JSON.parse(e.data); } catch (x) { return; }
        if (!m || typeof m.type !== 'string') return;
        if (m.type === 'OPEN') { this.tries = 0; this.onState('open'); }
        else if (m.type === 'ID-TAKEN') this.onState('taken');
        else if (m.type === 'ERROR' || m.type === 'INVALID-KEY') this.onState('error');
        else this.onMessage(m);
      };
      ws.onclose = () => {
        clearInterval(this.hb);
        if (this.closed) return;
        this.onState('closed');
        if (this.reconnect) setTimeout(() => this.open(), Math.min(30000, 1500 * 2 ** this.tries++));
      };
      ws.onerror = () => {};
      this.hb = setInterval(() => this.raw({ type: 'HEARTBEAT' }), 5000);
    }
    raw(o) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(o)); }
    send(type, dst, payload) { this.raw({ type, dst, payload }); }
    close() { this.closed = true; clearInterval(this.hb); try { this.ws.close(); } catch (e) {} }
  }

  /* ---------- viewer: connect to a host ---------- */
  // events: onState(state, detail), onStream(MediaStream), onInfo(info)
  function connect(hostId, password, ev = {}) {
    const id = cleanId(hostId), me = PREFIX + 'v' + b64(rand(12)).replace(/[^a-z0-9]/gi, '').slice(0, 14);
    const st = (s, d) => ev.onState && ev.onState(s, d);
    if (id.length !== 9) { st('bad-id'); return null; }
    const pc = new RTCPeerConnection({ iceServers: ICE });
    const dc = pc.createDataChannel('osmo', { ordered: true });
    let sig, key, authed = false, done = false, vn = b64(rand(16));
    const fail = (s, d) => { if (done) return; done = true; st(s, d); api.close(true); };
    const timer = setTimeout(() => fail('timeout'), 30000);
    const keyP = deriveKey(password, id);
    pc.ontrack = (e) => { ev.onStream && ev.onStream(e.streams[0] || new MediaStream([e.track])); };
    pc.onicecandidate = (e) => { if (e.candidate && !authed) sig && sig.send('CANDIDATE', PREFIX + id, { c: e.candidate.toJSON(), from: me }); };
    pc.onconnectionstatechange = () => { if (/failed|closed/.test(pc.connectionState)) fail(authed ? 'ended' : 'unreachable'); else if (pc.connectionState === 'disconnected' && authed) st('unstable'); else if (pc.connectionState === 'connected' && authed) st('connected'); };
    dc.onmessage = async (e) => {
      let m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m.t === 'hello' && typeof m.nonce === 'string') {
        st('auth');
        key = await keyP;
        const mac = await hmac(key, 'viewer', m.nonce, vn, bind(pc));
        dc.send(JSON.stringify({ t: 'auth', vn, mac: b64(mac) }));
      } else if (m.t === 'ok') {
        const want = await hmac(key, 'host', vn, bind(pc));
        if (!same(want, unb64(m.mac || ''))) return fail('fake-host'); // the other side does not know the password
        authed = true; clearTimeout(timer); sig && sig.close();
        ev.onInfo && ev.onInfo({ name: String(m.name || '').slice(0, 60), control: !!m.control, w: m.w | 0, h: m.h | 0 });
        st('connected');
      } else if (m.t === 'sdp' && authed && m.sdp && m.sdp.type === 'offer') {
        await pc.setRemoteDescription(m.sdp);
        await pc.setLocalDescription(await pc.createAnswer());
        dc.send(JSON.stringify({ t: 'sdp', sdp: pc.localDescription }));
      } else if (m.t === 'ice' && authed && m.c) { pc.addIceCandidate(m.c).catch(() => {}); }
      else if (m.t === 'denied') fail('denied', m.wait | 0);
      else if (m.t === 'busy') fail('busy');
      else if (m.t === 'locked') fail('locked', m.wait | 0);
      else if (m.t === 'bye') fail('ended');
      else if (m.t === 'info' && authed) ev.onInfo && ev.onInfo({ name: String(m.name || '').slice(0, 60), control: !!m.control, w: m.w | 0, h: m.h | 0 });
    };
    pc.onnegotiationneeded = null;
    const api = {
      send(o) { if (authed && dc.readyState === 'open') dc.send(JSON.stringify(o)); },
      close(silent) { clearTimeout(timer); done = true; try { if (dc.readyState === 'open') dc.send(JSON.stringify({ t: 'bye' })); } catch (e) {} try { sig && sig.close(); } catch (e) {} try { pc.close(); } catch (e) {} if (!silent) st('closed'); },
      get authed() { return authed; }
    };
    sig = new Signal(me, {
      onState: async (s) => {
        if (s === 'open') {
          st('calling');
          pc.addTransceiver('video', { direction: 'recvonly' });
          await pc.setLocalDescription(await pc.createOffer());
          sig.send('OFFER', PREFIX + id, { sdp: pc.localDescription, from: me });
        } else if (s === 'error' || s === 'taken') fail('signal');
      },
      onMessage: async (m) => {
        const p = m.payload || {};
        if (m.type === 'ANSWER' && p.sdp && !pc.currentRemoteDescription) await pc.setRemoteDescription(p.sdp).catch(() => fail('unreachable'));
        else if (m.type === 'CANDIDATE' && p.c) pc.addIceCandidate(p.c).catch(() => {});
        else if (m.type === 'EXPIRE' || m.type === 'LEAVE') fail('offline');
        else if (m.type === 'REJECT') fail(p.reason === 'busy' ? 'busy' : 'locked', p.wait | 0);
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
    const sig = new Signal(PREFIX + id, {
      reconnect: true,
      onState: (s) => st('signal-' + s),
      onMessage: (m) => {
        const p = m.payload || {}, from = String(m.src || '');
        if (!from.startsWith(PREFIX + 'v')) return;
        if (m.type === 'OFFER' && p.sdp) {
          if (Date.now() < lockUntil) return sig.send('REJECT', from, { reason: 'locked', wait: Math.ceil((lockUntil - Date.now()) / 1000) });
          if (session && session.authed) return sig.send('REJECT', from, { reason: 'busy' });
          if (session) session.end(true);
          session = accept(from, p.sdp);
        } else if (m.type === 'CANDIDATE' && p.c && session && session.peer === from && !session.authed) session.pc.addIceCandidate(p.c).catch(() => {});
      }
    });

    function accept(peer, offer) {
      const pc = new RTCPeerConnection({ iceServers: ICE });
      const s = { peer, pc, authed: false, nonce: b64(rand(32)), dc: null, stream: null, ended: false };
      const unauthTimer = setTimeout(() => { if (!s.authed) s.end(true); }, 25000);
      pc.onicecandidate = (e) => {
        if (!e.candidate) return;
        if (!s.authed) sig.send('CANDIDATE', peer, { c: e.candidate.toJSON() });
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
        sig.send('ANSWER', peer, { sdp: pc.localDescription });
      })().catch(() => s.end(true));
      return s;
    }

    return {
      disconnect() { if (session) session.end(); },
      notify(o) { if (session && session.authed && session.dc && session.dc.readyState === 'open') session.dc.send(JSON.stringify({ t: 'info', ...o })); },
      close() { if (session) session.end(); sig.close(); },
      get connected() { return !!(session && session.authed); }
    };
  }

  root.OsmoRC = { connect, host, deriveKey, newId, newOneTime, fmtId, fmtPw, cleanId, normPw, b64, unb64 };
})(typeof window !== 'undefined' ? window : globalThis);
