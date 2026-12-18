'use strict';
/* KYC via Stripe Identity (beginning provider; first 50 verifications free
   per Austin) + OFAC/sanctions screening queue shape.
   SSN/ID/selfie are collected only inside Stripe-hosted flow, never typed
   into or stored by VYBE. Human final review; no automated rejection. */
const crypto = require('node:crypto');
const { MoneyError, notConfigured } = require('./errors');

const KYC_STATES = ['not_started', 'intake_submitted', 'identity_pending', 'requires_input', 'in_human_review', 'approved', 'needs_info', 'declined_human'];
function stripeIdentityConfigured(env = process.env) {
  return Boolean(env.STRIPE_SECRET_KEY && env.MONEY_KYC_LIVE === 'true');
}
/* Shape of the Stripe Identity VerificationSession create call.
   Returned as a request blueprint when not live; executed only when
   configured + approved. Document + selfie + ID-number checks. */
function verificationSessionBlueprint(userId) {
  return {
    provider: 'stripe_identity',
    endpoint: 'POST https://api.stripe.com/v1/identity/verification_sessions',
    params: {
      type: 'document',
      'options[document][require_matching_selfie]': true,
      'options[document][require_id_number]': true,
      'options[document][allowed_types][]': ['driving_license', 'passport', 'id_card'],
      'metadata[vybe_user_id]': userId,
      'metadata[product]': 'vybe_money',
    },
    handoff: 'hosted_or_native_stripe_flow',
    note: 'SSN/ID/selfie collected by Stripe only; VYBE stores session id + status + human decision.',
  };
}
const WEBHOOK_MAP = {
  'identity.verification_session.verified': 'in_human_review', // verified by Stripe, still human final review
  'identity.verification_session.requires_input': 'requires_input',
  'identity.verification_session.processing': 'identity_pending',
  'identity.verification_session.canceled': 'needs_info',
  'identity.verification_session.redacted': 'needs_info',
};
function mapWebhookEvent(event) {
  const state = WEBHOOK_MAP[event?.type];
  if (!state) return null;
  return { userId: event.data?.object?.metadata?.vybe_user_id || null,
    sessionId: event.data?.object?.id || null, state, eventType: event.type };
}
/* Stripe webhook signature verification (t=...,v1=...) when secret is set. */
function verifyStripeSignature(rawBody, signatureHeader, secret, toleranceSec = 300) {
  if (!secret) throw notConfigured('Stripe Identity webhook secret (STRIPE_IDENTITY_WEBHOOK_SECRET)');
  const parts = Object.fromEntries(String(signatureHeader || '').split(',').map(p => p.split('=')));
  if (!parts.t || !parts.v1) throw new MoneyError('INVALID_SIGNATURE', 'missing Stripe signature parts', 401);
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > toleranceSec) throw new MoneyError('STALE_SIGNATURE', 'webhook timestamp outside tolerance', 401);
  const expected = crypto.createHmac('sha256', secret).update(`${parts.t}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(parts.v1);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new MoneyError('INVALID_SIGNATURE', 'Stripe signature mismatch', 401);
  return true;
}

/* OFAC/sanctions: screening request + human queue shape. A potential match
   is a flag for a human, never an automated clear or rejection. Live list
   source (OFAC SDN etc.) is provider/sponsor-gated. */
function normalizeName(name) {
  return String(name || '').toUpperCase().replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();
}
function sanctionsScreenShape({ userId, fullName, dobYear }) {
  if (!userId || !normalizeName(fullName)) throw new MoneyError('INVALID_SCREEN', 'userId and fullName required');
  return { userId, normalizedName: normalizeName(fullName), dobYear: dobYear || null,
    lists: ['OFAC_SDN', 'OFAC_CONSOLIDATED', 'PEP'], status: 'QUEUED_HUMAN_REVIEW',
    note: 'Queued for human sanctions review. Live list matching is sponsor/provider-gated; no automated clear/reject.' };
}

/* Live Stripe Identity API client. Secret from env only, never logged/stored.
   fetchImpl injectable for tests (mock Stripe, no live session/charge). */
function formEncode(params) {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) value.forEach(v => usp.append(key, String(v)));
    else if (value !== undefined && value !== null) usp.append(key, String(value));
  }
  return usp.toString();
}
async function stripeRequest(path, { method='POST', params={}, env=process.env, fetchImpl=globalThis.fetch, idempotencyKey }={}) {
  if (!stripeIdentityConfigured(env)) throw notConfigured('Stripe Identity live (STRIPE_SECRET_KEY + MONEY_KYC_LIVE=true)');
  if (typeof fetchImpl !== 'function') throw new MoneyError('STRIPE_UNAVAILABLE','fetch unavailable',503);
  const headers={authorization:`Bearer ${env.STRIPE_SECRET_KEY}`,'content-type':'application/x-www-form-urlencoded'};
  if (idempotencyKey) headers['idempotency-key']=idempotencyKey;
  let res;
  try { res=await fetchImpl(`https://api.stripe.com${path}`,{method,headers,body:method==='GET'?undefined:formEncode(params)}); }
  catch { throw new MoneyError('STRIPE_UNREACHABLE','Stripe Identity request failed',502); }
  let data={}; try{data=await res.json();}catch{}
  if (!res.ok) throw new MoneyError(data?.error?.code||'STRIPE_IDENTITY_ERROR', data?.error?.message||`Stripe Identity HTTP ${res.status}`, res.status>=500?502:400);
  return data;
}
async function createVerificationSession(userId,{env=process.env,fetchImpl,idempotencyKey}={}) {
  const bp=verificationSessionBlueprint(userId);
  const params={...bp.params};
  if (env.MONEY_KYC_RETURN_URL) params.return_url=env.MONEY_KYC_RETURN_URL;
  const session=await stripeRequest('/v1/identity/verification_sessions',{params,env,fetchImpl,idempotencyKey});
  return {sessionId:session.id,status:session.status,url:session.url||null,clientSecret:session.client_secret||null};
}
async function retrieveVerificationSession(sessionId,{env=process.env,fetchImpl}={}) {
  if(!/^vs_[A-Za-z0-9_]+$/.test(String(sessionId||''))) throw new MoneyError('INVALID_SESSION','valid verification session id required');
  const s=await stripeRequest(`/v1/identity/verification_sessions/${encodeURIComponent(sessionId)}`,{method:'GET',env,fetchImpl});
  return {sessionId:s.id,status:s.status,url:s.url||null,lastError:s.last_error?{code:s.last_error.code||null,reason:s.last_error.reason||null}:null};
}
function mapSessionStatus(status){return {verified:'in_human_review',processing:'identity_pending',requires_input:'requires_input',canceled:'needs_info'}[status]||'identity_pending';}
module.exports = { KYC_STATES, stripeIdentityConfigured, verificationSessionBlueprint, mapWebhookEvent, verifyStripeSignature, normalizeName, sanctionsScreenShape, createVerificationSession, retrieveVerificationSession, mapSessionStatus, formEncode };

