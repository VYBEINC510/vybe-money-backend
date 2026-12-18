'use strict';
/* Append-only audit log with SHA-256 hash chain. America/New_York timestamps
   carried alongside UTC ISO. Never store SSN/card/bank secrets here. */
const crypto = require('node:crypto');
const GENESIS = '0'.repeat(64);
class AuditLog {
  constructor() { this.events = []; this.lastHash = GENESIS; }
  append(type, actor, payload) {
    const at = new Date();
    const base = { seq: this.events.length + 1, type, actor: actor || 'system',
      atUtc: at.toISOString(),
      atEastern: at.toLocaleString('en-US', { timeZone: 'America/New_York' }),
      payload: payload || {}, prevHash: this.lastHash };
    const hash = crypto.createHash('sha256').update(JSON.stringify(base)).digest('hex');
    const event = { ...base, hash };
    this.events.push(event); this.lastHash = hash;
    return event;
  }
  verify() {
    let prev = GENESIS;
    for (const e of this.events) {
      const { hash, ...base } = e;
      if (base.prevHash !== prev) return { ok: false, atSeq: e.seq, reason: 'prevHash mismatch' };
      const recomputed = crypto.createHash('sha256').update(JSON.stringify(base)).digest('hex');
      if (recomputed !== hash) return { ok: false, atSeq: e.seq, reason: 'hash mismatch' };
      prev = hash;
    }
    return { ok: true, events: this.events.length, headHash: prev };
  }
}
module.exports = { AuditLog };
