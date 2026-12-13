'use strict';

const denied = () => Object.assign(new Error('HT_AUTH_REQUIRED'), { code: 'HT_AUTH_REQUIRED', status: 401 });
const bounded = (value, max = 2048) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
function normalizeEmployeeNumber(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.trim())) throw denied();
  return value.trim().toLowerCase();
}

/** Only call with a trusted identity result, never with renderer/request fields. */
function checkedPrincipal(value, { allowPasswordChange = false } = {}) {
  if (!value || !['issuer', 'id', 'sessionId'].every(key => bounded(value[key])) ||
      (value.mustChangePassword !== undefined && typeof value.mustChangePassword !== 'boolean') ||
      (!allowPasswordChange && value.mustChangePassword === true)) throw denied();
  const employee = value.accountType === 'employee';
  const email = typeof value.email === 'string' && bounded(value.email, 254) && /^[^@\s]+@[^@\s]+$/.test(value.email) && value.email.toLowerCase().split('@').at(-1) !== 'employees.invalid' ? value.email : null;
  const emailVerified = value.emailVerified === true;
  if (employee ? !(emailVerified ? email !== null : value.email === null && value.emailVerified === false) :
      (!emailVerified || !email || (value.accountType !== undefined && value.accountType !== 'email'))) throw denied();
  const employeeNumber = employee || value.employeeNumber != null ? normalizeEmployeeNumber(value.employeeNumber) : null;
  const fallback = employeeNumber || email;
  const name = typeof value.name === 'string' && value.name.trim() && !/[\x00-\x1f\x7f]/.test(value.name) ? value.name.trim().slice(0, 120) : fallback;
  return Object.freeze({ issuer: value.issuer, id: value.id, email, name,
    sessionId: value.sessionId, emailVerified, accountType: employee ? 'employee' : 'email', employeeNumber,
    isAccountAdmin: value.isAccountAdmin === true, mustChangePassword: value.mustChangePassword === true });
}

function principalFromSession(issuer, payload, options) {
  if (!payload?.user || !payload.session || typeof payload.session.expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(payload.session.expiresAt)) || Date.parse(payload.session.expiresAt) <= Date.now()) return null;
  try { return checkedPrincipal({ ...payload.user, issuer, sessionId: payload.session.id }, options); }
  catch (error) { if (error.code === 'HT_AUTH_REQUIRED') return null; throw error; }
}

module.exports = { principalFromSession, checkedPrincipal, normalizeEmployeeNumber };
