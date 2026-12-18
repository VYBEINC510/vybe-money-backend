'use strict';
/* Double-entry ledger, integer cents only.
   Balance convention: credits - debits (liability view for user wallets).
   Every journal must balance: sum(debits) === sum(credits) > 0.
   User wallet/hold accounts may never go negative (reserve guard);
   only named system accounts may carry a negative (clearing/reserve). */
const crypto = require('node:crypto');
const { MoneyError } = require('./errors');

const SYSTEM_ACCOUNTS = new Set(['system:sponsor_clearing', 'system:reserve', 'system:fee_revenue', 'system:ach_returns', 'system:card_clearing', 'system:rtp_clearing', 'system:fednow_clearing']);
const walletAcct = (userId) => `wallet:${userId}`;
const holdAcct = (userId) => `hold:${userId}`;

function assertCents(v, field) {
  if (!Number.isSafeInteger(v) || v < 0) throw new MoneyError('INVALID_AMOUNT', `${field} must be a non-negative integer number of cents`);
}

class Ledger {
  constructor() { this.journals = []; this.balances = new Map(); }
  balance(account) { return this.balances.get(account) || 0; }
  post({ memo, entries, refType, refId, at }) {
    if (!Array.isArray(entries) || entries.length < 2) throw new MoneyError('INVALID_JOURNAL', 'journal needs at least two entries');
    let debits = 0, credits = 0;
    for (const e of entries) {
      if (!e.account || typeof e.account !== 'string') throw new MoneyError('INVALID_JOURNAL', 'entry account required');
      assertCents(e.debitCents || 0, 'debitCents'); assertCents(e.creditCents || 0, 'creditCents');
      if ((e.debitCents > 0) === (e.creditCents > 0)) throw new MoneyError('INVALID_JOURNAL', 'each entry is exactly one of debit or credit');
      debits += e.debitCents || 0; credits += e.creditCents || 0;
    }
    if (debits !== credits || debits === 0) throw new MoneyError('UNBALANCED_JOURNAL', `debits ${debits} != credits ${credits}`);
    // Reserve / negative-balance guard, checked against post-state before commit.
    const delta = new Map();
    for (const e of entries) delta.set(e.account, (delta.get(e.account) || 0) + (e.creditCents || 0) - (e.debitCents || 0));
    for (const [account, d] of delta) {
      const next = this.balance(account) + d;
      if (next < 0 && !SYSTEM_ACCOUNTS.has(account))
        throw new MoneyError('INSUFFICIENT_FUNDS', `account ${account} would go negative (${next} cents); blocked by reserve guard`, 402);
    }
    const journal = { id: `jrnl_${crypto.randomUUID()}`, memo: memo || '', refType: refType || null, refId: refId || null,
      entries: entries.map(e => ({ account: e.account, debitCents: e.debitCents || 0, creditCents: e.creditCents || 0 })),
      totalCents: debits, at: at || new Date().toISOString() };
    for (const [account, d] of delta) this.balances.set(account, this.balance(account) + d);
    this.journals.push(journal);
    return journal;
  }
  /* Hold: wallet -> hold. Release: hold -> wallet. Capture handled by caller journal. */
  placeHold(userId, cents, ref) {
    assertCents(cents, 'cents'); if (cents === 0) throw new MoneyError('INVALID_AMOUNT', 'hold must be > 0');
    return this.post({ memo: 'hold placed', refType: ref?.type, refId: ref?.id, entries: [
      { account: walletAcct(userId), debitCents: cents }, { account: holdAcct(userId), creditCents: cents }] });
  }
  releaseHold(userId, cents, ref) {
    assertCents(cents, 'cents'); if (cents === 0) throw new MoneyError('INVALID_AMOUNT', 'release must be > 0');
    return this.post({ memo: 'hold released', refType: ref?.type, refId: ref?.id, entries: [
      { account: holdAcct(userId), debitCents: cents }, { account: walletAcct(userId), creditCents: cents }] });
  }
  userBalances(userId) {
    const availableCents = this.balance(walletAcct(userId));
    const heldCents = this.balance(holdAcct(userId));
    return { userId, availableCents, heldCents, totalCents: availableCents + heldCents };
  }
  trialBalance() {
    let sum = 0; for (const v of this.balances.values()) sum += v;
    return { accounts: Object.fromEntries(this.balances), sumCents: sum, balanced: sum === 0, journalCount: this.journals.length };
  }
}
module.exports = { Ledger, walletAcct, holdAcct, SYSTEM_ACCOUNTS, assertCents };
