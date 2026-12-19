/* ============================================================
   MOVIE DATE — Main Application Controller
   ============================================================ */
(function () {
  'use strict';

  const api = window.MovieDateApi;

  const state = {
    config: null,
    sessionId: null,
    displayName: loadLocal('md_display_name', ''),
    avatarUrl: loadLocal('md_avatar_url', null),
    room: null,
    role: 'guest',
    members: [],
    uploads: [],
    socket: null,
    userScrolledUp: false,
    inviteUrl: '',
  };

  // DOM helper
  const $ = (id) => document.getElementById(id);

  function loadLocal(key, fallback) {
    try {
      const val = localStorage.getItem(key);
      return val !== null ? val : fallback;
    } catch {
      return fallback;
    }
  }

  function saveLocal(key, val) {
    try {
      if (val === null || val === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, val);
    } catch {}
  }

  function toast(message, type = 'info') {
    const container = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3600);
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let val = bytes;
    let i = 0;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i += 1;
    }
    return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function formatTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function getInitial(name) {
    return (String(name || '?').trim()[0] || '?').toUpperCase();
  }

  function createAvatarEl(name, url, sizeClass = 'avatar-sm') {
    if (url) {
      const img = document.createElement('img');
      img.className = `avatar-circle ${sizeClass}`;
      img.src = url;
      img.alt = name || 'Member';
      img.onerror = () => {
        const fb = document.createElement('span');
        fb.className = `avatar-circle ${sizeClass}`;
        fb.textContent = getInitial(name);
        img.replaceWith(fb);
      };
      return img;
    }
    const span = document.createElement('span');
    span.className = `avatar-circle ${sizeClass}`;
    span.textContent = getInitial(name);
    return span;
  }

  function updateHomeAvatar() {
    const fallback = $('home-avatar-fallback');
    const img = $('home-avatar-img');
    fallback.textContent = getInitial(state.displayName || '?');
    if (state.avatarUrl) {
      img.src = state.avatarUrl;
      img.classList.remove('hidden');
      fallback.classList.add('hidden');
    } else {
      img.classList.add('hidden');
      fallback.classList.remove('hidden');
    }
  }

  function showHomeError(msg) {
    const el = $('home-error');
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
    } else {
      el.textContent = msg;
      el.classList.remove('hidden');
    }
  }

  function applyRoleVisibility() {
    const isHost = state.role === 'host';
    document.querySelectorAll('.host-only').forEach((el) => el.classList.toggle('hidden', !isHost));
    document.querySelectorAll('.guest-only').forEach((el) => el.classList.toggle('hidden', isHost));
    player.setHost(isHost);
  }

  function setConnectionStatus(kind, label) {
    const badge = $('conn-badge');
    badge.className = `status-pill status-${kind}`;
    badge.textContent = label;
  }

  // Player setup
  const player = new window.SyncPlayer({
    elements: {
      empty: $('player-empty'),
      autoplay: $('autoplay-prompt'),
      error: $('player-error'),
      errorTitle: $('player-error-title'),
      errorMsg: $('player-error-msg'),
      buffering: $('buffering-badge'),
      ytWrap: $('yt-player-wrap'),
      html5Wrap: $('html5-player'),
      html5: $('html5-player'),
      title: $('current-video-title'),
    },
    onHostAction: (action, payload) => {
      emitPlaybackControl(action, payload);
    },
    onStatusChange: ({ label, isPlaying, hasMedia }) => {
      $('sync-status-label').textContent = label;
      const playBtn = $('btn-play-pause');
      playBtn.disabled = !hasMedia;
      playBtn.textContent = isPlaying ? 'Pause' : 'Play';
    },
  });

  function emitPlaybackControl(action, payload = {}) {
    if (!state.socket || state.role !== 'host') return;
    state.socket.emit('playback:control', { action, ...payload }, (ack) => {
      if (ack && !ack.ok) {
        toast(ack.error || 'Playback update failed.', 'error');
      }
    });
  }

  // ============================================================
  // CHAT & MEMBERS RENDERING (STRICTLY SAFE TEXT NODES — NO HTML)
  // ============================================================
  function appendChatMessage(msg) {
    const list = $('chat-messages');
    const empty = $('chat-empty');
    if (empty) empty.remove();

    const row = document.createElement('div');
    if (msg.type === 'system') {
      row.className = 'chat-system';
      row.textContent = msg.content;
    } else {
      row.className = 'chat-msg';
      row.appendChild(createAvatarEl(msg.displayName, msg.avatarUrl, 'avatar-sm'));

      const body = document.createElement('div');
      body.className = 'chat-msg-body';

      const head = document.createElement('div');
      head.className = 'chat-msg-head';

      const author = document.createElement('span');
      author.className = 'chat-author';
      author.textContent = msg.displayName || 'Guest';

      const time = document.createElement('span');
      time.className = 'chat-time';
      time.textContent = formatTime(msg.createdAt);

      head.appendChild(author);
      head.appendChild(time);

      const text = document.createElement('p');
      text.className = 'chat-text';
      text.textContent = msg.content;

      body.appendChild(head);
      body.appendChild(text);
      row.appendChild(body);
    }

    list.appendChild(row);

    if (!state.userScrolledUp) {
      list.scrollTop = list.scrollHeight;
      $('btn-scroll-bottom').classList.add('hidden');
    } else {
      $('btn-scroll-bottom').classList.remove('hidden');
    }
  }

  function renderChatMessages(messages) {
    const list = $('chat-messages');
    list.innerHTML = '';
    if (!messages || messages.length === 0) {
      const empty = document.createElement('div');
      empty.id = 'chat-empty';
      empty.className = 'chat-empty';
      empty.textContent = 'Say hello to start the watch party.';
      list.appendChild(empty);
      return;
    }
    state.userScrolledUp = false;
    messages.forEach(appendChatMessage);
    list.scrollTop = list.scrollHeight;
  }

  function renderMembers(members) {
    state.members = members || [];
    const onlineCount = state.members.filter((m) => m.isOnline).length;
    $('online-count').textContent = String(onlineCount);
    $('members-count-tab').textContent = String(state.members.length);

    const ul = $('members-list');
    ul.innerHTML = '';

    for (const m of state.members) {
      const li = document.createElement('li');
      li.className = 'member-item';

      const info = document.createElement('div');
      info.className = 'member-info';

      const dot = document.createElement('span');
      dot.className = `presence-dot ${m.isOnline ? 'online' : ''}`;
      dot.title = m.isOnline ? 'Online' : 'Offline';

      const textWrap = document.createElement('div');
      const name = document.createElement('div');
      name.className = 'member-name';
      name.textContent = m.displayName + (m.sessionId === state.sessionId ? ' (You)' : '');

      const role = document.createElement('div');
      role.className = 'member-role';
      role.textContent = m.role === 'host' ? 'Host' : 'Guest';

      textWrap.appendChild(name);
      textWrap.appendChild(role);

      info.appendChild(dot);
      info.appendChild(createAvatarEl(m.displayName, m.avatarUrl, 'avatar-sm'));
      info.appendChild(textWrap);
      li.appendChild(info);

      if (state.role === 'host' && m.sessionId !== state.sessionId) {
        const kickBtn = document.createElement('button');
        kickBtn.type = 'button';
        kickBtn.className = 'btn btn-danger btn-sm';
        kickBtn.textContent = 'Remove';
        kickBtn.onclick = async () => {
          try {
            const res = await api.removeMember(state.room.rawCode, m.sessionId);
            renderMembers(res.members);
            toast(`Removed ${m.displayName}.`, 'info');
          } catch (err) {
            toast(err.message, 'error');
          }
        };
        li.appendChild(kickBtn);
      }

      ul.appendChild(li);
    }
  }

  function renderUploads(uploads) {
    state.uploads = uploads || [];
    const ul = $('uploads-list');
    ul.innerHTML = '';

    if (state.uploads.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty-hint';
      li.textContent = 'No videos uploaded yet.';
      ul.appendChild(li);
      return;
    }

    for (const u of state.uploads) {
      const li = document.createElement('li');
      li.className = 'upload-item';

      const info = document.createElement('div');
      info.className = 'upload-item-info';

      const name = document.createElement('div');
      name.className = 'upload-item-name';
      name.textContent = u.displayName;

      const size = document.createElement('div');
      size.className = 'upload-item-size';
      size.textContent = `${formatBytes(u.sizeBytes)} · ${u.mimeType.replace('video/', '').toUpperCase()}`;

      info.appendChild(name);
      info.appendChild(size);

      const actions = document.createElement('div');
      actions.className = 'upload-item-actions';

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'btn btn-primary btn-sm';
      playBtn.textContent = 'Play';
      playBtn.onclick = () => {
        emitPlaybackControl('select', {
          mediaType: 'upload',
          mediaId: u.id,
          title: u.displayName,
          autoPlay: false,
        });
        closeModal('modal-media');
      };

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger btn-sm';
      delBtn.textContent = 'Delete';
      delBtn.onclick = async () => {
        try {
          const res = await api.deleteUpload(state.room.rawCode, u.id);
          renderUploads(res.uploads);
          toast('Video deleted.', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      };

      actions.appendChild(playBtn);
      actions.appendChild(delBtn);

      li.appendChild(info);
      li.appendChild(actions);
      ul.appendChild(li);
    }
  }

  // ============================================================
  // SOCKET.IO CONNECTION
  // ============================================================
  function connectSocket(roomCode) {
    if (state.socket) {
      state.socket.disconnect();
      state.socket = null;
    }

    setConnectionStatus('connecting', 'Connecting');
    const socket = window.io({
      auth: { sessionToken: api.getSessionToken() },
      transports: ['websocket', 'polling'],
      reconnectionAttempts: 15,
    });
    state.socket = socket;

    socket.on('connect', () => {
      socket.emit('room:join', { code: roomCode }, (ack) => {
        if (!ack || !ack.ok) {
          setConnectionStatus('disconnected', 'Disconnected');
          toast((ack && ack.error) || 'Could not join room session.', 'error');
          return;
        }
        setConnectionStatus('connected', 'Live');
        state.room = ack.room;
        state.role = ack.role;
        $('room-title').textContent = ack.room.name;
        $('room-code-display').textContent = ack.room.code;
        player.setRoomContext(ack.room.rawCode, ack.role === 'host');
        player.setClockOffset(ack.serverNow);
        applyRoleVisibility();
        renderMembers(ack.members);
        renderChatMessages(ack.messages);
        renderUploads(ack.uploads);
        if (ack.playback) {
          player.applyServerState(ack.playback, { forceSeek: true });
        }
      });

      // Quick clock sync ping
      const t0 = Date.now();
      socket.emit('sync:ping', (res) => {
        if (res && res.serverNow) {
          const rtt = Date.now() - t0;
          player.setClockOffset(res.serverNow + rtt / 2);
        }
      });
    });

    socket.on('disconnect', () => {
      setConnectionStatus('disconnected', 'Reconnecting');
    });

    socket.on('connect_error', () => {
      setConnectionStatus('disconnected', 'Offline');
    });

    socket.on('chat:message', (msg) => appendChatMessage(msg));
    socket.on('room:members', ({ members }) => renderMembers(members));
    socket.on('room:uploads', ({ uploads }) => renderUploads(uploads));
    socket.on('queue:updated', ({ queue }) => renderQueue(queue));
    socket.on('room:updated', ({ room }) => {
      if (room) {
        state.room = room;
        $('room-title').textContent = room.name;
      }
    });
    socket.on('room:host_changed', ({ hostSessionId, hostDisplayName }) => {
      state.role = hostSessionId === state.sessionId ? 'host' : 'guest';
      if (state.room) state.room.hostSessionId = hostSessionId;
      applyRoleVisibility();
      toast(`${hostDisplayName} is now the host.`, 'info');
    });
    socket.on('playback:state', (playback) => {
      player.applyServerState(playback);
    });
    socket.on('room:kicked', ({ message }) => {
      toast(message || 'You were removed from the room.', 'error');
      exitRoomToHome();
    });
    socket.on('room:closing', ({ message }) => {
      showCleanupOverlay('Room Closed', message || 'The host deleted this room.', true);
    });
    socket.on('webrtc:signal', ({ fromSessionId, signal }) => handleWebRtcSignal(fromSessionId, signal));
  }

  function enterRoomView(data) {
    state.room = data.room;
    state.role = data.role;
    state.inviteUrl = data.inviteUrl || `${location.origin}/?room=${encodeURIComponent(data.room.rawCode)}`;

    // Update browser URL cleanly without reload
    const nextUrl = `/?room=${encodeURIComponent(data.room.rawCode)}`;
    window.history.replaceState({}, '', nextUrl);

    $('home-view').classList.add('hidden');
    $('room-view').classList.remove('hidden');
    $('room-title').textContent = data.room.name;
    $('room-code-display').textContent = data.room.code;

    player.setRoomContext(data.room.rawCode, data.role === 'host');
    applyRoleVisibility();
    renderMembers(data.members || []);
    renderChatMessages(data.messages || []);
    renderUploads(data.uploads || []);
    api.getQueue(data.room.rawCode).then(res => renderQueue(res.queue)).catch(() => {});

    connectSocket(data.room.rawCode);
  }

  function exitRoomToHome() {
    if (state.socket) {
      state.socket.emit('room:leave', () => {});
      state.socket.disconnect();
      state.socket = null;
    }
    player.destroyActiveMedia();
    state.room = null;
    state.role = 'guest';
    window.history.replaceState({}, '', '/');
    $('cleanup-overlay').classList.add('hidden');
    $('room-view').classList.add('hidden');
    $('home-view').classList.remove('hidden');
  }

  function showCleanupOverlay(title, message, showDoneBtn) {
    $('cleanup-title').textContent = title;
    $('cleanup-message').textContent = message;
    $('btn-cleanup-home').classList.toggle('hidden', !showDoneBtn);
    $('cleanup-overlay').classList.remove('hidden');
  }

  function openModal(id) {
    $(id).classList.remove('hidden');
  }

  function closeModal(id) {
    $(id).classList.add('hidden');
  }

  // ============================================================
  // EVENT BINDINGS
  // ============================================================
  function bindEvents() {
    // Home display name
    $('display-name-input').addEventListener('input', (e) => {
      state.displayName = e.target.value;
      saveLocal('md_display_name', state.displayName);
      updateHomeAvatar();
    });

    // Optional avatar upload
    $('avatar-trigger').addEventListener('click', () => $('avatar-input').click());
    $('avatar-input').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const res = await api.uploadAvatar(file);
        state.avatarUrl = res.avatarUrl;
        saveLocal('md_avatar_url', res.avatarUrl);
        updateHomeAvatar();
        toast('Profile photo updated.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        e.target.value = '';
      }
    });

    // Home tabs
    $('tab-create').addEventListener('click', () => switchHomeTab('create'));
    $('tab-join').addEventListener('click', () => switchHomeTab('join'));

    // Create Room
    $('panel-create').addEventListener('submit', async (e) => {
      e.preventDefault();
      showHomeError('');
      const displayName = $('display-name-input').value.trim();
      if (!displayName) {
        showHomeError('Please enter a display name first.');
        $('display-name-input').focus();
        return;
      }
      const btn = $('btn-create-room');
      btn.disabled = true;
      btn.textContent = 'Creating…';
      try {
        const data = await api.createRoom({
          name: $('create-room-name').value.trim() || 'Movie Night',
          password: $('create-room-password').value,
          displayName,
          avatarUrl: state.avatarUrl,
        });
        enterRoomView(data);
      } catch (err) {
        showHomeError(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Create Room';
      }
    });

    // Join Room
    $('panel-join').addEventListener('submit', async (e) => {
      e.preventDefault();
      showHomeError('');
      const displayName = $('display-name-input').value.trim();
      if (!displayName) {
        showHomeError('Please enter a display name first.');
        $('display-name-input').focus();
        return;
      }
      const code = $('join-room-code').value.trim();
      if (!code) {
        showHomeError('Please enter a room code.');
        $('join-room-code').focus();
        return;
      }
      const btn = $('btn-join-room');
      btn.disabled = true;
      btn.textContent = 'Joining…';
      try {
        const data = await api.joinRoom(code, {
          password: $('join-room-password').value,
          displayName,
          avatarUrl: state.avatarUrl,
        });
        enterRoomView(data);
      } catch (err) {
        showHomeError(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Join Room';
      }
    });

    // Copy invite link
    $('btn-copy-code').addEventListener('click', async () => {
      if (!state.room) return;
      const url = state.inviteUrl || `${location.origin}/?room=${encodeURIComponent(state.room.rawCode)}`;
      try {
        await navigator.clipboard.writeText(url);
        toast(`Invite link copied (${state.room.code}).`, 'success');
      } catch {
        toast(`Room code: ${state.room.code}`, 'info');
      }
    });

    // Panel toggles
    $('btn-toggle-chat').addEventListener('click', () => {
      $('room-body').classList.toggle('chat-collapsed');
    });
    $('btn-close-panel').addEventListener('click', () => {
      $('room-body').classList.add('chat-collapsed');
    });
    $('btn-toggle-members-mobile').addEventListener('click', () => {
      $('room-body').classList.remove('chat-collapsed');
      switchSideTab('members');
    });
    $('tab-chat').addEventListener('click', () => switchSideTab('chat'));
    $('tab-queue').addEventListener('click', () => switchSideTab('queue'));
    $('tab-members').addEventListener('click', () => switchSideTab('members'));
    $('btn-voice-chat').addEventListener('click', toggleVoiceChat);

    // Leave room
    $('btn-leave-room').addEventListener('click', () => {
      if (state.role === 'host') {
        openModal('modal-settings');
        return;
      }
      exitRoomToHome();
    });

    // Tap to play after autoplay blocked
    $('btn-tap-to-play').addEventListener('click', () => player.resumeAfterUserTap());

    // Host playback controls
    $('btn-play-pause').addEventListener('click', () => {
      if (player.isPaused()) emitPlaybackControl('play', { position: player.getCurrentTime() });
      else emitPlaybackControl('pause', { position: player.getCurrentTime() });
    });
    $('btn-seek-back').addEventListener('click', () => {
      emitPlaybackControl('seek', { position: Math.max(0, player.getCurrentTime() - 10) });
    });
    $('btn-seek-fwd').addEventListener('click', () => {
      emitPlaybackControl('seek', { position: player.getCurrentTime() + 10 });
    });
    $('playback-rate').addEventListener('change', (e) => {
      emitPlaybackControl('rate', { playbackRate: Number(e.target.value) || 1 });
    });
    $('btn-resync-all').addEventListener('click', () => {
      emitPlaybackControl('seek', { position: player.getCurrentTime() });
      toast('Broadcast current playback position.', 'info');
    });
    $('btn-guest-resync').addEventListener('click', () => {
      if (!state.socket) return;
      state.socket.emit('playback:request', (res) => {
        if (res && res.playback) {
          player.applyServerState(res.playback, { forceSeek: true });
          toast('Re-synced with host.', 'success');
        }
      });
    });

    // Chat scroll tracking
    const chatList = $('chat-messages');
    chatList.addEventListener('scroll', () => {
      const distFromBottom = chatList.scrollHeight - chatList.scrollTop - chatList.clientHeight;
      state.userScrolledUp = distFromBottom > 60;
      if (!state.userScrolledUp) $('btn-scroll-bottom').classList.add('hidden');
    });
    $('btn-scroll-bottom').addEventListener('click', () => {
      chatList.scrollTop = chatList.scrollHeight;
      state.userScrolledUp = false;
      $('btn-scroll-bottom').classList.add('hidden');
    });

    // Emoji quick insert
    document.querySelectorAll('.emoji-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = $('chat-input');
        input.value += btn.dataset.emoji || '';
        input.focus();
      });
    });

    // Send chat message
    $('chat-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = $('chat-input');
      const content = input.value.trim();
      if (!content || !state.socket) return;
      state.socket.emit('chat:send', { content }, (ack) => {
        if (ack && !ack.ok) {
          toast(ack.error || 'Could not send message.', 'error');
          return;
        }
        input.value = '';
      });
    });

    // Modals close buttons
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });

    // Media picker triggers
    ['btn-media-picker', 'btn-empty-pick', 'btn-error-pick'].forEach((id) => {
      $(id).addEventListener('click', () => openModal('modal-media'));
    });
    $('media-tab-yt').addEventListener('click', () => switchMediaTab('yt'));
    $('media-tab-upload').addEventListener('click', () => switchMediaTab('upload'));

    // YouTube link load
    $('yt-link-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = $('yt-error');
      errEl.classList.add('hidden');
      const raw = $('yt-link-input').value.trim();
      if (!raw) return;
      try {
        const info = await api.resolveYouTube(raw);
        emitPlaybackControl('select', {
          mediaType: 'youtube',
          mediaId: info.videoId,
          title: info.title,
          autoPlay: false,
        });
        $('yt-link-input').value = '';
        closeModal('modal-media');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });

    $('btn-yt-queue').addEventListener('click', async () => {
      const errEl = $('yt-error');
      errEl.classList.add('hidden');
      const raw = $('yt-link-input').value.trim();
      if (!raw) return;
      try {
        const info = await api.resolveYouTube(raw);
        await api.addToQueue(state.room.rawCode, {
          mediaType: 'youtube',
          mediaId: info.videoId,
          title: info.title,
        });
        $('yt-link-input').value = '';
        toast('Added to queue!', 'success');
        closeModal('modal-media');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });

    // YouTube keyword search
    $('yt-search-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = $('yt-error');
      errEl.classList.add('hidden');
      const q = $('yt-search-input').value.trim();
      if (!q) return;
      try {
        const res = await api.searchYouTube(q);
        const notice = $('yt-search-notice');
        if (!res.configured) {
          notice.textContent = res.message;
          notice.classList.remove('hidden');
          return;
        }
        notice.classList.add('hidden');
        renderYtResults(res.items || []);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });

    // Video upload
    $('btn-select-video-file').addEventListener('click', () => $('video-file-input').click());
    $('video-file-input').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file || !state.room) return;
      const errEl = $('upload-error');
      errEl.classList.add('hidden');
      const wrap = $('upload-progress-wrap');
      const bar = $('upload-progress-bar');
      const pctEl = $('upload-progress-pct');
      const label = $('upload-progress-label');

      wrap.classList.remove('hidden');
      label.textContent = `Uploading ${file.name}…`;
      bar.style.width = '0%';
      pctEl.textContent = '0%';

      try {
        const res = await api.uploadVideoWithProgress(state.room.rawCode, file, (pct) => {
          bar.style.width = `${pct}%`;
          pctEl.textContent = `${pct}%`;
        });
        renderUploads(res.uploads || []);
        label.textContent = 'Upload complete!';
        toast('Video uploaded and ready to play.', 'success');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
        wrap.classList.add('hidden');
      } finally {
        e.target.value = '';
      }
    });

    // Settings modal
    $('btn-room-settings').addEventListener('click', () => {
      if (!state.room) return;
      $('settings-room-name').value = state.room.name;
      $('settings-new-password').value = '';
      $('settings-clear-password').checked = false;
      openModal('modal-settings');
    });

    $('settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.room) return;
      try {
        const res = await api.updateSettings(state.room.rawCode, {
          name: $('settings-room-name').value.trim(),
          password: $('settings-new-password').value,
          clearPassword: $('settings-clear-password').checked,
        });
        state.room = res.room;
        $('room-title').textContent = res.room.name;
        closeModal('modal-settings');
        toast('Room settings saved.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // Delete room & trigger durable cleanup
    $('btn-delete-room').addEventListener('click', async () => {
      if (!state.room) return;
      const confirmed = window.confirm(
        'Delete this room? Everyone will be disconnected and all uploaded videos, chat, and room data will be permanently deleted.'
      );
      if (!confirmed) return;

      closeModal('modal-settings');
      showCleanupOverlay('Deleting Room…', 'Removing room files from storage and clearing room data.', false);
      try {
        const res = await api.deleteRoom(state.room.rawCode);
        if (res.status === 'deleted') {
          showCleanupOverlay('Room Deleted', res.message || 'All room data and uploaded videos were deleted.', true);
        } else {
          showCleanupOverlay('Cleanup Pending', res.message || 'Storage deletion is retrying automatically in the background.', true);
        }
      } catch (err) {
        showCleanupOverlay('Cleanup Pending', err.message || 'Could not confirm deletion yet. Retrying automatically.', true);
      }
    });

    $('btn-cleanup-home').addEventListener('click', exitRoomToHome);
  }

  function switchHomeTab(tab) {
    const isCreate = tab === 'create';
    $('tab-create').classList.toggle('active', isCreate);
    $('tab-create').setAttribute('aria-selected', String(isCreate));
    $('tab-join').classList.toggle('active', !isCreate);
    $('tab-join').setAttribute('aria-selected', String(!isCreate));
    $('panel-create').classList.toggle('hidden', !isCreate);
    $('panel-join').classList.toggle('hidden', isCreate);
    showHomeError('');
  }

  function switchSideTab(tab) {
    const isChat = tab === 'chat';
    const isQueue = tab === 'queue';
    const isMembers = tab === 'members';

    $('tab-chat').classList.toggle('active', isChat);
    $('tab-chat').setAttribute('aria-selected', String(isChat));
    $('tab-queue').classList.toggle('active', isQueue);
    $('tab-queue').setAttribute('aria-selected', String(isQueue));
    $('tab-members').classList.toggle('active', isMembers);
    $('tab-members').setAttribute('aria-selected', String(isMembers));

    $('panel-chat').classList.toggle('hidden', !isChat);
    $('panel-queue').classList.toggle('hidden', !isQueue);
    $('panel-members').classList.toggle('hidden', !isMembers);
  }

  function initTheme() {
    const saved = loadLocal('movie_date_theme', 'dark');
    document.documentElement.setAttribute('data-theme', saved);
    const toggleTheme = () => {
      const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', current);
      saveLocal('movie_date_theme', current);
      toast(`Switched to ${current} mode.`, 'info');
    };
    const btnHome = $('btn-home-theme');
    const btnRoom = $('btn-room-theme');
    if (btnHome) btnHome.onclick = toggleTheme;
    if (btnRoom) btnRoom.onclick = toggleTheme;
  }

  let localAudioStream = null;
  const peerConnections = new Map();

  async function toggleVoiceChat() {
    const btn = $('btn-voice-chat');
    if (localAudioStream) {
      localAudioStream.getTracks().forEach((t) => t.stop());
      localAudioStream = null;
      for (const [, pc] of peerConnections.entries()) {
        pc.close();
      }
      peerConnections.clear();
      if (btn) btn.textContent = '🎙️ Voice: Off';
      toast('Voice chat disconnected.', 'info');
      return;
    }

    try {
      localAudioStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (btn) btn.textContent = '🎙️ Voice: On';
      toast('Voice chat active! Speaking enabled.', 'success');
    } catch {
      toast('Microphone access denied or unavailable.', 'error');
    }
  }

  function handleWebRtcSignal(fromSessionId, signal) {
    if (!localAudioStream) return;
    let pc = peerConnections.get(fromSessionId);
    if (!pc) {
      pc = createPeerConnection(fromSessionId, false);
      peerConnections.set(fromSessionId, pc);
    }

    if (signal.type === 'offer') {
      pc.setRemoteDescription(new RTCSessionDescription(signal))
        .then(() => pc.createAnswer())
        .then((answer) => pc.setLocalDescription(answer))
        .then(() => {
          if (state.socket) {
            state.socket.emit('webrtc:signal', {
              targetSessionId: fromSessionId,
              signal: { type: 'answer', sdp: pc.localDescription },
            });
          }
        })
        .catch(() => {});
    } else if (signal.type === 'answer') {
      pc.setRemoteDescription(new RTCSessionDescription(signal)).catch(() => {});
    } else if (signal.type === 'candidate') {
      pc.addIceCandidate(new RTCIceCandidate(signal.candidate)).catch(() => {});
    }
  }

  function createPeerConnection(remoteSessionId, isInitiator) {
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    });

    if (localAudioStream) {
      localAudioStream.getTracks().forEach((track) => {
        pc.addTrack(track, localAudioStream);
      });
    }

    pc.onicecandidate = (event) => {
      if (event.candidate && state.socket) {
        state.socket.emit('webrtc:signal', {
          targetSessionId: remoteSessionId,
          signal: { type: 'candidate', candidate: event.candidate },
        });
      }
    };

    pc.ontrack = (event) => {
      const remoteAudio = document.createElement('audio');
      remoteAudio.srcObject = event.streams[0];
      remoteAudio.autoplay = true;
      remoteAudio.controls = false;
      document.body.appendChild(remoteAudio);
    };

    if (isInitiator) {
      pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .then(() => {
          if (state.socket) {
            state.socket.emit('webrtc:signal', {
              targetSessionId: remoteSessionId,
              signal: { type: 'offer', sdp: pc.localDescription },
            });
          }
        })
        .catch(() => {});
    }

    return pc;
  }

  function renderQueue(queue = []) {
    const list = $('queue-list');
    const countTab = $('queue-count-tab');
    if (countTab) countTab.textContent = String(queue.length);
    list.innerHTML = '';
    if (queue.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty-hint';
      li.textContent = 'Queue is empty.';
      list.appendChild(li);
      return;
    }
    for (const item of queue) {
      const li = document.createElement('li');
      li.className = 'queue-item';

      const info = document.createElement('div');
      info.className = 'queue-item-info';

      const title = document.createElement('span');
      title.className = 'queue-item-title';
      title.textContent = item.title;

      const meta = document.createElement('span');
      meta.className = 'queue-item-meta';
      meta.textContent = `Added by ${item.addedBy}`;

      info.appendChild(title);
      info.appendChild(meta);
      li.appendChild(info);

      const actions = document.createElement('div');
      actions.className = 'queue-item-actions';

      if (state.role === 'host') {
        const btnPlay = document.createElement('button');
        btnPlay.className = 'btn btn-primary btn-sm';
        btnPlay.textContent = 'Play';
        btnPlay.onclick = () => {
          emitPlaybackControl('select', {
            mediaType: item.mediaType,
            mediaId: item.mediaId,
            title: item.title,
            autoPlay: true,
          });
          api.removeFromQueue(state.room.rawCode, item.id).catch(() => {});
        };
        actions.appendChild(btnPlay);
      }

      const btnRemove = document.createElement('button');
      btnRemove.className = 'btn btn-ghost btn-sm';
      btnRemove.textContent = 'Remove';
      btnRemove.onclick = async () => {
        try {
          await api.removeFromQueue(state.room.rawCode, item.id);
        } catch (err) {
          toast(err.message, 'error');
        }
      };
      actions.appendChild(btnRemove);

      li.appendChild(actions);
      list.appendChild(li);
    }
  }

  function switchMediaTab(tab) {
    const isYt = tab === 'yt';
    $('media-tab-yt').classList.toggle('active', isYt);
    $('media-tab-upload').classList.toggle('active', !isYt);
    $('media-panel-yt').classList.toggle('hidden', !isYt);
    $('media-panel-upload').classList.toggle('hidden', isYt);
  }

  function renderYtResults(items) {
    const wrap = $('yt-results');
    wrap.innerHTML = '';
    if (items.length === 0) {
      const hint = document.createElement('p');
      hint.className = 'empty-hint';
      hint.textContent = 'No embeddable videos found.';
      wrap.appendChild(hint);
      return;
    }
    for (const it of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'yt-item';

      const img = document.createElement('img');
      img.className = 'yt-thumb';
      img.src = it.thumbnail;
      img.alt = '';
      img.loading = 'lazy';

      const meta = document.createElement('div');
      meta.className = 'yt-meta';

      const title = document.createElement('div');
      title.className = 'yt-title';
      title.textContent = it.title;

      const ch = document.createElement('div');
      ch.className = 'yt-channel';
      ch.textContent = [it.channelTitle, it.duration].filter(Boolean).join(' · ');

      meta.appendChild(title);
      meta.appendChild(ch);
      btn.appendChild(img);
      btn.appendChild(meta);

      btn.onclick = () => {
        emitPlaybackControl('select', {
          mediaType: 'youtube',
          mediaId: it.videoId,
          title: it.title,
          autoPlay: false,
        });
        closeModal('modal-media');
      };

      const btnQueue = document.createElement('button');
      btnQueue.type = 'button';
      btnQueue.className = 'btn btn-ghost btn-sm';
      btnQueue.textContent = '+ Queue';
      btnQueue.style.marginLeft = '8px';
      btnQueue.style.alignSelf = 'center';
      btnQueue.onclick = async (e) => {
        e.stopPropagation();
        try {
          await api.addToQueue(state.room.rawCode, {
            mediaType: 'youtube',
            mediaId: it.videoId,
            title: it.title,
          });
          toast('Added to queue!', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      };

      btn.appendChild(btnQueue);
      wrap.appendChild(btn);
    }
  }

  // ============================================================
  // BOOTSTRAP
  // ============================================================
  async function init() {
    initTheme();
    bindEvents();
    $('display-name-input').value = state.displayName;
    updateHomeAvatar();

    try {
      const cfg = await api.getConfig();
      state.config = cfg;
      state.sessionId = cfg.sessionId;
      api.setSessionToken(cfg.sessionToken);
      $('max-upload-mb').textContent = String(cfg.maxUploadMb);
      $('max-avatar-mb').textContent = String(cfg.maxAvatarMb);

      if (!cfg.youtubeSearchEnabled) {
        const notice = $('yt-search-notice');
        notice.textContent = 'Keyword search needs YOUTUBE_API_KEY on the server. Paste any YouTube link above to watch immediately.';
        notice.classList.remove('hidden');
      }
    } catch (err) {
      showHomeError('Could not connect to server. Please refresh.');
      return;
    }

    // Handle invite URL (?room=CODE)
    const params = new URLSearchParams(window.location.search);
    const inviteCode = params.get('room');
    if (inviteCode) {
      switchHomeTab('join');
      $('join-room-code').value = inviteCode.toUpperCase();
      try {
        const info = await api.getRoomInfo(inviteCode);
        if (info.isMember) {
          const data = await api.getRoom(inviteCode);
          enterRoomView(data);
        } else if (info.hasPassword) {
          showHomeError(`Room "${info.name}" requires a password to join.`);
        }
      } catch (err) {
        showHomeError(err.message);
      }
    }
  }

  init();
})();
