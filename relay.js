// The engine's "local relay" transport opens a WebSocket per channel, says "hello from
// browser" / "forward host:port", then exchanges raw datagrams. Here that socket is a shim
// that carries the datagrams over wisp UDP (cb_udp) and fills in the UDMUX routing token.
(() => {
  const NativeWebSocket = window.WebSocket;
  const udmux = () => window.webblox.udmux;

  function parseUdmuxHeader(buf) {
    if (buf.length < 24) return null;
    if (buf[0] !== 0x01 || buf[1] !== 0x00 || buf[2] !== 0x00 || buf[4] !== 0x01 || buf[5] !== 0x11) return null;
    const headerLen = buf[3] + 1;
    if (headerLen !== 24 && headerLen !== 32) return null;
    if (buf.length < headerLen) return null;
    return { headerLen, type: buf[6], token: buf.subarray(7, 23) };
  }

  function buildUdmuxHeader(token, pepperId, tokenGenAlgo, isSession) {
    const header = new Uint8Array(32);
    header[0] = 0x01;
    header[3] = 0x1f;
    header[4] = 0x01;
    header[5] = 0x11;
    header[6] = isSession ? 0x02 : 0x01;
    header.set(token, 7);
    new DataView(header.buffer).setUint32(23, pepperId, true);
    header[27] = tokenGenAlgo;
    return header;
  }

  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const concat = (a, b) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };

  class RelaySocket extends EventTarget {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    CONNECTING = 0; OPEN = 1; CLOSING = 2; CLOSED = 3;

    constructor(url) {
      super();
      this.url = String(url);
      this.binaryType = 'blob';
      this.readyState = 0;
      this.bufferedAmount = 0;
      this.protocol = '';
      this.extensions = '';
      this.state = 'greeting';
      this.udp = null;
      this.target = null;
      this.sessionToken = null;
      this.tx = 0;
      setTimeout(() => { this.readyState = 1; this.fire(new Event('open')); }, 0);
    }

    fire(ev) {
      const h = this['on' + ev.type];
      if (typeof h === 'function') h.call(this, ev);
      this.dispatchEvent(ev);
    }

    deliver(data) {
      let out = data;
      if (typeof data !== 'string') {
        const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        out = this.binaryType === 'arraybuffer' ? ab : new Blob([ab]);
      }
      if (this.readyState === 1) this.fire(new MessageEvent('message', { data: out }));
    }

    async send(msg) {
      if (typeof msg === 'string') {
        if (this.state === 'greeting' && msg === 'hello from browser') { this.state = 'forward'; return; }
        if (this.state === 'forward') return this.forward(msg);
        return;
      }
      if (this.state !== 'relay') return;
      let buf;
      if (msg instanceof Blob) buf = new Uint8Array(await msg.arrayBuffer());
      else if (ArrayBuffer.isView(msg)) buf = new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength);
      else buf = new Uint8Array(msg);
      this.transmit(buf);
    }

    async forward(cmd) {
      const m = cmd.match(/^forward\s+(.+):(\d+)$/);
      if (!m) { console.error('[local-relay] bad forward command:', cmd.slice(0, 100)); return this.close(); }
      this.target = `${m[1]}:${m[2]}`;
      console.log(`[local-relay] forwarding to ${this.target}`);
      try {
        this.udp = await cb_udp(m[1], Number(m[2]));
      } catch (err) {
        console.error('[local-relay] wisp udp connect failed:', err.message || err);
        this.fire(new Event('error'));
        return this.close();
      }
      this.udp.onmessage = data => this.receive(data);
      this.udp.onclose = () => this.close();
      this.state = 'relay';
      this.deliver('forwarding');
    }

    // The server answers with a 24-byte routing header whose token replaces the join token
    // for the rest of the session; it rotates about once a second and the client follows.
    receive(data) {
      const hdr = parseUdmuxHeader(data);
      if (hdr && hdr.type === 0x02) {
        if (!this.sessionToken || !same(hdr.token, this.sessionToken)) this.sessionToken = new Uint8Array(hdr.token);
      }
      this.deliver(data);
    }

    transmit(buf) {
      const info = udmux().get(this.target);
      const hdr = parseUdmuxHeader(buf);
      if (hdr) {
        // The engine maintains its own routing header; only an all-zero token needs filling.
        if (hdr.token.every(b => b === 0)) {
          const token = this.sessionToken || (info && info.token);
          if (token) {
            buf = new Uint8Array(buf);
            buf.set(token, 7);
            if (this.sessionToken) buf[6] = 0x02;
          }
        }
      } else {
        const token = this.sessionToken || (info && info.token);
        if (token) buf = concat(buildUdmuxHeader(token, info ? info.pepperId : 0, info ? info.tokenGenAlgorithm : 0, !!this.sessionToken), buf);
      }
      this.tx++;
      Promise.resolve(this.udp.send(buf)).catch(err => console.error('[local-relay] udp send error:', err.message || err));
    }

    close() {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      if (this.udp) { this.udp.close(); this.udp = null; }
      console.log(`[local-relay] closed ${this.target || '?'} tx=${this.tx}`);
      this.fire(new CloseEvent('close', { code: 1000, wasClean: true }));
    }
  }

  window.WebSocket = new Proxy(NativeWebSocket, {
    construct(target, args) {
      return /\/local-relay$/.test(String(args[0]).split('?')[0]) ? new RelaySocket(args[0]) : new target(...args);
    },
  });
})();
