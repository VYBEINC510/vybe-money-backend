'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Ledger, walletAcct } = require('../src/ledger');
const { MoneyService } = require('../src/service');
const { quoteFee } = require('../src/policy');
const { verifyStripeSignature } = require('../src/kyc');
const crypto = require('node:crypto');

/* Test-only fake sponsor adapter: proves ledger/hold/settle logic.
   Production adapter is NOT_CONFIGURED until a real sponsor is signed;
   this fake never ships as a money path. */
function fakeAdapter() {
  return { configured: true, guard() {}, async submitRailTransfer() { return { submitted: true }; },
    async createAccount(userId) { return { userId, status: 'TEST_ONLY' }; }, status: () => ({ configured: true }) };
}
function fundedService() {
  const svc = new MoneyService({ adapter: fakeAdapter() });
  svc.registerUser({ userId: 'a', vybeTag: '$A' }); svc.registerUser({ userId: 'b', vybeTag: '$B' });
  for (const id of ['a', 'b']) { const u = svc.users.get(id); u.kycState = 'approved'; u.tier = 'verified'; }
  // Test funding journal from clearing (simulates already-settled sponsor funds in tests only)
  svc.ledger.post({ memo: 'test funding', entries: [
    { account: 'system:sponsor_clearing', debitCents: 100000 }, { account: walletAcct('a'), creditCents: 100000 }] });
  return svc;
}

test('ledger balances, rejects unbalanced and negative wallets', () => {
  const l = new Ledger();
  assert.throws(() => l.post({ entries: [{ account: 'wallet:x', debitCents: 5 }, { account: 'wallet:y', creditCents: 4 }] }), /UNBALANCED|debits/);
  assert.throws(() => l.post({ entries: [{ account: 'wallet:x', debitCents: 5 }, { account: 'wallet:y', creditCents: 5 }] }), /negative/);
  l.post({ entries: [{ account: 'system:sponsor_clearing', debitCents: 500 }, { account: 'wallet:x', creditCents: 500 }] });
  assert.strictEqual(l.balance('wallet:x'), 500);
  assert.strictEqual(l.trialBalance().balanced, true);
});

test('fees integer cents gross/fee/net', () => {
  assert.deepStrictEqual(quoteFee('p2p_standard', 10000).feeCents, 0);
  const q = quoteFee('card_push', 10000); assert.strictEqual(q.feeCents, 175); assert.strictEqual(q.netCents, 9825);
});

test('NOT_CONFIGURED: intent recorded, zero ledger movement, no fake settle', async () => {
  const svc = new MoneyService({ env: {} });
  svc.registerUser({ userId: 'a', vybeTag: '$A' });
  const { intent } = await svc.createIntent({ idempotencyKey: 'k1', kind: 'pay', fromUserId: 'a', toUserId: 'b', amountCents: 2500 });
  assert.strictEqual(intent.status, 'BLOCKED_NOT_CONFIGURED');
  assert.strictEqual(svc.ledger.journals.length, 0);
  assert.strictEqual(svc.balances('a').availableCents, 0);
  await assert.rejects(() => svc.createAccount('a'), /KYC|not configured/);
});

test('idempotency replay + conflict', async () => {
  const svc = fundedService();
  const first = await svc.createIntent({ idempotencyKey: 'same', kind: 'pay', fromUserId: 'a', toUserId: 'b', amountCents: 1000 });
  const replay = await svc.createIntent({ idempotencyKey: 'same', kind: 'pay', fromUserId: 'a', toUserId: 'b', amountCents: 1000 });
  assert.strictEqual(replay.replayed, true); assert.strictEqual(replay.intent.id, first.intent.id);
  await assert.rejects(() => svc.createIntent({ idempotencyKey: 'same', kind: 'pay', fromUserId: 'a', toUserId: 'b', amountCents: 2000 }), /different payload/);
});

test('P2P settle with hold, balances exact', async () => {
  const svc = fundedService();
  const { intent } = await svc.createIntent({ idempotencyKey: 'p1', kind: 'pay', fromUserId: 'a', toUserId: 'b', amountCents: 3000 });
  assert.strictEqual(intent.status, 'SETTLED');
  assert.strictEqual(svc.balances('a').availableCents, 97000);
  assert.strictEqual(svc.balances('b').availableCents, 3000);
  assert.strictEqual(svc.balances('a').heldCents, 0);
  assert.strictEqual(svc.ledger.trialBalance().balanced, true);
});

test('request intent pending, cancel works', async () => {
  const svc = fundedService();
  const { intent } = await svc.createIntent({ idempotencyKey: 'r1', kind: 'request', fromUserId: 'b', toUserId: 'a', amountCents: 500 });
  assert.strictEqual(intent.status, 'REQUEST_PENDING');
  assert.strictEqual(svc.cancelIntent(intent.id, 'b').status, 'CANCELED');
});

test('ACH push pending settlement, settle, return reversal', async () => {
  const svc = fundedService();
  const { intent } = await svc.createIntent({ idempotencyKey: 'ach1', kind: 'rail_out', railKind: 'ach_push', fromUserId: 'a', amountCents: 20000 });
  assert.strictEqual(intent.status, 'PENDING_SETTLEMENT');
  assert.strictEqual(svc.balances('a').heldCents, 20000);
  svc.settleIntent(intent.id, 'settled');
  assert.strictEqual(svc.balances('a').availableCents, 80000);
  svc.recordReturn(intent.id, 'R01');
  assert.strictEqual(intent.status, 'RETURNED');
  assert.strictEqual(svc.balances('a').availableCents, 100000);
  assert.strictEqual(svc.ledger.trialBalance().balanced, true);
});

test('ACH pull in settles to wallet; return after spend opens recovery, no negative', async () => {
  const svc = fundedService();
  const { intent } = await svc.createIntent({ idempotencyKey: 'in1', kind: 'rail_in', railKind: 'ach_pull', fromUserId: 'b', amountCents: 5000 });
  svc.settleIntent(intent.id, 'settled');
  assert.strictEqual(svc.balances('b').availableCents, 5000);
  await svc.createIntent({ idempotencyKey: 'spend', kind: 'pay', fromUserId: 'b', toUserId: 'a', amountCents: 5000 });
  svc.recordReturn(intent.id, 'R07');
  assert.strictEqual(intent.status, 'RETURN_PENDING_RECOVERY');
  assert.strictEqual(svc.balances('b').availableCents, 0);
  assert.ok(svc.reviewQueue.some(r => r.kind === 'RETURN_RECOVERY'));
});

test('limits and BSA/velocity flags hold for human review', async () => {
  const svc = fundedService();
  await assert.rejects(() => svc.createIntent({ idempotencyKey: 'big', kind: 'pay', fromUserId: 'a', toUserId: 'b', amountCents: 300000 }), /limit/);
  const svc2 = fundedService(); svc2.users.get('a').tier = 'enhanced';
  svc2.ledger.post({ entries: [{ account: 'system:sponsor_clearing', debitCents: 2000000 }, { account: walletAcct('a'), creditCents: 2000000 }] });
  const { intent } = await svc2.createIntent({ idempotencyKey: 'bsa1', kind: 'pay', fromUserId: 'a', toUserId: 'b', amountCents: 950000 });
  assert.strictEqual(intent.status, 'HELD_FOR_REVIEW');
  assert.ok(intent.flags.includes('POSSIBLE_STRUCTURING_BAND'));
  assert.ok(svc2.reviewQueue.some(r => r.kind === 'BSA'));
});

test('KYC webhook -> human review -> approve sets verified; sanctions queue', async () => {
  const svc = new MoneyService({ env: {} });
  svc.registerUser({ userId: 'a', vybeTag: '$A' });
  const start = await svc.startKyc('a');
  assert.strictEqual(start.status, 'NOT_CONFIGURED');
  svc.applyKycWebhook({ userId: 'a', sessionId: 'vs_1', state: 'in_human_review', eventType: 'identity.verification_session.verified' });
  const item = svc.reviewQueue.find(r => r.kind === 'KYC');
  svc.dispositionReview(item.id, { decision: 'approve', reviewer: 'human-reviewer' });
  assert.strictEqual(svc.users.get('a').kycState, 'approved');
  assert.strictEqual(svc.users.get('a').tier, 'verified');
  const screen = svc.screenSanctions({ userId: 'a', fullName: 'Test Person' });
  assert.strictEqual(screen.status, 'QUEUED_HUMAN_REVIEW');
});

test('sensitive fields rejected; audit chain verifies; reconciliation breaks', async () => {
  const svc = fundedService();
  await assert.rejects(() => svc.createIntent({ idempotencyKey: 's1', kind: 'pay', fromUserId: 'a', toUserId: 'b', amountCents: 100, note: '123-45-6789' }), /never accepted/);
  assert.strictEqual(svc.audit.verify().ok, true);
  const { intent } = await svc.createIntent({ idempotencyKey: 'ach9', kind: 'rail_out', railKind: 'rtp_push', fromUserId: 'a', amountCents: 1000 });
  svc.settleIntent(intent.id, 'settled');
  const clean = svc.reconcile([{ intentId: intent.id, amountCents: 1000, settlementState: 'SETTLED' }]);
  assert.strictEqual(clean.clean, true);
  const dirty = svc.reconcile([{ intentId: intent.id, amountCents: 999, settlementState: 'SETTLED' }, { intentId: 'ghost', amountCents: 1, settlementState: 'SETTLED' }]);
  assert.strictEqual(dirty.clean, false); assert.ok(dirty.breaks.length >= 2);
});

test('Stripe webhook signature verify', () => {
  const secret = 'whsec_test'; const body = '{"type":"x"}'; const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  assert.strictEqual(verifyStripeSignature(body, `t=${t},v1=${sig}`, secret), true);
  assert.throws(() => verifyStripeSignature(body, `t=${t},v1=deadbeef`, secret), /mismatch/);
});

test('live Stripe Identity session create/status with mock fetch, no secret stored', async () => {
  const calls=[];
  const fetchImpl=async(url,opts)=>{calls.push({url,opts});
    const body=url.endsWith('/vs_mock123')?{id:'vs_mock123',status:'verified',url:'https://verify.stripe.com/mock'}
      :{id:'vs_mock123',status:'requires_input',url:'https://verify.stripe.com/mock',client_secret:'vs_mock_secret_test'};
    return {ok:true,status:200,json:async()=>body};};
  const svc=new MoneyService({env:{STRIPE_SECRET_KEY:'rk_test_mock',MONEY_KYC_LIVE:'true'},fetchImpl});
  svc.registerUser({userId:'k',vybeTag:'$K'});
  const created=await svc.startKyc('k','idem-kyc-1');
  assert.strictEqual(created.status,'SESSION_CREATED');
  assert.strictEqual(created.url,'https://verify.stripe.com/mock');
  assert.ok(calls[0].opts.body.includes('options%5Bdocument%5D%5Brequire_matching_selfie%5D=true'));
  assert.ok(calls[0].opts.body.includes('require_id_number'));
  assert.strictEqual(calls[0].opts.headers['idempotency-key'],'idem-kyc-1');
  assert.ok(!JSON.stringify(svc.audit.events).includes('vs_mock_secret_test'));
  const status=await svc.kycStatus('k',{refresh:true});
  assert.strictEqual(status.stripeStatus,'verified');
  assert.strictEqual(status.kycState,'in_human_review');
  assert.strictEqual(svc.reviewQueue.filter(r=>r.kind==='KYC').length,1);
});
