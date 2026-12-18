'use strict';
/* VYBE MONEY payment rails backend MVP. Separated service.
   Honest gates: sponsor/BaaS NOT_CONFIGURED until signed + credentials
   entered by Austin in Render. No fake balances/transfers/settlement. */
const http = require('node:http');
const crypto = require('node:crypto');
const { MoneyService, rejectSensitiveFields } = require('./service');
const { RAILS, SETTLEMENT_STATES } = require('./adapters');
const { FEES, quoteFee, LIMITS } = require('./policy');
const { mapWebhookEvent, verifyStripeSignature, stripeIdentityConfigured } = require('./kyc');
const { MoneyError } = require('./errors');

const service = new MoneyService();
const PORT = process.env.PORT || 10000;

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
  res.end(data);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > 65536) reject(new MoneyError('BODY_TOO_LARGE', 'body over 64KB', 413)); else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
/* Admin auth: bearer token = HMAC of fixed label with MONEY_ADMIN_TOKEN_SECRET,
   or plain shared secret header compare. Secret entered by Austin in Render. */
function requireAdmin(req) {
  const secret = process.env.MONEY_ADMIN_TOKEN_SECRET;
  if (!secret) throw new MoneyError('NOT_CONFIGURED', 'Admin auth not configured (MONEY_ADMIN_TOKEN_SECRET)', 503);
  const given = String(req.headers['x-vybe-admin-secret'] || '');
  const a = Buffer.from(crypto.createHash('sha256').update(given).digest('hex'));
  const b = Buffer.from(crypto.createHash('sha256').update(secret).digest('hex'));
  if (!crypto.timingSafeEqual(a, b)) throw new MoneyError('UNAUTHORIZED', 'admin auth required', 401);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const raw = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : Buffer.alloc(0);
    let body = {};
    if (raw.length) { try { body = JSON.parse(raw.toString('utf8')); } catch { throw new MoneyError('INVALID_JSON', 'body must be JSON'); } }
    if (path !== '/money/webhooks/stripe-identity') rejectSensitiveFields(body);

    if (req.method === 'GET' && path === '/health') return send(res, 200, { status: 'ok', service: 'vybe-money-backend', version: '1.0.0' });
    if (req.method === 'GET' && path === '/ready') return send(res, 200, { status: 'ready', service: 'vybe-money-backend',
      sponsor: service.adapter.status(), kycLive: stripeIdentityConfigured(),
      rails: Object.keys(RAILS), settlementStates: SETTLEMENT_STATES,
      note: 'VYBE MONEY is not a bank. No sponsor bank signed yet; no accounts, cards, balances, or transfers move today.' });
    if (req.method === 'GET' && path === '/money/fees') return send(res, 200, { fees: FEES, note: 'Configurable defaults; final pricing needs Austin + counsel/compliance confirmation.' });
    if (req.method === 'GET' && path === '/money/limits') return send(res, 200, { limitsByTier: LIMITS });
    if (req.method === 'GET' && path === '/money/rails') return send(res, 200, { rails: RAILS, settlementStates: SETTLEMENT_STATES, sponsorConfigured: service.adapter.configured });

    if (req.method === 'POST' && path === '/money/users') return send(res, 201, service.registerUser(body));
    if (req.method === 'POST' && path === '/money/accounts') return send(res, 201, await service.createAccount(body.userId));
    const balMatch = path.match(/^\/money\/accounts\/([^/]+)\/balance$/);
    if (req.method === 'GET' && balMatch) return send(res, 200, service.balances(decodeURIComponent(balMatch[1])));

    if (req.method === 'POST' && path === '/money/p2p/intents') {
      const { intent, replayed } = await service.createIntent({ ...body, idempotencyKey: req.headers['idempotency-key'] });
      return send(res, replayed ? 200 : 201, { intent, replayed });
    }
    const intentMatch = path.match(/^\/money\/p2p\/intents\/([^/]+)(\/cancel)?$/);
    if (req.method === 'GET' && intentMatch && !intentMatch[2]) {
      const intent = service.intents.get(intentMatch[1]);
      if (!intent) throw new MoneyError('INTENT_NOT_FOUND', 'unknown intent', 404);
      return send(res, 200, { intent });
    }
    if (req.method === 'POST' && intentMatch?.[2]) return send(res, 200, { intent: service.cancelIntent(intentMatch[1], body.userId) });
    if (req.method === 'POST' && path === '/money/fees/quote') return send(res, 200, quoteFee(body.kind, body.amountCents));

    if (req.method === 'POST' && path === '/money/kyc/verification-session') return send(res, 200, service.startKyc(body.userId));
    if (req.method === 'GET' && path === '/money/kyc/status') {
      const user = service.users.get(url.searchParams.get('userId'));
      if (!user) throw new MoneyError('USER_NOT_FOUND', 'unknown user', 404);
      return send(res, 200, { userId: user.userId, kycState: user.kycState, tier: user.tier, sanctionsState: user.sanctionsState });
    }
    if (req.method === 'POST' && path === '/money/webhooks/stripe-identity') {
      verifyStripeSignature(raw.toString('utf8'), req.headers['stripe-signature'], process.env.STRIPE_IDENTITY_WEBHOOK_SECRET);
      const mapped = mapWebhookEvent(body);
      if (mapped) service.applyKycWebhook(mapped);
      return send(res, 200, { received: true, mapped });
    }
    if (req.method === 'POST' && path === '/money/sanctions/screen') return send(res, 202, service.screenSanctions(body));

    if (path.startsWith('/admin/')) {
      requireAdmin(req);
      if (req.method === 'GET' && path === '/admin/review-queue') return send(res, 200, { items: service.reviewQueue.filter(r => r.status === 'OPEN') });
      const disp = path.match(/^\/admin\/review\/([^/]+)\/disposition$/);
      if (req.method === 'POST' && disp) return send(res, 200, { item: service.dispositionReview(disp[1], body) });
      if (req.method === 'POST' && path === '/admin/reconciliation') return send(res, 200, service.reconcile(body.providerLines));
      if (req.method === 'POST' && path === '/admin/settlement') return send(res, 200, { intent: service.settleIntent(body.intentId, body.outcome) });
      if (req.method === 'POST' && path === '/admin/returns') return send(res, 200, { intent: service.recordReturn(body.intentId, body.reasonCode) });
      if (req.method === 'GET' && path === '/admin/audit') return send(res, 200, { verify: service.audit.verify(), events: service.audit.events.slice(-200) });
      if (req.method === 'GET' && path === '/admin/trial-balance') return send(res, 200, service.ledger.trialBalance());
    }
    throw new MoneyError('NOT_FOUND', `no route ${req.method} ${path}`, 404);
  } catch (e) {
    send(res, e.status || 500, { error: { code: e.code || 'INTERNAL', message: e.message } });
  }
});
if (require.main === module) server.listen(PORT, () => console.log(`vybe-money-backend listening on ${PORT}; sponsorConfigured=${service.adapter.configured}`));
module.exports = { server, service };
