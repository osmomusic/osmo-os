/* Osmo Remote Host — page logic. In the Windows app it controls the computer; in a normal browser it
   shares the screen for viewing only. */
(async function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const RC = window.OsmoRC;
  const bridge = window.osmoHost || null; // present only inside the Windows app
  const TEST = !bridge && /[?&]test=1\b/.test(location.search); // automated tests: a drawn picture instead of the screen
  let cfg = bridge ? await bridge.config() : { control: false, boot: false, name: 'Browser' };
  if (!cfg.id) { cfg.id = RC.newId(); if (bridge) bridge.save({ id: cfg.id }); }
  const id = cfg.id;
  let otp = '', otpKey = null, fixedKey = cfg.fixedKey ? RC.unb64(cfg.fixedKey) : null, shared = null, h = null;

  $('#id').textContent = RC.fmtId(id);
  $('#mode').textContent = bridge ? 'Windows' : 'שיתוף מסך מהדפדפן · צפייה בלבד';
  $('#ctl').checked = !!cfg.control && !!bridge;
  $('#boot').checked = !!cfg.boot;
  if (!bridge) { $('#fixedc').hidden = true; $('#bootw').hidden = true; $('#ctlw').hidden = true; }
  const showFixed = () => { $('#fixedset').hidden = !fixedKey; $('#fixedform').hidden = !!fixedKey; };
  showFixed();

  async function newOtp() {
    otp = RC.newOneTime(10); $('#otp').textContent = RC.fmtPw(otp);
    otpKey = null; otpKey = await RC.deriveKey(otp, id);
    if (h) h.refreshKeys();
  }
  await newOtp();
  $('#newotp').onclick = () => { if (h && h.connected) return; newOtp(); };

  $('#fixedform').onsubmit = async (e) => {
    e.preventDefault();
    const a = $('#fx1').value, b = $('#fx2').value;
    if (a.length < 12) return ($('#fxmsg').textContent = 'הסיסמה צריכה להיות באורך 12 תווים לפחות.');
    if (a !== b) return ($('#fxmsg').textContent = 'שתי הסיסמאות לא זהות.');
    $('#fxmsg').textContent = 'שומר…';
    fixedKey = await RC.deriveKey(a, id);
    const ok = await bridge.save({ fixedKey: RC.b64(fixedKey) });
    $('#fx1').value = $('#fx2').value = '';
    $('#fxmsg').textContent = ok ? 'הסיסמה הקבועה נשמרה מוצפנת במחשב הזה.' : 'לא ניתן להצפין את הסיסמה במחשב הזה, והיא לא נשמרה.';
    if (!ok) fixedKey = null;
    if (h) h.refreshKeys();
    showFixed();
  };
  $('#fixedrm').onclick = async () => { fixedKey = null; if (h) h.refreshKeys(); await bridge.save({ fixedKey: null }); showFixed(); $('#fxmsg').textContent = 'הסיסמה הקבועה הוסרה.'; };
  $('#ctl').onchange = () => { cfg.control = $('#ctl').checked; bridge && bridge.save({ control: cfg.control }); h && h.notify({ control: cfg.control }); };
  $('#boot').onchange = () => { bridge && bridge.save({ boot: $('#boot').checked }); };
  $('#kick').onclick = () => h && h.disconnect();

  function setNet(s) {
    const map = { 'signal-open': ['on', 'מוכן לחיבור'], 'signal-connecting': ['', 'מתחבר…'], 'signal-closed': ['bad', 'אין חיבור לאינטרנט, מנסה שוב…'], 'signal-taken': ['bad', 'המספר בשימוש כרגע, מנסה שוב…'], 'signal-error': ['bad', 'שגיאת חיבור, מנסה שוב…'] };
    const v = map[s]; if (!v) return;
    $('#net').className = 'pill ' + v[0]; $('#net span').textContent = v[1];
  }

  async function getStream() {
    if (bridge) return navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 30 } }, audio: false });
    if (!shared) throw new Error('not sharing');
    return shared.clone();
  }

  function start() {
    h = RC.host({
      id, name: cfg.name || '',
      keys: () => [otpKey, fixedKey],
      control: () => (!!bridge && $('#ctl').checked) || TEST,
      getStream,
      onInput: (m) => { if (bridge) bridge.input(m); else if (TEST) (window.__inputs = window.__inputs || []).push(m); },
      onFail: (n) => { if (n % 5 === 0) newOtp(); },
      onState: (s, d) => {
        if (s.startsWith('signal-')) { setNet(s); return; }
        if (s === 'connected') { $('#live').classList.add('on'); $('#liveinfo').textContent = new Date().toLocaleTimeString('he-IL'); bridge && bridge.session(true); }
        if (s === 'ended') { $('#live').classList.remove('on'); bridge && bridge.session(false); newOtp(); }
        if (s === 'capture-failed') { $('#liveinfo').textContent = 'לא ניתן לצלם את המסך'; }
      }
    });
  }

  if (bridge) { bridge.onKick(() => h && h.disconnect()); start(); return; }

  // browser: the visitor must start sharing with a click (the browser asks which screen)
  const btn = document.createElement('button');
  btn.className = 'p'; btn.textContent = 'התחל שיתוף מסך';
  $('#net').after(btn);
  $('#net span').textContent = 'לא משותף';
  btn.onclick = async () => {
    try {
      if (TEST) {
        const c = Object.assign(document.createElement('canvas'), { width: 960, height: 540 }), x = c.getContext('2d');
        let f = 0; setInterval(() => { x.fillStyle = '#0b3a75'; x.fillRect(0, 0, 960, 540); x.fillStyle = '#fff'; x.font = '48px sans-serif'; x.fillText('Osmo Remote test ' + (f++), 40, 120); x.fillStyle = '#4cc2ff'; x.fillRect(40 + (f * 7) % 800, 300, 80, 80); }, 50);
        shared = c.captureStream(20);
      } else shared = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 30 } }, audio: false });
      shared.getVideoTracks()[0].onended = () => location.reload();
      btn.remove(); start();
    } catch (e) { $('#net span').textContent = 'השיתוף בוטל'; }
  };
})();
