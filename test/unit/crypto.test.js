'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  generateRoomCode,
  formatRoomCode,
  normalizeRoomCode,
  generateObjectKey,
  hashPassword,
  verifyPassword,
  signToken,
  verifySignedToken,
} = require('../../src/security/crypto');

test('generateRoomCode creates 8-char human-readable unambiguous codes', () => {
  const code = generateRoomCode(8);
  assert.equal(code.length, 8);
  assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
  assert.equal(formatRoomCode(code), `${code.slice(0, 4)}-${code.slice(4)}`);
  assert.equal(normalizeRoomCode(` ${code.slice(0, 4).toLowerCase()}-${code.slice(4).toLowerCase()} `), code);
});

test('generateObjectKey scopes uploads strictly to roomId and ignores user filenames', () => {
  const keyA = generateObjectKey('room123', '.mp4');
  const keyB = generateObjectKey('room123', '.mp4');
  assert.ok(keyA.startsWith('rooms/room123/'));
  assert.ok(keyA.endsWith('.mp4'));
  assert.notEqual(keyA, keyB);
});

test('hashPassword and verifyPassword use salted scrypt and reject wrong passwords', () => {
  const hash = hashPassword('MySecretPass!42');
  assert.ok(hash.startsWith('scrypt:'));
  assert.equal(verifyPassword('MySecretPass!42', hash), true);
  assert.equal(verifyPassword('WrongPass', hash), false);
  assert.equal(verifyPassword('', hash), false);
});

test('signToken and verifySignedToken validate integrity and reject tampering', () => {
  const secret = 'test-secret-value-1234567890';
  const token = signToken({ sid: 'abc123', iat: 1000 }, secret);
  const payload = verifySignedToken(token, secret);
  assert.deepEqual(payload, { sid: 'abc123', iat: 1000 });

  assert.equal(verifySignedToken(`${token}x`, secret), null);
  assert.equal(verifySignedToken(token, 'other-secret'), null);
  assert.equal(verifySignedToken('malformed', secret), null);
});
