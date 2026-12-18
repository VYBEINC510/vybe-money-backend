'use strict';
/* Sponsor-bank / BaaS adapter interface + payment-rail adapter interfaces.
   Production-shaped contracts. Every implementation is NOT_CONFIGURED until
   Austin signs a sponsor/BaaS agreement and enters provider credentials
   himself in Render env. Nothing here simulates settled real money. */
const { notConfigured } = require('./errors');

/* Settlement lifecycle shared by all rails:
   CREATED -> SUBMITTED -> PENDING_SETTLEMENT -> SETTLED
                                          \-> RETURNED (ACH/card return, reason code)
                                          \-> REVERSED (reversal journal linked)
                                          \-> FAILED (provider/rail rejection)
   RTP/FedNow settle in seconds when live; ACH is batch (same-day/standard);
   card push/pull settle via card networks. States are recorded, never faked. */
const SETTLEMENT_STATES = ['CREATED', 'SUBMITTED', 'PENDING_SETTLEMENT', 'SETTLED', 'RETURNED', 'REVERSED', 'FAILED', 'CANCELED'];
const RAILS = {
  ach_pull: { rail: 'ACH', direction: 'pull', label: 'ACH debit (add money from linked bank)', settlement: 'batch, 1-3 business days standard; same-day windows when provider supports', returnWindowDays: 60 },
  ach_push: { rail: 'ACH', direction: 'push', label: 'ACH credit (withdraw to linked bank)', settlement: 'batch, 1-3 business days standard; same-day windows when provider supports', returnWindowDays: 60 },
  rtp_push: { rail: 'RTP', direction: 'push', label: 'RTP instant payment out (The Clearing House)', settlement: 'seconds, 24/7, final when accepted', returnWindowDays: 0 },
  rtp_pull: { rail: 'RTP', direction: 'pull', label: 'RTP Request for Payment in', settlement: 'seconds after payer approval, 24/7', returnWindowDays: 0 },
  fednow_push: { rail: 'FedNow', direction: 'push', label: 'FedNow instant payment out (Federal Reserve)', settlement: 'seconds, 24/7, final when accepted', returnWindowDays: 0 },
  fednow_pull: { rail: 'FedNow', direction: 'pull', label: 'FedNow Request for Payment in', settlement: 'seconds after payer approval, 24/7', returnWindowDays: 0 },
  card_pull: { rail: 'CARD', direction: 'pull', label: 'Debit card pull (add money)', settlement: 'authorization immediate; clearing T+1/T+2 via networks', returnWindowDays: 120 },
  card_push: { rail: 'CARD', direction: 'push', label: 'Instant push to debit card (OCT)', settlement: '~30 minutes typical when live, not guaranteed', returnWindowDays: 120 },
  p2p_internal: { rail: 'INTERNAL', direction: 'internal', label: 'VYBE-to-VYBE ledger transfer (sponsor FBO subledger)', settlement: 'immediate on sponsor subledger when live', returnWindowDays: 0 },
};

/* Sponsor/BaaS candidates. Env NAMES only; values entered by Austin in Render.
   Selection requires signed agreement + BSA/compliance approval. */
const SPONSOR_CANDIDATES = {
  unit: { label: 'Unit (BaaS, sponsor-bank network)', env: ['UNIT_API_KEY', 'UNIT_ORG_ID'] },
  treasury_prime: { label: 'Treasury Prime (BaaS, sponsor-bank network)', env: ['TREASURY_PRIME_API_KEY', 'TREASURY_PRIME_API_SECRET'] },
  synctera: { label: 'Synctera (BaaS, sponsor-bank network)', env: ['SYNCTERA_API_KEY'] },
  stripe_treasury: { label: 'Stripe Treasury / Financial Accounts (Cross River sponsor)', env: ['STRIPE_SECRET_KEY', 'STRIPE_TREASURY_ENABLED'] },
};

class SponsorAdapter {
  constructor(name, env = process.env) {
    this.name = name || env.MONEY_SPONSOR_PROVIDER || null;
    this.env = env;
    const cand = this.name ? SPONSOR_CANDIDATES[this.name] : null;
    this.candidate = cand || null;
    this.configured = Boolean(cand && cand.env.every(k => env[k]) && env.MONEY_SPONSOR_APPROVED === 'true');
  }
  status() {
    return { provider: this.name, configured: this.configured,
      candidates: Object.entries(SPONSOR_CANDIDATES).map(([id, c]) => ({ id, label: c.label, requiredEnv: c.env })),
      note: this.configured ? 'Sponsor configured' : 'NOT_CONFIGURED: no sponsor bank signed yet. VYBE MONEY is not a bank; deposits would be held by the sponsor bank.' };
  }
  guard(what) { if (!this.configured) throw notConfigured(what || 'Sponsor/BaaS provider'); }
  /* Interface every real implementation must provide. All gated. */
  async createCustomer() { this.guard('Sponsor customer creation'); }
  async createAccount() { this.guard('Sponsor account/wallet creation'); }
  async issueCard() { this.guard('Card issuing'); }
  async submitRailTransfer(railKind) {
    if (!RAILS[railKind]) throw new Error(`unknown rail ${railKind}`);
    this.guard(`${RAILS[railKind].label} via sponsor/provider`);
  }
  async getProviderBalance() { this.guard('Provider balance lookup'); }
  async listProviderTransactions() { this.guard('Provider transaction feed (reconciliation)'); }
}
module.exports = { SponsorAdapter, SPONSOR_CANDIDATES, RAILS, SETTLEMENT_STATES };
