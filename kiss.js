// KISS の包み方・AX.25 のフレーム・APRS のメッセージ。画面にも無線機にもさわらない（test/test.html からも使う）。
// 音作りと FCS（誤り検出）は TH-D75 の TNC がするので、ここには無い。
'use strict';

(function (root) {
  const DEST_CALL = 'APZD75';   // あて先（APZ で始まるのは「試作のソフト」の決まり）
  const FEND = 0xC0, FESC = 0xDB, TFEND = 0xDC, TFESC = 0xDD;

  // ---- KISS ----
  // フレーム → KISS（命令 0x00 = データ、ポート 0）
  function kissWrap(frame) {
    const out = [FEND, 0x00];
    for (const b of frame) {
      if (b === FEND) out.push(FESC, TFEND);
      else if (b === FESC) out.push(FESC, TFESC);
      else out.push(b);
    }
    out.push(FEND);
    return new Uint8Array(out);
  }
  const KISS_EXIT = new Uint8Array([FEND, 0xFF, FEND]);   // KISS をやめる命令（KISS の決まり）

  // 届いたバイト列をためて、フレームがそろうたびに onFrame を呼ぶ。区切りの位置はどこでもよい
  class KissReader {
    constructor(onFrame) { this.onFrame = onFrame; this.buf = null; this.esc = false; }
    push(bytes) {
      for (const b of bytes) {
        if (b === FEND) {
          const f = this.buf;
          this.buf = []; this.esc = false;
          if (f && f.length > 1 && (f[0] & 0x0F) === 0) this.onFrame(f.slice(1));
        } else if (!this.buf) continue;           // 最初の FEND までは捨てる
        else if (this.esc) {
          this.esc = false;
          this.buf.push(b === TFEND ? FEND : b === TFESC ? FESC : b);
        } else if (b === FESC) this.esc = true;
        else if (this.buf.length > 2000) this.buf = null;   // 長すぎる = KISS ではない
        else this.buf.push(b);
      }
    }
  }

  // ---- AX.25 ----
  // "JA1ABC-7" → { call, ssid }。形がおかしければ null
  function parseCall(s) {
    const m = /^([A-Z0-9]{1,6})(?:-(\d{1,2}))?$/.exec(String(s).trim().toUpperCase());
    if (!m) return null;
    const ssid = m[2] ? Number(m[2]) : 0;
    return ssid > 15 ? null : { call: m[1], ssid };
  }
  // 自分のコールサイン: 数字と英字の両方が入っていること
  function parseMyCall(s) {
    const c = parseCall(s);
    return c && c.call.length >= 4 && /\d/.test(c.call) && /[A-Z]/.test(c.call) ? c : null;
  }
  const callText = (a) => (a.ssid ? `${a.call}-${a.ssid}` : a.call);

  function addrBytes(a, last, cbit) {
    const out = [...a.call.padEnd(6, ' ')].map((c) => c.charCodeAt(0) << 1);
    out.push((cbit ? 0x80 : 0) | 0x60 | (a.ssid << 1) | (last ? 1 : 0));
    return out;
  }
  // UI フレーム（FCS なし）。src・path は parseCall の形
  function buildFrame(src, path, info) {
    const all = [{ call: DEST_CALL, ssid: 0 }, src, ...path];
    const out = [];
    all.forEach((a, i) => out.push(...addrBytes(a, i === all.length - 1, i === 0)));
    out.push(0x03, 0xF0);
    for (const ch of info) out.push(ch.charCodeAt(0) & 0x7F);
    return out;
  }
  // フレーム → { src, dest, path, info }。読めなければ null
  function parseFrame(bytes) {
    const addrs = [];
    let i = 0;
    for (;;) {
      if (i + 7 > bytes.length || addrs.length >= 10) return null;
      const call = String.fromCharCode(...bytes.slice(i, i + 6).map((b) => b >> 1)).trim();
      const s = bytes[i + 6];
      addrs.push({ call, ssid: (s >> 1) & 15, h: (s & 0x80) !== 0 });
      i += 7;
      if (s & 1) break;
    }
    if (addrs.length < 2 || (bytes[i] & 0xEF) !== 0x03 || bytes[i + 1] !== 0xF0) return null;
    const [dest, src, ...path] = addrs;
    return { src: callText(src), dest: callText(dest), path: path.map((a) => callText(a) + (a.h ? '*' : '')),
      info: decodeText(bytes.slice(i + 2)) };
  }
  // UTF-8 で読めればそれ、だめなら 1 バイト 1 文字
  function decodeText(bytes) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)); }
    catch (e) { return bytes.map((b) => String.fromCharCode(b)).join(''); }
  }

  // ---- APRS のメッセージ ----
  function messageInfo(to, text, no) {
    return `:${String(to).toUpperCase().padEnd(9, ' ').slice(0, 9)}:${text}${no ? `{${no}` : ''}`;
  }
  // → { to, body, no, ack, rej }。メッセージでなければ null
  function parseMessage(info) {
    if (info.length < 11 || info[0] !== ':' || info[10] !== ':') return null;
    const to = info.slice(1, 10).trim().toUpperCase();
    let body = info.slice(11).replace(/[\r\n]+$/, '');
    const a = /^(ack|rej)([A-Za-z0-9]{1,5})(\}.*)?$/.exec(body);
    if (a) return { to, body, [a[1]]: a[2] };
    let no = null;
    const m = /\{([A-Za-z0-9]{1,5})(\}.*)?$/.exec(body);
    if (m) { no = m[1]; body = body.slice(0, m.index); }
    return { to, body, no };
  }
  // 第三者の形（}SRC>DEST,PATH:INFO。iGate がネットから電波に流したもの）
  function parseThirdParty(info) {
    const m = /^\}([A-Za-z0-9-]{1,9})>([^,:]+)((?:,[^,:]+)*):([\s\S]*)$/.exec(info);
    return m ? { src: m[1].toUpperCase(), info: m[4] } : null;
  }

  // 送る本文の点検。よければ ''、だめなら理由
  function badText(text) {
    if (!text) return '本文が空です';
    if (!/^[\x20-\x7E]*$/.test(text) || /[|~{]/.test(text)) return '本文は半角の英数字と記号だけです（| ~ { は使えません）';
    if (text.length > 67) return `本文が長すぎます（${text.length} 文字。67 文字まで）`;
    return '';
  }

  const REF_RE = /^[A-Z0-9]{1,4}\/[A-Z0-9]{2}-\d{3}$/;
  // スポットに載せるコールサイン（JA1ABC/3、W1/JA1ABC/P など。SSID は付けない）
  const isCall = (s) => /^[A-Z0-9]{4,8}$/.test(s) && /\d/.test(s) && /[A-Z]/.test(s);
  function opCallOk(s) {
    const p = String(s).trim().toUpperCase().split('/');
    const i = p.findIndex(isCall);
    return i >= 0 && i <= 1 && p.length <= i + 2 && p.every((x) => /^[A-Z0-9]{1,8}$/.test(x));
  }
  // 後ろの /3 などを付け替える。suffix が '' なら外す
  function withSuffix(s, suffix) {
    const p = String(s).trim().toUpperCase().split('/');
    return p.slice(0, p.findIndex(isCall) + 1).join('/') + suffix;
  }
  // APRS2SOTA の本文: 山の番号 周波数(MHz) モード [コールサイン] [コメント]。→ { text } か { err }
  // コールサインはコメントより前に置く決まり（https://www.sotaspots.co.uk/Aprs2Sota_Info.php）
  function spotText(ref, mhz, mode, comment, opCall) {
    ref = String(ref).trim().toUpperCase();
    mhz = String(mhz).trim();
    comment = String(comment || '').trim();
    if (!REF_RE.test(ref)) return { err: '山の番号を選ぶか、地域と数字 3 桁を入れてください' };
    if (!/^\d+(\.\d+)?$/.test(mhz) || !(Number(mhz) >= 0.1 && Number(mhz) < 300000)) return { err: '周波数を MHz で入れてください（例 433.500）' };
    if (!/^[A-Z0-9]{2,6}$/.test(mode || '')) return { err: 'モードを選んでください' };
    opCall = String(opCall || '').trim().toUpperCase();
    if (opCall && !opCallOk(opCall)) return { err: 'スポットに載せるコールサインを確かめてください（例 JA1ABC/3。-7 などの SSID は付けません）' };
    const text = `${ref} ${mhz} ${mode}${opCall ? ' ' + opCall : ''}${comment ? ' ' + comment : ''}`;
    const err = badText(text);
    return err ? { err } : { text };
  }

  const KISS = { DEST_CALL, KISS_EXIT, kissWrap, KissReader, parseCall, parseMyCall, callText, buildFrame, parseFrame,
    messageInfo, parseMessage, parseThirdParty, badText, opCallOk, withSuffix, spotText, REF_RE };
  if (typeof module !== 'undefined') module.exports = KISS;
  else root.KISS = KISS;
})(typeof window !== 'undefined' ? window : this);
