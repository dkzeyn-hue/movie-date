'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseYouTubeVideoId,
  detectVideoSignature,
  detectImageSignature,
  sanitizeText,
  sanitizeDisplayFilename,
  isPathInside,
} = require('../../src/security/validate');

test('parseYouTubeVideoId accepts valid watch, youtu.be, shorts, embed, and bare IDs', () => {
  assert.equal(parseYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ?t=42'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeVideoId('https://youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeVideoId('https://www.youtube.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeVideoId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
});

test('parseYouTubeVideoId rejects unrelated or malformed URLs', () => {
  assert.equal(parseYouTubeVideoId('https://vimeo.com/123456789'), null);
  assert.equal(parseYouTubeVideoId('javascript:alert(1)'), null);
  assert.equal(parseYouTubeVideoId('not-a-valid-id'), null);
  assert.equal(parseYouTubeVideoId('https://youtube.com/watch?v=short'), null);
});

test('detectVideoSignature recognizes MP4, MOV, and WebM magic bytes', () => {
  const mp4 = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const mov = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20]);
  const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]);
  const exe = Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00');

  assert.equal(detectVideoSignature(mp4), 'mp4');
  assert.equal(detectVideoSignature(mov), 'mov');
  assert.equal(detectVideoSignature(webm), 'webm');
  assert.equal(detectVideoSignature(exe), null);
});

test('detectImageSignature recognizes PNG, JPEG, GIF, WebP and rejects scripts', () => {
  assert.equal(detectImageSignature(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0])), 'png');
  assert.equal(detectImageSignature(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'jpeg');
  assert.equal(detectImageSignature(Buffer.from('GIF89a\x00\x00\x00\x00\x00\x00')), 'gif');
  assert.equal(detectImageSignature(Buffer.from('RIFF\x00\x00\x00\x00WEBP')), 'webp');
  assert.equal(detectImageSignature(Buffer.from('<script>alert(1)</script>')), null);
});

test('isPathInside blocks path traversal attempts', () => {
  assert.equal(isPathInside('/tmp/uploads', '/tmp/uploads/rooms/r1/file.mp4'), true);
  assert.equal(isPathInside('/tmp/uploads', '/tmp/uploads/../../etc/passwd'), false);
  assert.equal(isPathInside('/tmp/uploads', '/tmp/uploads'), false);
});

test('sanitizeText and sanitizeDisplayFilename strip unsafe characters', () => {
  assert.equal(sanitizeText('  Movie\x00  Night  ', 20), 'Movie Night');
  assert.equal(sanitizeDisplayFilename('../../evil<script>.mp4'), 'evil_script_.mp4');
});
