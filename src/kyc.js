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
module.exports = { KYC_STATES, stripeIdentityConfigured, verificationSessionBlueprint, mapWebhookEvent, verifyStripeSignature, normalizeName, sanctionsScreenShape };
