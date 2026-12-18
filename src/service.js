'use strict';
/* VYBE MONEY rails service: accounts (sponsor-gated), P2P pay/request
   intents (idempotent), external rail transfers, holds/releases,
   settlement states, returns/reversals, reconciliation, review queues
   (KYC / sanctions / BSA / fraud). No fake money: without a configured
   sponsor/provider, intents are recorded as BLOCKED_NOT_CONFIGURED and
   zero ledger entries post. */
const crypto = require('node:crypto');
const { Ledger, walletAcct, holdAcct } = require('./ledger');
const { AuditLog } = require('./audit');
const { SponsorAdapter, RAILS } = require('./adapters');
const { quoteFee, checkLimits, velocityFlags, bsaFlags } = require('./policy');
const { sanctionsScreenShape, verificationSessionBlueprint, stripeIdentityConfigured, createVerificationSession, retrieveVerificationSession, mapSessionStatus } = require('./kyc');
const { MoneyError, notConfigured } = require('./errors');

const FORBIDDEN_FIELDS = ['ssn', 'social_security_number', 'card_number', 'pan', 'cvv', 'cvc', 'routing_number', 'account_number', 'bank_account_number', 'password', 'pin'];
function rejectSensitiveFields(obj, path = '') {
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_FIELDS.includes(k.toLowerCase()))
      throw new MoneyError('SENSITIVE_FIELD_REJECTED', `field ${path}${k} is never accepted by VYBE MONEY; use provider-hosted flows`, 400);
    if (typeof v === 'string' && /^\d{3}-\d{2}-\d{4}$/.test(v.trim()))
      throw new MoneyError('SENSITIVE_FIELD_REJECTED', 'SSN-shaped values are never accepted', 400);
    rejectSensitiveFields(v, `${path}${k}.`);
  }
}

class MoneyService {
  constructor({ adapter, env, fetchImpl } = {}) { this.fetchImpl = fetchImpl;
    this.ledger = new Ledger();
    this.audit = new AuditLog();
    this.adapter = adapter || new SponsorAdapter(null, env);
    this.env = env || process.env;
    this.users = new Map();        // userId -> {vybeTag, kycState, tier, sanctionsState}
    this.intents = new Map();      // id -> intent
    this.idempotency = new Map();  // key -> {fingerprint, intentId}
    this.reviewQueue = [];         // {id, kind, userId, refId, flags, status, createdAt, disposition}
    this.usage = new Map();        // userId -> {daily, weekly, monthly, intentsLastHour, newPayeesToday, payees:Set}
  }
  registerUser({ userId, vybeTag }) {
    if (!userId || !vybeTag) throw new MoneyError('INVALID_USER', 'userId and vybeTag required');
    if (!this.users.has(userId)) {
      this.users.set(userId, { userId, vybeTag, kycState: 'not_started', tier: 'unverified', sanctionsState: 'not_screened' });
      this.audit.append('user.registered', userId, { vybeTag });
    }
    return this.users.get(userId);
  }
  /* Account/wallet creation is sponsor-gated: no sponsor, no account. */
  async createAccount(userId) {
    const user = this.users.get(userId); if (!user) throw new MoneyError('USER_NOT_FOUND', 'register first', 404);
    if (user.kycState !== 'approved') throw new MoneyError('KYC_REQUIRED', 'KYC approval (Stripe Identity + human review) required before account opening', 403);
    this.adapter.guard('Sponsor account/wallet creation');
    return this.adapter.createAccount(userId); // real impl only when configured
  }
  balances(userId) { return { ...this.ledger.userBalances(userId), sponsorConfigured: this.adapter.configured,
    note: this.adapter.configured ? undefined : 'No sponsor bank signed yet; balances are zero and no account exists today.' }; }

  usageFor(userId) {
    if (!this.usage.has(userId)) this.usage.set(userId, { daily: 0, weekly: 0, monthly: 0, intentsLastHour: 0, newPayeesToday: 0, payees: new Set() });
    return this.usage.get(userId);
  }
  enqueueReview(kind, userId, refId, flags) {
    const item = { id: `rev_${crypto.randomUUID()}`, kind, userId, refId, flags, status: 'OPEN', createdAt: new Date().toISOString(), disposition: null };
    this.reviewQueue.push(item);
    this.audit.append('review.enqueued', 'system', { kind, userId, refId, flags });
    return item;
  }

  /* P2P pay/request + external rail intent. Idempotent on Idempotency-Key. */
  async createIntent({ idempotencyKey, kind, railKind, fromUserId, toUserId, amountCents, note }) {
    rejectSensitiveFields({ note });
    if (!idempotencyKey) throw new MoneyError('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header required for money intents');
    if (!['pay', 'request', 'rail_out', 'rail_in'].includes(kind)) throw new MoneyError('INVALID_KIND', 'kind must be pay|request|rail_out|rail_in');
    const rail = railKind || 'p2p_internal';
    if (!RAILS[rail]) throw new MoneyError('UNKNOWN_RAIL', `unknown rail ${rail}`);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw new MoneyError('INVALID_AMOUNT', 'amountCents must be positive integer cents');
    const fingerprint = JSON.stringify({ kind, rail, fromUserId, toUserId, amountCents });
    const prior = this.idempotency.get(idempotencyKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new MoneyError('IDEMPOTENCY_CONFLICT', 'same Idempotency-Key with different payload', 409);
      return { intent: this.intents.get(prior.intentId), replayed: true };
    }
    const sender = this.users.get(fromUserId);
    if (!sender) throw new MoneyError('USER_NOT_FOUND', 'sender not registered', 404);
    const feeKind = rail === 'p2p_internal' ? 'p2p_standard' : rail;
    const quote = quoteFee(feeKind, amountCents);
    const usage = this.usageFor(fromUserId);
    const isNewPayee = toUserId && !usage.payees.has(toUserId);
    const flags = bsaFlags({ amountCents, aggregateDailyCents: usage.daily + amountCents,
      flags: velocityFlags({ intentsLastHour: usage.intentsLastHour, newPayeesToday: usage.newPayeesToday + (isNewPayee ? 1 : 0), amountCents }) });
    const intent = { id: `int_${crypto.randomUUID()}`, kind, rail, fromUserId, toUserId: toUserId || null,
      amountCents, quote, note: note || null, flags, settlementState: 'CREATED',
      status: 'CREATED', journalIds: [], createdAt: new Date().toISOString() };
    this.intents.set(intent.id, intent);
    this.idempotency.set(idempotencyKey, { fingerprint, intentId: intent.id });
    usage.intentsLastHour += 1; if (isNewPayee) { usage.payees.add(toUserId); usage.newPayeesToday += 1; }
    this.audit.append('intent.created', fromUserId, { intentId: intent.id, kind, rail, amountCents, flags });

    if (kind === 'request') { intent.status = 'REQUEST_PENDING'; return { intent, replayed: false }; }
    if (!this.adapter.configured) {
      intent.status = 'BLOCKED_NOT_CONFIGURED'; intent.settlementState = 'CREATED';
      intent.blockReason = 'No sponsor bank/BaaS provider signed yet; intent recorded, no money moved, no hold placed.';
      this.audit.append('intent.blocked_not_configured', 'system', { intentId: intent.id });
      return { intent, replayed: false };
    }
    if (sender.kycState !== 'approved') { intent.status = 'BLOCKED_KYC'; intent.blockReason = 'KYC approval required before money movement.'; return { intent, replayed: false }; }
    checkLimits(sender.tier, amountCents, usage);
    if (flags.length) {
      intent.status = 'HELD_FOR_REVIEW';
      this.enqueueReview(flags.some(f => f.startsWith('BSA') || f.includes('STRUCTURING')) ? 'BSA' : 'FRAUD', fromUserId, intent.id, flags);
      return { intent, replayed: false };
    }
    await this.executeIntent(intent, usage);
    return { intent, replayed: false };
  }

  /* Only reachable with a configured sponsor adapter (tests inject a fake).
     Internal P2P: hold -> settle journal. External rail: hold, submit,
     PENDING_SETTLEMENT until provider confirmation via settleIntent(). */
  async executeIntent(intent, usage) {
    const { fromUserId, toUserId, amountCents, quote, rail } = intent;
    const totalDebit = amountCents + quote.feeCents;
    if (intent.kind === 'rail_in') {
      await this.adapter.submitRailTransfer(rail, intent);
      intent.status = 'PENDING_SETTLEMENT'; intent.settlementState = 'PENDING_SETTLEMENT';
      return intent;
    }
    const hold = this.ledger.placeHold(fromUserId, totalDebit, { type: 'intent', id: intent.id });
    intent.journalIds.push(hold.id); intent.status = 'HELD'; intent.settlementState = 'SUBMITTED';
    this.audit.append('intent.hold_placed', 'system', { intentId: intent.id, cents: totalDebit });
    if (rail === 'p2p_internal') {
      const entries = [
        { account: holdAcct(fromUserId), debitCents: totalDebit },
        { account: walletAcct(toUserId), creditCents: amountCents }];
      if (quote.feeCents > 0) entries.push({ account: 'system:fee_revenue', creditCents: quote.feeCents });
      const j = this.ledger.post({ memo: 'P2P settle', refType: 'intent', refId: intent.id, entries });
      intent.journalIds.push(j.id);
      intent.status = 'SETTLED'; intent.settlementState = 'SETTLED'; intent.settledAt = new Date().toISOString();
    } else {
      await this.adapter.submitRailTransfer(rail, intent);
      intent.status = 'PENDING_SETTLEMENT'; intent.settlementState = 'PENDING_SETTLEMENT';
    }
    usage.daily += amountCents; usage.weekly += amountCents; usage.monthly += amountCents;
    this.audit.append('intent.executed', 'system', { intentId: intent.id, status: intent.status });
    return intent;
  }

  /* Provider confirmation webhook shape -> final settlement or failure.
     External out: hold -> clearing. External in: clearing -> wallet. */
  settleIntent(intentId, outcome) {
    const intent = this.intents.get(intentId);
    if (!intent) throw new MoneyError('INTENT_NOT_FOUND', 'unknown intent', 404);
    if (intent.status !== 'PENDING_SETTLEMENT') throw new MoneyError('INVALID_STATE', `intent is ${intent.status}, not PENDING_SETTLEMENT`, 409);
    const clearing = { ACH: 'system:sponsor_clearing', RTP: 'system:rtp_clearing', FedNow: 'system:fednow_clearing', CARD: 'system:card_clearing' }[RAILS[intent.rail].rail] || 'system:sponsor_clearing';
    if (outcome === 'settled') {
      if (intent.kind === 'rail_in') {
        const j = this.ledger.post({ memo: `${intent.rail} settled in`, refType: 'intent', refId: intent.id, entries: [
          { account: clearing, debitCents: intent.amountCents }, { account: walletAcct(intent.fromUserId), creditCents: intent.amountCents }] });
        intent.journalIds.push(j.id);
      } else {
        const total = intent.amountCents + intent.quote.feeCents;
        const entries = [{ account: holdAcct(intent.fromUserId), debitCents: total },
          { account: clearing, creditCents: intent.amountCents }];
        if (intent.quote.feeCents > 0) entries.push({ account: 'system:fee_revenue', creditCents: intent.quote.feeCents });
        const j = this.ledger.post({ memo: `${intent.rail} settled out`, refType: 'intent', refId: intent.id, entries });
        intent.journalIds.push(j.id);
      }
      intent.status = 'SETTLED'; intent.settlementState = 'SETTLED'; intent.settledAt = new Date().toISOString();
    } else if (outcome === 'failed') {
      if (intent.kind !== 'rail_in') {
        const j = this.ledger.releaseHold(intent.fromUserId, intent.amountCents + intent.quote.feeCents, { type: 'intent', id: intent.id });
        intent.journalIds.push(j.id);
      }
      intent.status = 'FAILED'; intent.settlementState = 'FAILED';
    } else throw new MoneyError('INVALID_OUTCOME', 'outcome must be settled|failed');
    this.audit.append('intent.settlement', 'provider', { intentId: intent.id, outcome });
    return intent;
  }

  /* ACH/card return or reversal after settlement: linked reversal journal.
     If funds already spent, never force a negative wallet: open a recovery
     case for humans and mark RETURN_PENDING_RECOVERY. */
  recordReturn(intentId, reasonCode) {
    const intent = this.intents.get(intentId);
    if (!intent) throw new MoneyError('INTENT_NOT_FOUND', 'unknown intent', 404);
    if (intent.status !== 'SETTLED') throw new MoneyError('INVALID_STATE', `only SETTLED intents can return; this is ${intent.status}`, 409);
    try {
      let entries;
      if (intent.rail === 'p2p_internal') {
        entries = [{ account: walletAcct(intent.toUserId), debitCents: intent.amountCents },
          { account: walletAcct(intent.fromUserId), creditCents: intent.amountCents }];
        if (intent.quote.feeCents > 0) entries.push(
          { account: 'system:fee_revenue', debitCents: intent.quote.feeCents },
          { account: walletAcct(intent.fromUserId), creditCents: intent.quote.feeCents });
      } else if (intent.kind === 'rail_in') {
        entries = [{ account: walletAcct(intent.fromUserId), debitCents: intent.amountCents },
          { account: 'system:ach_returns', creditCents: intent.amountCents }];
      } else {
        entries = [{ account: 'system:ach_returns', debitCents: intent.amountCents },
          { account: walletAcct(intent.fromUserId), creditCents: intent.amountCents }];
      }
      const j = this.ledger.post({ memo: `return/reversal ${reasonCode || ''}`.trim(), refType: 'return', refId: intent.id, entries });
      intent.journalIds.push(j.id); intent.reversalJournalId = j.id;
      intent.status = 'RETURNED'; intent.settlementState = 'RETURNED'; intent.returnReasonCode = reasonCode || null;
    } catch (e) {
      if (e.code !== 'INSUFFICIENT_FUNDS') throw e;
      intent.status = 'RETURN_PENDING_RECOVERY'; intent.settlementState = 'RETURNED'; intent.returnReasonCode = reasonCode || null;
      this.enqueueReview('RETURN_RECOVERY', intent.fromUserId, intent.id, ['RETURN_FUNDS_SPENT']);
    }
    this.audit.append('intent.returned', 'provider', { intentId: intent.id, reasonCode: reasonCode || null, status: intent.status });
    return intent;
  }

  cancelIntent(intentId, userId) {
    const intent = this.intents.get(intentId);
    if (!intent) throw new MoneyError('INTENT_NOT_FOUND', 'unknown intent', 404);
    if (!['REQUEST_PENDING', 'BLOCKED_NOT_CONFIGURED', 'BLOCKED_KYC', 'HELD_FOR_REVIEW'].includes(intent.status))
      throw new MoneyError('INVALID_STATE', `cannot cancel intent in ${intent.status}`, 409);
    intent.status = 'CANCELED'; intent.settlementState = 'CANCELED';
    this.audit.append('intent.canceled', userId || 'system', { intentId: intent.id });
    return intent;
  }

  /* Reconciliation: ledger clearing vs provider feed lines.
     Pure comparison; breaks are queued for humans, never auto-adjusted. */
  reconcile(providerLines) {
    if (!Array.isArray(providerLines)) throw new MoneyError('INVALID_FEED', 'providerLines array required');
    const breaks = [];
    const seen = new Set();
    for (const line of providerLines) {
      seen.add(line.intentId);
      const intent = this.intents.get(line.intentId);
      if (!intent) { breaks.push({ intentId: line.intentId, break: 'PROVIDER_ONLY', providerCents: line.amountCents }); continue; }
      if (intent.amountCents !== line.amountCents) breaks.push({ intentId: line.intentId, break: 'AMOUNT_MISMATCH', ledgerCents: intent.amountCents, providerCents: line.amountCents });
      if (intent.settlementState !== line.settlementState) breaks.push({ intentId: line.intentId, break: 'STATE_MISMATCH', ledgerState: intent.settlementState, providerState: line.settlementState });
    }
    for (const intent of this.intents.values())
      if (intent.settlementState === 'SETTLED' && intent.rail !== 'p2p_internal' && !seen.has(intent.id))
        breaks.push({ intentId: intent.id, break: 'LEDGER_ONLY', ledgerCents: intent.amountCents });
    const report = { at: new Date().toISOString(), linesChecked: providerLines.length, breaks, clean: breaks.length === 0,
      trialBalance: this.ledger.trialBalance() };
    if (breaks.length) this.enqueueReview('RECONCILIATION', null, null, breaks.map(b => b.break));
    this.audit.append('reconciliation.run', 'system', { linesChecked: report.linesChecked, breaks: breaks.length });
    return report;
  }

  /* KYC + sanctions */
  async startKyc(userId, idempotencyKey) {
    const user = this.users.get(userId); if (!user) throw new MoneyError('USER_NOT_FOUND', 'register first', 404);
    const blueprint = verificationSessionBlueprint(userId);
    if (!stripeIdentityConfigured(this.env)) {
      user.kycState = 'identity_pending';
      this.audit.append('kyc.session_requested', userId, { provider: 'stripe_identity', live: false });
      return { status: 'NOT_CONFIGURED', kycState: user.kycState, blueprint,
        note: 'Stripe Identity not live yet (needs STRIPE_SECRET_KEY with Identity permission + MONEY_KYC_LIVE=true, entered by Austin). No verification session created, no charge.' };
    }
    const created = await createVerificationSession(userId, { env: this.env, fetchImpl: this.fetchImpl, idempotencyKey });
    user.kycSessionId = created.sessionId;
    user.kycState = mapSessionStatus(created.status);
    this.audit.append('kyc.session_created', userId, { provider: 'stripe_identity', sessionId: created.sessionId, status: created.status });
    return { status: 'SESSION_CREATED', kycState: user.kycState, sessionId: created.sessionId,
      url: created.url, clientSecret: created.clientSecret,
      note: 'Open url (hosted) or use clientSecret in native Stripe flow. Client secret is sensitive, short-lived, never stored/logged by VYBE.' };
  }
  async kycStatus(userId, { refresh=false }={}) {
    const user=this.users.get(userId); if(!user) throw new MoneyError('USER_NOT_FOUND','unknown user',404);
    let stripe=null;
    if (refresh && user.kycSessionId && stripeIdentityConfigured(this.env)) {
      stripe=await retrieveVerificationSession(user.kycSessionId,{env:this.env,fetchImpl:this.fetchImpl});
      const next=mapSessionStatus(stripe.status);
      if (next!==user.kycState) this.applyKycWebhook({userId,sessionId:stripe.sessionId,state:next,eventType:'status_refresh'});
    }
    return { userId:user.userId,kycState:user.kycState,tier:user.tier,sanctionsState:user.sanctionsState,sessionId:user.kycSessionId||null,stripeStatus:stripe?.status||null,lastError:stripe?.lastError||null };
  }
  applyKycWebhook(mapped) {
    if (!mapped?.userId) return null;
    const user = this.users.get(mapped.userId); if (!user) return null;
    user.kycState = mapped.state; if (mapped.sessionId) user.kycSessionId=mapped.sessionId;
    if (mapped.state === 'in_human_review' && !this.reviewQueue.some(r=>r.kind==='KYC'&&r.refId===mapped.sessionId&&r.status==='OPEN')) this.enqueueReview('KYC', mapped.userId, mapped.sessionId, ['STRIPE_IDENTITY_VERIFIED_AWAITING_HUMAN']);
    this.audit.append('kyc.webhook', 'stripe_identity', mapped);
    return user;
  }
  screenSanctions(input) {
    rejectSensitiveFields(input);
    const shape = sanctionsScreenShape(input);
    const user = this.users.get(input.userId);
    if (user) user.sanctionsState = 'queued_human_review';
    const item = this.enqueueReview('SANCTIONS', input.userId, null, ['OFAC_SCREEN_QUEUED']);
    return { ...shape, reviewId: item.id };
  }
  /* Human disposition only. Approving KYC sets tier; nothing auto-approves. */
  dispositionReview(reviewId, { decision, reviewer, note }) {
    const item = this.reviewQueue.find(r => r.id === reviewId);
    if (!item) throw new MoneyError('REVIEW_NOT_FOUND', 'unknown review item', 404);
    if (item.status !== 'OPEN') throw new MoneyError('INVALID_STATE', 'review already dispositioned', 409);
    if (!reviewer) throw new MoneyError('REVIEWER_REQUIRED', 'human reviewer identity required');
    item.status = 'DISPOSITIONED'; item.disposition = { decision, reviewer, note: note || null, at: new Date().toISOString() };
    const user = item.userId ? this.users.get(item.userId) : null;
    if (user && item.kind === 'KYC') {
      if (decision === 'approve') { user.kycState = 'approved'; user.tier = 'verified'; }
      else if (decision === 'needs_info') user.kycState = 'needs_info';
      else if (decision === 'decline') user.kycState = 'declined_human';
    }
    if (user && item.kind === 'SANCTIONS') user.sanctionsState = decision === 'clear' ? 'cleared_human' : 'escalated_human';
    this.audit.append('review.disposition', reviewer, { reviewId, kind: item.kind, decision });
    return item;
  }
}
module.exports = { MoneyService, rejectSensitiveFields };
