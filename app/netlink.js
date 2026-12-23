// Client for Wi-Fi / LAN printers (SR5900P family) through the backend.
//
// Unlike Bluetooth there is no long-lived connection: the backend opens a print
// session per job (UDP lock, TCP data, UDP status polling, unlock). "Connecting"
// in the UI just means the printer answered a status request.

import { t } from './i18n.js';

export class NetworkLink extends EventTarget {
  constructor() {
    super();
    this.kind = 'network';
    this.device = null;   // { id, name, host, port, model }
    this.lastStatus = null;
    this._printingOn = null; // device of the last job; Disconnect clears `device`, Cancel still needs it
    this._events = null;
  }

  get connected() { return !!this.device; }

  log(message, kind = 'info') {
    this.dispatchEvent(new CustomEvent('log', { detail: { message, kind } }));
  }

  static async listPrinters() {
    const res = await fetch('/api/printers');
    return (await res.json()).printers || [];
  }

  static async savePrinter(printer) {
    const res = await fetch('/api/printers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(printer),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || t('Could not save the printer'));
    return body;
  }

  static async removePrinter(id) {
    const res = await fetch(`/api/printers?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || t('Could not remove the printer'));
    return body.printers;
  }

  static async discover() {
    const res = await fetch('/api/net/discover');
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || t('Discovery failed'));
    return body.printers;
  }

  _query(extra = {}, device = this.device) {
    const q = new URLSearchParams({ host: device.host, port: String(device.port), ...extra });
    return q.toString();
  }

  openEventStream() {
    if (this._events) return;
    const es = new EventSource('/api/events');
    this._events = es;
    es.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (!this.device) return;
      const mine = msg.host === this.device.host && msg.port === this.device.port;
      if (msg.type === 'log') this.log(`[server] ${msg.message}`, msg.kind);
      else if (msg.type === 'net-progress' && mine) {
        this.dispatchEvent(new CustomEvent('progress', { detail: msg }));
      } else if (msg.type === 'net-status' && mine) {
        this._setStatus(msg.status);
      }
    };
  }

  closeEventStream() {
    if (this._events) { this._events.close(); this._events = null; }
  }

  _setStatus(status) {
    this.lastStatus = status;
    this.dispatchEvent(new CustomEvent('status', { detail: status }));
  }

  /** @param {{id?:string, name?:string, host:string, port?:number, model:string}} printer */
  async connect(printer) {
    this.device = { port: 9100, ...printer };
    try {
      await this.fetchStatus();
    } catch (err) {
      this.device = null;
      throw err;
    }
    this.openEventStream();
    return this.device;
  }

  async disconnect() {
    this.closeEventStream();
    this.device = null;
  }

  async fetchStatus() {
    const res = await fetch(`/api/net/status?${this._query()}`);
    const body = await res.json();
    if (!res.ok) {
      throw new Error(t("{error}. Check the printer's IP address, that it is on and on the same network.",
        { error: body.error || t('No response') }));
    }
    this._setStatus(body.status);
    return body.status;
  }

  /**
   * Sends a complete job (from buildNetworkJobBytes) and resolves once the printer is done.
   * @param {Uint8Array} bytes
   * @param {{pages:number, tapeCode:number}} info
   */
  async print(bytes, { pages, tapeCode }) {
    this._printingOn = this.device;
    const res = await fetch(`/api/net/print?${this._query({ pages: String(pages), tape: String(tapeCode) })}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes,
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 499) {
      const err = new Error(t('Cancelled'));
      err.name = 'PrintAborted';
      err.sent = body.sent; // 'none' when the printer had received nothing of the job yet
      throw err;
    }
    if (!res.ok) throw new Error(body.error || t('Print failed ({status})', { status: res.status }));
  }

  /**
   * Cancels the job started by print().
   * @returns {Promise<{cancelled:boolean, sent:'none'|'part'|'all'}>} not cancelled: either all of
   *   it was sent already, or the server is not printing it (yet)
   */
  async cancel() {
    const res = await fetch(`/api/net/cancel?${this._query({}, this._printingOn)}`, { method: 'POST' });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    return body;
  }
}
