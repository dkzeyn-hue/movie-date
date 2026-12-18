'use strict';

/**
 * Computes the expected playback position (in seconds) at `nowMs` based on
 * the authoritative server playback state.
 */
function computeExpectedPosition(state, nowMs = Date.now()) {
  if (!state) return 0;
  const basePos = Math.max(0, Number(state.position ?? state.media_position) || 0);
  const isPlaying = Boolean(state.isPlaying ?? state.media_is_playing);
  const rate = Number(state.playbackRate ?? state.media_playback_rate) || 1;
  const updatedAt = Number(state.updatedAt ?? state.media_updated_at) || nowMs;

  if (!isPlaying) return basePos;
  const elapsedSec = Math.max(0, (nowMs - updatedAt) / 1000);
  return basePos + elapsedSec * rate;
}

/**
 * Normalizes a room DB row into a client-safe playback state object.
 */
function serializePlaybackState(room, nowMs = Date.now()) {
  if (!room) return null;
  const rawState = {
    mediaType: room.media_type || null,
    mediaId: room.media_id || null,
    title: room.media_title || null,
    position: Math.max(0, Number(room.media_position) || 0),
    isPlaying: Boolean(room.media_is_playing),
    playbackRate: Number(room.media_playback_rate) || 1,
    updatedAt: Number(room.media_updated_at) || nowMs,
    version: Number(room.state_version) || 1,
    serverNow: nowMs,
  };
  rawState.expectedPosition = computeExpectedPosition(rawState, nowMs);
  return rawState;
}

/**
 * Decides whether a client should perform a corrective seek based on drift.
 * Avoids micro-seeking jitter (default tolerance 1.5s).
 */
function shouldCorrectDrift(clientPosition, expectedPosition, toleranceSec = 1.5) {
  const diff = Math.abs(Number(clientPosition) - Number(expectedPosition));
  return Number.isFinite(diff) && diff > toleranceSec;
}

/**
 * Applies a host playback action to the current state and increments version.
 */
function applyPlaybackAction(currentRoom, action, payload = {}, nowMs = Date.now()) {
  const currentExpected = computeExpectedPosition(currentRoom, nowMs);
  const currentVersion = Number(currentRoom.state_version) || 1;
  let mediaType = currentRoom.media_type || null;
  let mediaId = currentRoom.media_id || null;
  let mediaTitle = currentRoom.media_title || null;
  let position = currentExpected;
  let isPlaying = Boolean(currentRoom.media_is_playing);
  let playbackRate = Number(currentRoom.media_playback_rate) || 1;

  switch (action) {
    case 'select':
      mediaType = payload.mediaType || null;
      mediaId = payload.mediaId || null;
      mediaTitle = payload.title || null;
      position = 0;
      isPlaying = Boolean(payload.autoPlay);
      playbackRate = 1;
      break;
    case 'clear':
      mediaType = null;
      mediaId = null;
      mediaTitle = null;
      position = 0;
      isPlaying = false;
      playbackRate = 1;
      break;
    case 'play':
      if (typeof payload.position === 'number' && Number.isFinite(payload.position)) {
        position = Math.max(0, payload.position);
      }
      isPlaying = true;
      break;
    case 'pause':
      if (typeof payload.position === 'number' && Number.isFinite(payload.position)) {
        position = Math.max(0, payload.position);
      }
      isPlaying = false;
      break;
    case 'seek':
      if (typeof payload.position === 'number' && Number.isFinite(payload.position)) {
        position = Math.max(0, payload.position);
      }
      break;
    case 'rate':
      if (
        typeof payload.playbackRate === 'number' &&
        Number.isFinite(payload.playbackRate) &&
        payload.playbackRate >= 0.5 &&
        payload.playbackRate <= 2
      ) {
        playbackRate = payload.playbackRate;
      }
      break;
    default:
      throw new Error(`Unsupported playback action: ${action}`);
  }

  return {
    media_type: mediaType,
    media_id: mediaId,
    media_title: mediaTitle,
    media_position: position,
    media_is_playing: isPlaying ? 1 : 0,
    media_playback_rate: playbackRate,
    media_updated_at: nowMs,
    state_version: currentVersion + 1,
  };
}

module.exports = {
  computeExpectedPosition,
  serializePlaybackState,
  shouldCorrectDrift,
  applyPlaybackAction,
};
