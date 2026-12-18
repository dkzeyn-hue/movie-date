'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  computeExpectedPosition,
  shouldCorrectDrift,
  applyPlaybackAction,
  serializePlaybackState,
} = require('../../src/services/syncEngine');

test('computeExpectedPosition projects forward when playing and stays fixed when paused', () => {
  const paused = computeExpectedPosition(
    { position: 42, isPlaying: false, playbackRate: 1, updatedAt: 1000 },
    11000
  );
  assert.equal(paused, 42);

  const playing = computeExpectedPosition(
    { position: 42, isPlaying: true, playbackRate: 1, updatedAt: 1000 },
    11000
  );
  assert.equal(playing, 52);

  const fast = computeExpectedPosition(
    { position: 10, isPlaying: true, playbackRate: 1.5, updatedAt: 1000 },
    5000
  );
  assert.equal(fast, 16);
});

test('shouldCorrectDrift ignores tiny drift and corrects significant drift', () => {
  assert.equal(shouldCorrectDrift(10.4, 11.0, 1.5), false);
  assert.equal(shouldCorrectDrift(10.0, 12.2, 1.5), true);
});

test('applyPlaybackAction updates state version and resets position on media select', () => {
  const baseRoom = {
    media_type: 'youtube',
    media_id: 'dQw4w9WgXcQ',
    media_title: 'Old',
    media_position: 100,
    media_is_playing: 1,
    media_playback_rate: 1,
    media_updated_at: 1000,
    state_version: 3,
  };

  const paused = applyPlaybackAction(baseRoom, 'pause', { position: 105 }, 6000);
  assert.equal(paused.media_is_playing, 0);
  assert.equal(paused.media_position, 105);
  assert.equal(paused.state_version, 4);

  const selected = applyPlaybackAction(
    baseRoom,
    'select',
    { mediaType: 'upload', mediaId: 'u1', title: 'New Movie', autoPlay: false },
    7000
  );
  assert.equal(selected.media_type, 'upload');
  assert.equal(selected.media_id, 'u1');
  assert.equal(selected.media_position, 0);
  assert.equal(selected.media_is_playing, 0);
  assert.equal(selected.state_version, 4);

  const serialized = serializePlaybackState(selected, 7000);
  assert.equal(serialized.expectedPosition, 0);
});
