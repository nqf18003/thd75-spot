// 画面。山・周波数を選んでスポットの文を作り、KISS で TH-D75 に渡す。
'use strict';

const VER = '2026-12-28-3';
const $ = (id) => document.getElementById(id);
const PRE = 'thd75spot.';
const load = (k, d) => { try { const v = localStorage.getItem(PRE + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } };
const save = (k, v) => { try { localStorage.setItem(PRE + k, JSON.stringify(v)); } catch (e) { /* 保存できなくても動く */ } };
const SOTA = 'APRS2SOTA';
const MODES = ['FM', 'SSB', 'CW', 'DV', 'AM', 'FT8', 'C4FM', 'DATA'];
const SUFFIXES = ['/P', ...'1234567890'].map((s) => (s[0] === '/' ? s : `/${s}`));
const COMMENTS = ['QRV', 'QRT', 'TEST'];

let link = null, demo = false, busy = false, wake = null;
let mode = load('mode', 'FM');
let refs = load('refs', []), freqs = load('freqs', []);
const talk = [];    // { dir: 'to'|'from', at, call, text, no, state, digi }
const heard = [];   // { at, src, path, info }
const ackedAt = new Map();

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const hm = (d) => d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const myCall = () => KISS.parseMyCall($('call').value);

// ---- 入力 ----
const refNow = () => `${$('region').value.trim().toUpperCase()}-${$('num').value.trim()}`;
const spotNow = () => KISS.spotText(refNow(), $('freq').value, mode, $('comment').value, $('opCall').value);
const msgNow = () => {
  const to = KISS.parseCall($('msgTo').value) || ($('msgTo').value.trim().toUpperCase() === SOTA ? {} : null);
  if (!to) return { err: 'あて先のコールサインを入れてください' };
  const err = KISS.badText($('msgText').value.trim());
  return err ? { err } : { text: $('msgText').value.trim() };
};
// /3 などを付ける元: 欄に入れたコールサイン。空なら設定の自分のコールサイン（SSID なし）
const opBase = () => { const v = $('opCall').value.trim(); return v ? (KISS.opCallOk(v) ? v : '') : (myCall() || { call: '' }).call; };
// 送れない理由（送れるなら ''）
function why(p) {
  if (!myCall()) return '「設定」に自分のコールサインを入れてください';
  if (p.err) return p.err;
  if (!link) return '画面の上のボタンで、無線機につないでください';
  return '';
}

function chips(box, list, isOn, onPick, onDel) {
  box.replaceChildren(...list.map((v) => {
    const wrap = el('span', 'chip');
    const b = el('button', '', v); b.type = 'button';
    b.setAttribute('aria-pressed', String(isOn(v)));
    b.onclick = () => { onPick(v); refresh(); };
    const d = el('button', 'del', '×'); d.type = 'button';
    d.setAttribute('aria-label', `${v} を登録から消す`);
    d.onclick = () => { if (confirm(`${v} を登録から消しますか？`)) { onDel(v); refresh(); } };
    wrap.append(b, d);
    return wrap;
  }));
}

function refresh() {
  save('region', $('region').value); save('num', $('num').value); save('freq', $('freq').value);
  save('mode', mode); save('comment', $('comment').value); save('opCall', $('opCall').value);
  save('call', $('call').value); save('path', $('path').value); save('autoAck', $('autoAck').checked);
  chips($('refChips'), refs, (v) => v === refNow(),
    (v) => { const i = v.lastIndexOf('-'); $('region').value = v.slice(0, i); $('num').value = v.slice(i + 1); },
    (v) => { refs = refs.filter((x) => x !== v); save('refs', refs); });
  const fNow = `${$('freq').value.trim()} ${mode}`;
  chips($('freqChips'), freqs, (v) => v === fNow,
    (v) => { [$('freq').value, mode] = v.split(' '); },
    (v) => { freqs = freqs.filter((x) => x !== v); save('freqs', freqs); });
  for (const b of $('modes').children) b.setAttribute('aria-pressed', String(b.textContent === mode));
  const op = $('opCall').value.trim().toUpperCase(), base = opBase();
  for (const b of $('opChips').children) {
    const s = b.dataset.suffix;
    b.setAttribute('aria-pressed', String(s == null ? !op : !!base && op === KISS.withSuffix(base, s)));
    b.disabled = s != null && !base;
  }
  $('regHint').hidden = refs.length > 0 && freqs.length > 0;
  $('refSave').disabled = !KISS.REF_RE.test(refNow()) || refs.includes(refNow());
  $('freqSave').disabled = !/^\d+(\.\d+)?$/.test($('freq').value.trim()) || freqs.includes(fNow);
  showSend();
}
function showSend() {
  const s = spotNow(), sw = why(s);
  $('spotPrev').textContent = s.text || '';
  $('spotWhy').textContent = sw;
  $('spotSend').disabled = busy || !!sw;
  const m = msgNow(), mw = why(m);
  $('msgWhy').textContent = mw;
  $('msgSend').disabled = busy || !!mw;
}

// ---- 送信 ----
async function transmit(info) {
  const path = $('path').value ? $('path').value.split(',').map(KISS.parseCall) : [];
  const bytes = KISS.kissWrap(KISS.buildFrame(myCall(), path, info));
  let timer;
  const late = new Promise((_, ng) => { timer = setTimeout(() => ng(new Error('無線機が受け取りません（5 秒）')), 5000); });
  try { await Promise.race([link.write(bytes), late]); } finally { clearTimeout(timer); }
}
function nextNo() { const n = load('msgNo', 0) % 999 + 1; save('msgNo', n); return String(n); }

async function sendEntry(e) {
  if (busy || !link || !myCall()) return;
  busy = true; showSend();          // 続けて 2 回押しても 1 回だけ
  e.at = new Date(); e.digi = null; e.state = 'sending'; showTalk();
  try { await transmit(KISS.messageInfo(e.call, e.text, e.no)); if (e.state === 'sending') e.state = 'sent'; }
  catch (err) { e.state = 'fail'; e.err = err.message; }
  showTalk();
  setTimeout(() => { busy = false; showSend(); showTalk(); }, 3000);
}
function sendNew(to, text) {
  const e = { dir: 'to', call: to, text, no: nextNo() };
  talk.unshift(e);
  sendEntry(e);
}

// ---- 受信 ----
function onFrame(bytes) {
  const p = KISS.parseFrame(bytes);
  if (!p) return;
  heard.unshift({ at: new Date(), ...p });
  if (heard.length > 50) heard.pop();
  showHeard();
  const me = myCall();
  if (!me) return;
  const my = KISS.callText(me);
  if (p.src === my) {               // 自分の電波が中継されて戻ってきた
    const used = p.path.filter((x) => x.endsWith('*'));
    const m = KISS.parseMessage(p.info);
    const e = used.length && m && talk.find((x) => x.dir === 'to' && x.no === m.no && x.call === m.to);
    if (e) {                        // WIDE1* などは局の名前ではないので、実際の局があればそちらを出す
      const named = used.filter((x) => !/^(WIDE|TRACE|RELAY)/.test(x));
      e.digi = (named.length ? named : used).pop().slice(0, -1); showTalk();
    }
    return;
  }
  const third = KISS.parseThirdParty(p.info);
  const from = third ? third.src : p.src;
  const m = KISS.parseMessage(third ? third.info : p.info);
  if (!m || m.to !== my) return;
  if (m.ack || m.rej) {
    const e = talk.find((x) => x.dir === 'to' && x.call === from && x.no === (m.ack || m.rej));
    if (e) { e.state = m.ack ? 'acked' : 'rej'; showTalk(); }
    return;
  }
  onMessage(from, m);
}
// 中継や送り直しで同じものが続けて届く → 表示は 10 分に 1 回、ack は 20 秒に 1 回
function onMessage(from, m) {
  const now = new Date();
  let e = talk.find((x) => x.dir === 'from' && x.call === from && x.no === m.no && x.text === m.body && now - x.at < 600000);
  if (!e) {
    // ack を聞き逃しても返事は届くことがある。5 分以内に送ったいちばん新しいものを「返事が来た」にする
    const q = talk.find((x) => x.dir === 'to' && x.call === from);
    if (q && q.state === 'sent' && now - q.at < 300000) q.state = 'answered';
    e = { dir: 'from', at: now, call: from, text: m.body, no: m.no }; talk.unshift(e); showTalk();
  }
  if (!m.no || !$('autoAck').checked) return;
  const key = `${from}|${m.no}`;
  if (now - (ackedAt.get(key) || 0) < 20000) return;
  ackedAt.set(key, now);
  setTimeout(async () => {          // 中継の電波と重ならないよう少し待つ
    if (!link || !myCall()) return;
    try { await transmit(KISS.messageInfo(from, `ack${m.no}`)); e.replied = true; showTalk(); }
    catch (err) { ackedAt.delete(key); }
  }, 2000);
}

const STATE = {
  sending: ['無線機に渡しています…', ''], sent: ['無線機に渡しました。返事を待っています', ''],
  acked: ['に届きました', 'ok'], answered: ['から返事が来ました（上の文を見てください）', 'ok'], rej: ['相手が受け取りを断りました（rej）', 'ng'], fail: ['送れませんでした', 'ng'],
};
function showTalk() {
  if (!talk.length) return;
  $('talk').replaceChildren(...talk.slice(0, 30).map((e) => {
    const d = el('div', `ent ${e.dir}`);
    d.append(el('div', 'head', `${hm(e.at)} ${e.dir === 'to' ? `${e.call} へ` : `${e.call} から`}`), el('div', 'body', e.text));
    if (e.dir === 'from') { if (e.replied) d.append(el('div', 'head', 'ack を返しました')); return d; }
    let [t, c] = STATE[e.state];
    if (e.state === 'acked' || e.state === 'answered') t = `✓ ${e.call} ${t}`;
    if (e.state === 'fail') t += `（${e.err}）`;
    if (e.state === 'sent' && e.digi) t = `${e.digi} が中継しました。返事を待っています`;
    d.append(el('div', `st ${c}`, t));
    if (e.state === 'sent' || e.state === 'fail') {   // 番号は同じまま（相手は同じメッセージと分かる）
      const b = el('button', '', 'もう一度送信'); b.type = 'button';
      b.disabled = busy || !link; b.onclick = () => sendEntry(e);
      d.append(b);
    }
    return d;
  }));
}
function showHeard() {
  $('heardN').textContent = heard.length;
  $('heard').replaceChildren(...heard.map((h) => {
    const d = el('div', 'ent');
    d.append(el('div', 'head', `${hm(h.at)} ${h.src}${h.path.length ? `（${h.path.join(',')}）` : ''}`), el('div', 'body', h.info));
    return d;
  }));
}

// ---- 接続 ----
function showConn() {
  $('state').textContent = link ? (demo ? 'デモ（電波は出ません）' : '接続中') : '未接続';
  $('state').className = link ? 'on' : '';
  $('connBtns').hidden = !!link; $('onBtns').hidden = !link;
  showSend(); showTalk();
}
function connErr(t) { $('connErr').textContent = t; $('connErr').hidden = !t; }

async function connect(Kind) {
  connErr('');
  const l = new Kind(), rx = new KISS.KissReader(onFrame);
  for (const b of $('connBtns').children) b.disabled = true;
  try {
    await l.open((b) => rx.push(b), () => { if (link === l) { link = null; showConn(); connErr('接続が切れました'); keepAwake(false); } });
    link = l; demo = Kind === LINK.DemoLink;
    keepAwake(true);
  } catch (e) {
    if (e.name !== 'NotFoundError') connErr(`つながりませんでした（${e.message}）。ほかのアプリが TH-D75 を使っていないか、確かめてください。`);
  }
  for (const b of $('connBtns').children) b.disabled = false;
  showConn();
}
async function disconnect() {
  const l = link; link = null;
  if (l) await l.close();
  keepAwake(false); showConn();
}
async function keepAwake(on) {
  try {
    if (on && navigator.wakeLock) wake = await navigator.wakeLock.request('screen');
    else if (wake) { await wake.release(); wake = null; }
  } catch (e) { /* 使えなくても動く */ }
}

// ---- はじめ ----
$('ver').textContent = VER;
for (const [k, d] of [['region', ''], ['num', ''], ['freq', ''], ['comment', ''], ['opCall', ''], ['call', ''], ['path', 'WIDE1-1']]) $(k).value = load(k, d);
$('autoAck').checked = load('autoAck', true);
$('msgTo').value = SOTA;
$('modes').append(...MODES.map((m) => { const b = el('button', '', m); b.type = 'button'; b.onclick = () => { mode = m; refresh(); }; return b; }));
$('cmtChips').append(...COMMENTS.map((c) => { const b = el('button', '', c); b.type = 'button'; b.onclick = () => { $('comment').value = c; refresh(); }; return b; }));
$('opChips').append(...[null, '', ...SUFFIXES].map((s) => {
  const b = el('button', '', s == null ? '指定しない' : s || '/ なし'); b.type = 'button';
  if (s != null) b.dataset.suffix = s;
  b.onclick = () => { $('opCall').value = s == null ? '' : KISS.withSuffix(opBase(), s); refresh(); };
  return b;
}));
for (const id of ['region', 'num', 'freq', 'comment', 'opCall', 'call', 'path', 'autoAck', 'msgTo', 'msgText']) $(id).addEventListener('input', refresh);
$('refSave').onclick = () => { refs.push(refNow()); save('refs', refs); refresh(); };
$('freqSave').onclick = () => { freqs.push(`${$('freq').value.trim()} ${mode}`); save('freqs', freqs); refresh(); };
$('spotSend').onclick = () => { const s = spotNow(); if (!why(s)) sendNew(SOTA, s.text); };
$('msgTime').onclick = () => { $('msgTo').value = SOTA; $('msgText').value = '/time'; refresh(); };
$('msgSend').onclick = () => { const m = msgNow(); if (!why(m)) sendNew($('msgTo').value.trim().toUpperCase(), m.text); };

const isAndroid = /Android/.test(navigator.userAgent);
$('connSerial').textContent = isAndroid ? 'Bluetooth でつなぐ' : '接続';
$('connSerial').hidden = !navigator.serial;
$('connUsb').hidden = !navigator.usb || !(isAndroid || !navigator.serial);
$('connSerial').onclick = () => connect(LINK.SerialLink);
$('connUsb').onclick = () => connect(LINK.UsbLink);
$('connDemo').onclick = () => connect(LINK.DemoLink);
$('disc').onclick = disconnect;
$('kissExit').onclick = async () => {
  if (!confirm('TH-D75 に KISS を終わる命令を送って、切断しますか？')) return;
  try { await link.write(KISS.KISS_EXIT); await new Promise((r) => setTimeout(r, 300)); } catch (e) { /* 切断はする */ }
  await disconnect();
  connErr('KISS を終わる命令を送りました。本体の表示が元に戻ったか、確かめてください。');
};
// インストールのボタン。Chrome が「できる」と知らせたときだけ出す（インストール済みなら出ない）
let instEv = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); instEv = e; $('instBox').hidden = false; });
window.addEventListener('appinstalled', () => { instEv = null; $('instBox').hidden = true; });
$('install').onclick = async () => {
  const e = instEv; if (!e) return;
  instEv = null; $('instBox').hidden = true;   // 1 つの知らせで聞けるのは 1 回だけ
  await e.prompt();
};
if (!navigator.serial && !navigator.usb) connErr('このブラウザーでは無線機につなげません。Android かパソコンの Chrome で開いてください。');
document.addEventListener('visibilitychange', () => { if (link && document.visibilityState === 'visible') keepAwake(true); });
if (!myCall()) $('setBox').open = true;
refresh(); showConn();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
