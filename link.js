// TH-D75 とつなぐ部分。どれも open(onBytes, onClose)・write(bytes)・close() を持つ。
//   SerialLink … Web Serial（パソコンの USB・Bluetooth、Android の Bluetooth）
//   UsbLink    … WebUSB（Android の USB ケーブル）
//   DemoLink   … 無線機なしで画面を試す（電波は出ない）
'use strict';

(function (root) {
  const BAUD = 9600;   // USB・Bluetooth では名目だけの値

  class SerialLink {
    async open(onBytes, onClose) {
      this.port = await navigator.serial.requestPort();   // 絞り込まない（Bluetooth の口も出すため）
      await this.port.open({ baudRate: BAUD });
      this.onClose = onClose; this.closed = false;
      try { await this.port.setSignals({ dataTerminalReady: true, requestToSend: true }); } catch (e) { /* Bluetooth では使えないことがある */ }
      this.loop = this.readLoop(onBytes);
    }
    async readLoop(onBytes) {
      while (!this.closed && this.port.readable) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            if (value) onBytes(value);
          }
        } catch (e) { /* 一時的な誤りなら readable が作り直されるので読み続ける。切れたら null になる */ }
        finally { this.reader.releaseLock(); }
      }
      if (!this.closed) this.close();
    }
    async write(bytes) {
      const w = this.port.writable.getWriter();
      try { await w.write(bytes); } finally { w.releaseLock(); }
    }
    async close() {
      if (this.closed) return;
      this.closed = true;
      try { await this.reader.cancel(); } catch (e) { /* 無視 */ }
      // readLoop の中から呼ばれたときは自分を待たない（読み手はもう放してある）
      await new Promise((r) => setTimeout(r, 50));
      try { await this.port.close(); } catch (e) { /* 無視 */ }
      this.onClose();
    }
  }

  class UsbLink {
    async open(onBytes, onClose) {
      const dev = this.dev = await navigator.usb.requestDevice({ filters: [] });
      this.onClose = onClose; this.closed = false; this.claimed = [];
      try {
        await dev.open();
        if (!dev.configuration) await dev.selectConfiguration(dev.configurations[0].configurationValue);
        // USB シリアル（CDC）: 制御の口（クラス 2・種類 2）と、すぐあとのデータの口（クラス 10）
        const ifs = dev.configuration.interfaces;
        const ctl = ifs.find((i) => i.alternates[0].interfaceClass === 2 && i.alternates[0].interfaceSubclass === 2);
        const dat = ctl && ifs.find((i) => i.interfaceNumber > ctl.interfaceNumber && i.alternates.some((a) => a.interfaceClass === 10 && a.endpoints.length >= 2));
        if (!dat) throw new Error('この USB 機器にシリアルの口がありません');
        const alt = dat.alternates.find((a) => a.interfaceClass === 10 && a.endpoints.length >= 2);
        const ep = (d) => alt.endpoints.find((e) => e.type === 'bulk' && e.direction === d);
        if (!ep('in') || !ep('out')) throw new Error('この USB 機器のデータの口が使えません');
        this.epIn = ep('in').endpointNumber; this.epOut = ep('out').endpointNumber;
        for (const i of [ctl, dat]) { await dev.claimInterface(i.interfaceNumber); this.claimed.push(i.interfaceNumber); }
        if (alt.alternateSetting !== dat.alternate.alternateSetting) await dev.selectAlternateInterface(dat.interfaceNumber, alt.alternateSetting);
        const out = (request, value, data) => dev.controlTransferOut({ requestType: 'class', recipient: 'interface', request, value, index: ctl.interfaceNumber }, data);
        const lc = new DataView(new ArrayBuffer(7));
        lc.setUint32(0, BAUD, true); lc.setUint8(6, 8);   // 8N1
        await out(0x20, 0, lc.buffer);
        await out(0x22, 0x0003);                          // DTR・RTS オン
      } catch (e) { this.closed = true; await this.release(); throw e; }
      this.onDisc = (e) => { if (e.device === dev) this.close(); };
      navigator.usb.addEventListener('disconnect', this.onDisc);
      this.readLoop(onBytes);
    }
    async readLoop(onBytes) {
      while (!this.closed) {
        try {
          const r = await this.dev.transferIn(this.epIn, 512);
          if (r.status === 'stall') await this.dev.clearHalt('in', this.epIn);
          else if (r.data && r.data.byteLength) onBytes(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength));
        } catch (e) { break; }
      }
      this.close();
    }
    async write(bytes) {
      const r = await this.dev.transferOut(this.epOut, bytes);
      if (r.status !== 'ok') throw new Error(`USB の書き込みに失敗しました（${r.status}）`);
    }
    async release() {
      for (const n of this.claimed) { try { await this.dev.releaseInterface(n); } catch (e) { /* 無視 */ } }
      try { await this.dev.close(); } catch (e) { /* 無視 */ }
    }
    async close() {
      if (this.closed) return;
      this.closed = true;
      navigator.usb.removeEventListener('disconnect', this.onDisc);
      await this.release();
      this.onClose();
    }
  }

  // 偽の無線機: 送ったものが中継され、APRS2SOTA が ack と返事を返す
  class DemoLink {
    async open(onBytes, onClose) {
      this.onClose = onClose; this.closed = false;
      const K = root.KISS;
      const say = (ms, src, path, info) => setTimeout(() => { if (!this.closed) onBytes(K.kissWrap(K.buildFrame(K.parseCall(src), path, info))); }, ms);
      this.rx = new K.KissReader((f) => {
        const p = K.parseFrame(f), m = p && K.parseMessage(p.info);
        if (!p) return;
        const digi = f.slice();
        if (p.path.length) digi[20] |= 0x80;              // 最初の中継の印
        if (p.path.length) setTimeout(() => { if (!this.closed) onBytes(K.kissWrap(digi)); }, 700);
        if (!m || m.to !== 'APRS2SOTA' || !m.no) return;
        const third = (t) => `}APRS2SOTA>APZS20,TCPIP,JA1XYZ-10*:${K.messageInfo(p.src, t)}`;
        say(1800, 'JA1XYZ-10', [], third(`ack${m.no}`));
        say(3000, 'JA1XYZ-10', [], third(`${m.body.startsWith('/') ? '25-Dec-2026 12:24 UTC' : 'Spot OK (demo)'}{${m.no}`));
      });
    }
    async write(bytes) { this.rx.push(bytes); }
    async close() { if (this.closed) return; this.closed = true; this.onClose(); }
  }

  root.LINK = { SerialLink, UsbLink, DemoLink };
})(window);
