'use strict';
class MoneyError extends Error {
  constructor(code, message, status = 400, details) {
    super(message); this.code = code; this.status = status; this.details = details;
  }
}
const notConfigured = (what) => new MoneyError('NOT_CONFIGURED',
  `${what} is not configured. VYBE MONEY is not a bank and no sponsor bank/BaaS provider is signed yet; no real money can move until sponsor/provider credentials and approval are in place.`, 503);
module.exports = { MoneyError, notConfigured };
