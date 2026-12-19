'use strict';

const config = require('../config');
const logger = require('../logger');
const { verifySocketSession } = require('../security/auth');
const { parseYouTubeVideoId, sanitizeText } = require('../security/validate');
const {
  getRoomByCode,
  getRoomById,
  getMember,
  listMembers,
  setMemberOnline,
  markHostDisconnected,
  clearHostDisconnected,
  transferHost,
  updatePlayback,
  addChatMessage,
  listChatMessages,
  listUploads,
  getUploadById,
  serializeRoom,
} = require('../services/roomService');
const { serializePlaybackState } = require('../services/syncEngine');
const { getYouTubeVideoInfo } = require('../services/youtube');

// Tracks pending host-disconnect grace timers by roomId
const hostGraceTimers = new Map();
// Simple per-socket chat rate limiter: socketId -> timestamps[]
const chatRateBuckets = new Map();

function canSendChat(socketId) {
  const now = Date.now();
  const windowMs = 10_000;
  const maxMsgs = 8;
  const bucket = (chatRateBuckets.get(socketId) || []).filter((t) => now - t < windowMs);
  if (bucket.length >= maxMsgs) return false;
  bucket.push(now);
  chatRateBuckets.set(socketId, bucket);
  return true;
}

function clearGraceTimer(roomId) {
  const existing = hostGraceTimers.get(roomId);
  if (existing) {
    clearTimeout(existing);
    hostGraceTimers.delete(roomId);
  }
}

function registerSocketHandlers(io) {
  // Authenticate every Socket.IO connection via signed guest token
  io.use((socket, next) => {
    const auth = verifySocketSession(socket.handshake);
    if (!auth) {
      return next(new Error('Invalid or missing session token.'));
    }
    socket.data.sessionId = auth.sessionId;
    next();
  });

  io.on('connection', (socket) => {
    const sessionId = socket.data.sessionId;

    socket.on('room:join', async (payload = {}, ack) => {
      try {
        const room = await getRoomByCode(payload.code);
        if (!room || room.status !== 'ACTIVE') {
          if (ack) ack({ ok: false, error: 'Room not found or has been closed.' });
          return;
        }

        const member = await getMember(room.id, sessionId);
        if (!member) {
          if (ack) ack({ ok: false, error: 'Please join the room first using its code or invite link.' });
          return;
        }

        // Leave any previous room this socket belonged to
        if (socket.data.roomId && socket.data.roomId !== room.id) {
          socket.leave(socket.data.roomId);
        }

        socket.data.roomId = room.id;
        socket.join(room.id);

        const wasOnline = Boolean(member.is_online);
        await setMemberOnline(room.id, sessionId, true);

        // If host reconnected within grace period, cancel transfer timer
        if (room.host_session_id === sessionId) {
          clearGraceTimer(room.id);
          await clearHostDisconnected(room.id);
        }

        const [members, messages, uploads, freshRoom] = await Promise.all([
          listMembers(room.id),
          listChatMessages(room.id, 100),
          listUploads(room.id),
          getRoomById(room.id),
        ]);

        const playback = serializePlaybackState(freshRoom);

        // Broadcast updated member list
        io.to(room.id).emit('room:members', { members });

        // System message on new online presence
        if (!wasOnline) {
          const sysMsg = await addChatMessage({
            roomId: room.id,
            sessionId: null,
            displayName: 'System',
            type: 'system',
            content: `${member.display_name} joined the room.`,
          });
          if (sysMsg) io.to(room.id).emit('chat:message', sysMsg);
        }

        if (ack) {
          ack({
            ok: true,
            room: serializeRoom(freshRoom, members.filter((m) => m.isOnline).length),
            role: member.role,
            members,
            messages,
            uploads,
            playback,
            serverNow: Date.now(),
          });
        }
      } catch (err) {
        logger.error('Socket room:join error', { error: err.message });
        if (ack) ack({ ok: false, error: 'Failed to connect to room.' });
      }
    });

    // Live chat messaging
    socket.on('chat:send', async (payload = {}, ack) => {
      try {
        const roomId = socket.data.roomId;
        if (!roomId) {
          if (ack) ack({ ok: false, error: 'Not in a room.' });
          return;
        }
        if (!canSendChat(socket.id)) {
          if (ack) ack({ ok: false, error: 'Slow down — sending messages too fast.' });
          return;
        }

        const room = await getRoomById(roomId);
        if (!room || room.status !== 'ACTIVE') {
          if (ack) ack({ ok: false, error: 'Room is closed.' });
          return;
        }

        const member = await getMember(roomId, sessionId);
        if (!member) {
          if (ack) ack({ ok: false, error: 'Not a member of this room.' });
          return;
        }

        const msg = await addChatMessage({
          roomId,
          sessionId,
          displayName: member.display_name,
          avatarUrl: member.avatar_url,
          type: 'user',
          content: payload.content,
        });

        if (!msg) {
          if (ack) ack({ ok: false, error: 'Message cannot be empty.' });
          return;
        }

        io.to(roomId).emit('chat:message', msg);
        if (ack) ack({ ok: true, message: msg });
      } catch (err) {
        logger.error('Socket chat:send error', { error: err.message });
        if (ack) ack({ ok: false, error: 'Could not send message.' });
      }
    });

    // Authoritative clock sync request (for low-latency drift correction)
    socket.on('sync:ping', (ack) => {
      if (ack) ack({ serverNow: Date.now() });
    });

    // Pull latest playback state (late join / recovery / unmute tap)
    socket.on('playback:request', async (ack) => {
      try {
        const roomId = socket.data.roomId;
        if (!roomId) return;
        const room = await getRoomById(roomId);
        if (!room || room.status !== 'ACTIVE') return;
        const member = await getMember(roomId, sessionId);
        if (!member) return;
        const state = serializePlaybackState(room);
        if (ack) ack({ ok: true, playback: state });
        else socket.emit('playback:state', state);
      } catch (err) {
        logger.error('Socket playback:request error', { error: err.message });
      }
    });

    // WebRTC signaling relay for voice chat
    socket.on('webrtc:signal', ({ targetSessionId, signal }) => {
      const roomId = socket.data.roomId;
      if (!roomId || !targetSessionId || !signal) return;
      io.in(roomId).fetchSockets().then((sockets) => {
        for (const s of sockets) {
          if (s.data && s.data.sessionId === targetSessionId) {
            s.emit('webrtc:signal', {
              fromSessionId: sessionId,
              signal,
            });
            break;
          }
        }
      }).catch(() => {});
    });

    // Host-only playback control actions
    socket.on('playback:control', async (payload = {}, ack) => {
      try {
        const roomId = socket.data.roomId;
        if (!roomId) {
          if (ack) ack({ ok: false, error: 'Not in a room.' });
          return;
        }
        const room = await getRoomById(roomId);
        if (!room || room.status !== 'ACTIVE') {
          if (ack) ack({ ok: false, error: 'Room is closed.' });
          return;
        }
        if (room.host_session_id !== sessionId) {
          if (ack) ack({ ok: false, error: 'Only the host can control playback.' });
          return;
        }

        const action = String(payload.action || '');
        const allowedActions = new Set(['play', 'pause', 'seek', 'select', 'clear', 'rate']);
        if (!allowedActions.has(action)) {
          if (ack) ack({ ok: false, error: 'Invalid playback action.' });
          return;
        }

        let actionData = {
          position: typeof payload.position === 'number' ? payload.position : undefined,
          playbackRate: typeof payload.playbackRate === 'number' ? payload.playbackRate : undefined,
          autoPlay: Boolean(payload.autoPlay),
        };

        if (action === 'select') {
          const mediaType = payload.mediaType;
          if (mediaType === 'youtube') {
            const videoId = parseYouTubeVideoId(payload.mediaId);
            if (!videoId) {
              if (ack) ack({ ok: false, error: 'Invalid YouTube video ID or URL.' });
              return;
            }
            const info = await getYouTubeVideoInfo(videoId);
            actionData.mediaType = 'youtube';
            actionData.mediaId = videoId;
            actionData.title = sanitizeText(payload.title || (info && info.title) || `YouTube Video`, 120);
          } else if (mediaType === 'upload') {
            const upload = await getUploadById(roomId, String(payload.mediaId || ''));
            if (!upload) {
              if (ack) ack({ ok: false, error: 'Uploaded video not found in this room.' });
              return;
            }
            actionData.mediaType = 'upload';
            actionData.mediaId = upload.id;
            actionData.title = sanitizeText(upload.display_name, 120);
          } else {
            if (ack) ack({ ok: false, error: 'Unsupported media type.' });
            return;
          }
        }

        const nextState = await updatePlayback(roomId, action, actionData);
        if (nextState) {
          io.to(roomId).emit('playback:state', nextState);
          if (ack) ack({ ok: true, playback: nextState });
        }
      } catch (err) {
        logger.error('Socket playback:control error', { error: err.message });
        if (ack) ack({ ok: false, error: 'Playback update failed.' });
      }
    });

    // Clean voluntary leave
    socket.on('room:leave', async (ack) => {
      try {
        await handleDisconnect(socket, io, true);
        if (ack) ack({ ok: true });
      } catch {
        if (ack) ack({ ok: false });
      }
    });

    socket.on('disconnect', () => {
      chatRateBuckets.delete(socket.id);
      handleDisconnect(socket, io, false).catch((err) => {
        logger.error('Socket disconnect cleanup error', { error: err.message });
      });
    });
  });
}

async function handleDisconnect(socket, io, explicitLeave) {
  const roomId = socket.data.roomId;
  const sessionId = socket.data.sessionId;
  if (!roomId || !sessionId) return;

  socket.leave(roomId);
  socket.data.roomId = null;

  // Check if this user still has another open socket/tab in the same room
  const remainingSockets = await io.in(roomId).fetchSockets();
  const stillConnected = remainingSockets.some((s) => s.data && s.data.sessionId === sessionId);
  if (stillConnected) return;

  const room = await getRoomById(roomId);
  if (!room || room.status !== 'ACTIVE') return;

  const member = await getMember(roomId, sessionId);
  if (!member) return;

  await setMemberOnline(roomId, sessionId, false);
  const members = await listMembers(roomId);
  io.to(roomId).emit('room:members', { members });

  const sysMsg = await addChatMessage({
    roomId,
    sessionId: null,
    displayName: 'System',
    type: 'system',
    content: explicitLeave
      ? `${member.display_name} left the room.`
      : `${member.display_name} disconnected.`,
  });
  if (sysMsg) io.to(roomId).emit('chat:message', sysMsg);

  // If the host disconnected, wait the configured grace period then safely transfer host
  if (room.host_session_id === sessionId) {
    await markHostDisconnected(roomId, Date.now());
    clearGraceTimer(roomId);

    const graceMs = config.hostDisconnectGraceSeconds * 1000;
    const timer = setTimeout(async () => {
      hostGraceTimers.delete(roomId);
      try {
        const freshRoom = await getRoomById(roomId);
        if (!freshRoom || freshRoom.status !== 'ACTIVE') return;
        if (freshRoom.host_session_id !== sessionId) return;

        const hostMember = await getMember(roomId, sessionId);
        if (hostMember && hostMember.is_online) return;

        const newHost = await transferHost(roomId);
        if (newHost) {
          const updatedMembers = await listMembers(roomId);
          io.to(roomId).emit('room:members', { members: updatedMembers });
          io.to(roomId).emit('room:host_changed', {
            hostSessionId: newHost.sessionId,
            hostDisplayName: newHost.displayName,
          });
          const transferMsg = await addChatMessage({
            roomId,
            sessionId: null,
            displayName: 'System',
            type: 'system',
            content: `${newHost.displayName} is now the host.`,
          });
          if (transferMsg) io.to(roomId).emit('chat:message', transferMsg);
        }
      } catch (err) {
        logger.error('Host grace period transfer failed', { roomId, error: err.message });
      }
    }, graceMs);
    if (timer.unref) timer.unref();
    hostGraceTimers.set(roomId, timer);
  }
}

module.exports = {
  registerSocketHandlers,
  clearGraceTimer,
};
