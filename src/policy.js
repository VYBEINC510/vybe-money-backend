'use strict';
/* Fees, limits, velocity/fraud rules, BSA transaction-monitoring thresholds.
   All defaults are configurable placeholders for Austin + counsel/compliance
   confirmation before any live money. Integer cents / basis points only. */
const { MoneyError } = require('./errors');
const intEnv = (name, dflt) => { const v = parseInt(process.env[name] || '', 10); return Number.isSafeInteger(v) ? v : dflt; };

const FEES = {
  p2p_standard: { bps: intEnv('MONEY_FEE_P2P_BPS', 0), minCents: 0, label: 'P2P standard (free by default)' },
  p2p_instant: { bps: intEnv('MONEY_FEE_P2P_INSTANT_BPS', 150), minCents: intEnv('MONEY_FEE_P2P_INSTANT_MIN_CENTS', 25), label: 'P2P instant' },
  ach_pull: { bps: 0, minCents: 0, label: 'ACH add money' },
  ach_push: { bps: 0, minCents: 0, label: 'ACH withdraw (standard)' },
  rtp_push: { bps: intEnv('MONEY_FEE_RTP_BPS', 50), minCents: 25, label: 'RTP instant out' },
  fednow_push: { bps: intEnv('MONEY_FEE_FEDNOW_BPS', 50), minCents: 25, label: 'FedNow instant out' },
  card_pull: { bps: intEnv('MONEY_FEE_CARD_PULL_BPS', 0), minCents: 0, label: 'Debit card add money' },
  card_push: { bps: intEnv('MONEY_FEE_CARD_PUSH_BPS', 175), minCents: 25, label: 'Instant to debit card' },
};
function quoteFee(kind, amountCents) {
  const f = FEES[kind]; if (!f) throw new MoneyError('UNKNOWN_FEE_KIND', `unknown fee kind ${kind}`);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw new MoneyError('INVALID_AMOUNT', 'amountCents must be positive integer cents');
  const feeCents = Math.max(f.minCents, Math.ceil(amountCents * f.bps / 10000));
  return { kind, label: f.label, grossCents: amountCents, feeCents, netCents: amountCents - feeCents, bps: f.bps };
}

/* Limits by KYC tier. Unverified = 0: no money movement before KYC + sponsor. */
const LIMITS = {
  unverified: { perTxCents: 0, dailyCents: 0, weeklyCents: 0, monthlyCents: 0 },
  verified: { perTxCents: intEnv('MONEY_LIMIT_VERIFIED_TX_CENTS', 250000), dailyCents: intEnv('MONEY_LIMIT_VERIFIED_DAILY_CENTS', 500000), weeklyCents: 1000000, monthlyCents: 2500000 },
  enhanced: { perTxCents: 1000000, dailyCents: 2000000, weeklyCents: 5000000, monthlyCents: 10000000 },
};
function checkLimits(tier, amountCents, usage) {
  const l = LIMITS[tier] || LIMITS.unverified;
  if (amountCents > l.perTxCents) throw new MoneyError('LIMIT_EXCEEDED', `per-transaction limit for tier ${tier} is ${l.perTxCents} cents`, 403);
  for (const [window, cap] of [['daily', l.dailyCents], ['weekly', l.weeklyCents], ['monthly', l.monthlyCents]]) {
    if ((usage?.[window] || 0) + amountCents > cap)
      throw new MoneyError('LIMIT_EXCEEDED', `${window} limit for tier ${tier} is ${cap} cents`, 403);
  }
  return { tier, limits: l };
}

/* Velocity / fraud rules -> flags for human review, never silent auto-approval
   of flagged activity and never automated rejection of a person. */
const VELOCITY = {
  maxIntentsPerHour: intEnv('MONEY_VELOCITY_INTENTS_PER_HOUR', 20),
  maxNewPayeesPerDay: intEnv('MONEY_VELOCITY_NEW_PAYEES_PER_DAY', 10),
  structuringBandCents: [900000, 1000000], // just under $10,000 CTR threshold
  rapidRoundTripMinutes: 60,
};
function velocityFlags({ intentsLastHour = 0, newPayeesToday = 0, amountCents = 0 }) {
  const flags = [];
  if (intentsLastHour >= VELOCITY.maxIntentsPerHour) flags.push('VELOCITY_INTENT_BURST');
  if (newPayeesToday >= VELOCITY.maxNewPayeesPerDay) flags.push('VELOCITY_NEW_PAYEE_BURST');
  if (amountCents >= VELOCITY.structuringBandCents[0] && amountCents < VELOCITY.structuringBandCents[1]) flags.push('POSSIBLE_STRUCTURING_BAND');
  return flags;
}

/* BSA / AML transaction monitoring: queue cases for human BSA review.
   Thresholds are shapes only; BSA officer + counsel set final rules,
   CTR ($10k cash) / SAR filing is a human, regulated process. */
const BSA = {
  largeTxReviewCents: intEnv('MONEY_BSA_LARGE_TX_CENTS', 1000000),
  aggregateDailyReviewCents: intEnv('MONEY_BSA_AGG_DAILY_CENTS', 1000000),
};
function bsaFlags({ amountCents = 0, aggregateDailyCents = 0, flags = [] }) {
  const out = [...flags];
  if (amountCents >= BSA.largeTxReviewCents) out.push('BSA_LARGE_TRANSACTION');
  if (aggregateDailyCents >= BSA.aggregateDailyReviewCents) out.push('BSA_AGGREGATE_DAILY');
  return [...new Set(out)];
}
module.exports = { FEES, quoteFee, LIMITS, checkLimits, VELOCITY, velocityFlags, BSA, bsaFlags };
