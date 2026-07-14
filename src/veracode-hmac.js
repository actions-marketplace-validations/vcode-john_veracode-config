const crypto = require('crypto');

const AUTHORIZATION_SCHEME = 'VERACODE-HMAC-SHA-256';
const REQUEST_VERSION = 'vcode_request_version_1';
const NONCE_SIZE = 16;

function normalizeHexKey(apiKey) {
  const normalized = (apiKey || '').trim();
  if (!/^[0-9a-fA-F]+$/.test(normalized)) {
    throw new Error('Veracode API key must be a hexadecimal string for HMAC signing.');
  }
  return normalized.toLowerCase();
}

function computeHashHex(message, keyHex) {
  return crypto
    .createHmac('sha256', Buffer.from(keyHex, 'hex'))
    .update(message, 'utf8')
    .digest('hex');
}

function calculateDataSignature(apiKeyHex, nonceBytes, dateStamp, data) {
  const kNonce = computeHashHex(nonceBytes, apiKeyHex);
  const kDate = computeHashHex(dateStamp, kNonce);
  const kSig = computeHashHex(REQUEST_VERSION, kDate);
  return computeHashHex(data, kSig);
}

function newNonce() {
  return crypto.randomBytes(NONCE_SIZE).toString('hex').toUpperCase();
}

function toHexBinary(input) {
  return Buffer.from(input, 'utf8').toString('hex');
}

function calculateAuthorizationHeader({ id, key, host, url, method }) {
  const normalizedKey = normalizeHexKey(key);
  const timestamp = Date.now().toString();
  const nonce = newNonce();
  const data = `id=${id}&host=${host}&url=${url}&method=${(method || 'GET').toUpperCase()}`;
  const signature = calculateDataSignature(normalizedKey, nonce, timestamp, data);
  const authParams = `id=${id},ts=${timestamp},nonce=${toHexBinary(nonce)},sig=${signature}`;
  return `${AUTHORIZATION_SCHEME} ${authParams}`;
}

module.exports = {
  calculateAuthorizationHeader,
};
