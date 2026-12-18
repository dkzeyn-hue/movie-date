/* ============================================================
   MOVIE DATE — Synchronized Player (YouTube IFrame API + HTML5)
   ============================================================ */
(function () {
  'use strict';

  const YT_ERROR_MESSAGES = {
    2: 'Invalid YouTube video ID.',
    5: 'This video cannot be played in HTML5 mode.',
    100: 'This video was removed or is set to private.',
    101: 'The video owner does not allow embedded playback.',
    150: 'The video owner does not allow embedded playback.',
  };

  let ytApiPromise = null;

  function loadYouTubeApi() {
    if (window.YT && window.YT.Player) return Promise.resolve();
    if (ytApiPromise) return ytApiPromise;
    ytApiPromise = new Promise((resolve) => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (typeof prev === 'function') prev();
        resolve();
      };
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      document.head.appendChild(tag);
    });
    return ytApiPromise;
  }

  class SyncPlayer {
    constructor(opts) {
      this.el = opts.elements;
      this.onHostAction = opts.onHostAction;
      this.onStatusChange = opts.onStatusChange;
      this.roomCode = '';
      this.isHost = false;
      this.clockOffsetMs = 0; // serverNow - localNow
      this.activeType = null;
      this.activeId = null;
      this.ytPlayer = null;
      this.ytReady = false;
      this.pendingState = null;
      this.lastAppliedVersion = 0;
      this.suppressUntil = 0;
      this.isBuffering = false;
      this._bindHtml5Events();
    }

    setRoomContext(roomCode, isHost) {
      this.roomCode = roomCode;
      this.isHost = isHost;
      // Guests should not see native play/seek controls on HTML5 video that imply control
      this.el.html5.controls = Boolean(isHost);
    }

    setHost(isHost) {
      this.isHost = Boolean(isHost);
      this.el.html5.controls = Boolean(isHost);
    }

    setClockOffset(serverNow) {
      if (typeof serverNow === 'number' && Number.isFinite(serverNow)) {
        this.clockOffsetMs = serverNow - Date.now();
      }
    }

    getEstimatedServerNow() {
      return Date.now() + this.clockOffsetMs;
    }

    getCurrentTime() {
      if (this.activeType === 'html5') {
        return Number(this.el.html5.currentTime) || 0;
      }
      if (this.activeType === 'youtube' && this.ytPlayer && this.ytReady && typeof this.ytPlayer.getCurrentTime === 'function') {
        return Number(this.ytPlayer.getCurrentTime()) || 0;
      }
      return 0;
    }

    getPlaybackRate() {
      if (this.activeType === 'html5') return this.el.html5.playbackRate || 1;
      if (this.activeType === 'youtube' && this.ytPlayer && this.ytReady) {
        return this.ytPlayer.getPlaybackRate() || 1;
      }
      return 1;
    }

    isPaused() {
      if (this.activeType === 'html5') return this.el.html5.paused;
      if (this.activeType === 'youtube' && this.ytPlayer && this.ytReady) {
        return this.ytPlayer.getPlayerState() !== window.YT.PlayerState.PLAYING;
      }
      return true;
    }

    _suppress(ms = 900) {
      this.suppressUntil = Math.max(this.suppressUntil, Date.now() + ms);
    }

    _isSuppressed() {
      return Date.now() < this.suppressUntil;
    }

    _showStateOverlay(which, title, message) {
      this.el.empty.classList.toggle('hidden', which !== 'empty');
      this.el.autoplay.classList.toggle('hidden', which !== 'autoplay');
      this.el.error.classList.toggle('hidden', which !== 'error');
      if (which === 'error') {
        this.el.errorTitle.textContent = title || 'Video unavailable';
        this.el.errorMsg.textContent = message || 'This video could not be played.';
      }
    }

    _setBuffering(flag) {
      this.isBuffering = flag;
      this.el.buffering.classList.toggle('hidden', !flag);
    }

    _computeTargetPosition(state) {
      const base = Math.max(0, Number(state.position) || 0);
      if (!state.isPlaying) return base;
      const elapsed = Math.max(0, (this.getEstimatedServerNow() - (Number(state.updatedAt) || Date.now())) / 1000);
      return base + elapsed * (Number(state.playbackRate) || 1);
    }

    async applyServerState(state, { forceSeek = false } = {}) {
      if (!state) return;
      this.pendingState = state;
      if (state.serverNow) this.setClockOffset(state.serverNow);

      // Update title display
      this.el.title.textContent = state.title || 'Nothing playing';

      if (!state.mediaType || !state.mediaId) {
        this.destroyActiveMedia();
        this._showStateOverlay('empty');
        this.onStatusChange({ label: 'Idle', isPlaying: false, hasMedia: false });
        return;
      }

      const targetType = state.mediaType === 'upload' ? 'html5' : 'youtube';
      const needsLoad = this.activeType !== targetType || this.activeId !== state.mediaId;

      if (needsLoad) {
        this._showStateOverlay(null);
        this.activeType = targetType;
        this.activeId = state.mediaId;
        if (targetType === 'html5') {
          this._loadHtml5(state);
        } else {
          await this._loadYouTube(state);
        }
      }

      const targetPos = this._computeTargetPosition(state);
      this.onStatusChange({
        label: state.isPlaying ? 'Playing · Synced' : 'Paused · Synced',
        isPlaying: state.isPlaying,
        hasMedia: true,
      });

      if (targetType === 'html5') {
        this._syncHtml5(state, targetPos, forceSeek);
      } else {
        this._syncYouTube(state, targetPos, forceSeek);
      }
      this.lastAppliedVersion = state.version || this.lastAppliedVersion;
    }

    destroyActiveMedia() {
      this._setBuffering(false);
      this.activeType = null;
      this.activeId = null;
      this.el.html5Wrap.classList.add('hidden');
      this.el.html5.pause();
      this.el.html5.removeAttribute('src');
      this.el.html5.load();
      this.el.ytWrap.classList.add('hidden');
      if (this.ytPlayer && typeof this.ytPlayer.stopVideo === 'function') {
        try {
          this.ytPlayer.stopVideo();
        } catch {
          // ignore
        }
      }
    }

    _loadHtml5(state) {
      this.el.ytWrap.classList.add('hidden');
      if (this.ytPlayer && typeof this.ytPlayer.pauseVideo === 'function') {
        try { this.ytPlayer.pauseVideo(); } catch {}
      }
      this.el.html5Wrap.classList.remove('hidden');
      this._suppress(1200);
      this.el.html5.src = `/api/rooms/${encodeURIComponent(this.roomCode)}/uploads/${encodeURIComponent(state.mediaId)}/stream`;
      this.el.html5.load();
    }

    _syncHtml5(state, targetPos, forceSeek) {
      const video = this.el.html5;
      if (this.isBuffering && !forceSeek) return;

      this._suppress(800);
      if (video.playbackRate !== (state.playbackRate || 1)) {
        video.playbackRate = state.playbackRate || 1;
      }

      const drift = Math.abs((video.currentTime || 0) - targetPos);
      if (forceSeek || drift > 1.5) {
        try {
          video.currentTime = targetPos;
        } catch {
          // Wait until metadata loads
        }
      }

      if (state.isPlaying) {
        const playPromise = video.play();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.catch((err) => {
            if (err && err.name === 'NotAllowedError') {
              this._showStateOverlay('autoplay');
            }
          });
        }
      } else {
        video.pause();
      }
    }

    async _loadYouTube(state) {
      this.el.html5Wrap.classList.add('hidden');
      this.el.html5.pause();
      this.el.ytWrap.classList.remove('hidden');
      await loadYouTubeApi();

      // Guard if user switched media while loading API
      if (this.activeType !== 'youtube' || this.activeId !== state.mediaId) return;

      const startSec = Math.floor(this._computeTargetPosition(state));

      if (!this.ytPlayer) {
        this.ytReady = false;
        this.ytPlayer = new window.YT.Player('yt-player', {
          videoId: state.mediaId,
          playerVars: {
            playsinline: 1,
            rel: 0,
            modestbranding: 1,
            start: startSec,
            controls: this.isHost ? 1 : 0,
          },
          events: {
            onReady: () => {
              this.ytReady = true;
              if (this.pendingState && this.pendingState.mediaType === 'youtube') {
                this._syncYouTube(this.pendingState, this._computeTargetPosition(this.pendingState), true);
              }
            },
            onStateChange: (ev) => this._handleYtStateChange(ev),
            onError: (ev) => {
              const msg = YT_ERROR_MESSAGES[ev.data] || 'This YouTube video cannot be played right now.';
              this._showStateOverlay('error', 'YouTube playback unavailable', msg);
            },
          },
        });
      } else if (this.ytReady) {
        this._suppress(1400);
        if (state.isPlaying) {
          this.ytPlayer.loadVideoById({ videoId: state.mediaId, startSeconds: startSec });
        } else {
          this.ytPlayer.cueVideoById({ videoId: state.mediaId, startSeconds: startSec });
        }
      }
    }

    _syncYouTube(state, targetPos, forceSeek) {
      if (!this.ytPlayer || !this.ytReady) return;
      if (this.isBuffering && !forceSeek) return;

      this._suppress(1000);
      if (typeof this.ytPlayer.setPlaybackRate === 'function' && state.playbackRate) {
        try {
          this.ytPlayer.setPlaybackRate(state.playbackRate);
        } catch {}
      }

      const current = Number(this.ytPlayer.getCurrentTime()) || 0;
      const drift = Math.abs(current - targetPos);
      if (forceSeek || drift > 1.8) {
        this.ytPlayer.seekTo(targetPos, true);
      }

      if (state.isPlaying) {
        this.ytPlayer.playVideo();
      } else {
        this.ytPlayer.pauseVideo();
      }
    }

    _handleYtStateChange(ev) {
      const YTState = window.YT && window.YT.PlayerState;
      if (!YTState) return;
      if (ev.data === YTState.BUFFERING) {
        this._setBuffering(true);
        return;
      }
      this._setBuffering(false);

      if (!this.isHost || this._isSuppressed()) return;

      const pos = this.getCurrentTime();
      if (ev.data === YTState.PLAYING) {
        this.onHostAction('play', { position: pos });
      } else if (ev.data === YTState.PAUSED) {
        this.onHostAction('pause', { position: pos });
      }
    }

    _bindHtml5Events() {
      const video = this.el.html5;
      video.addEventListener('waiting', () => this._setBuffering(true));
      video.addEventListener('playing', () => {
        this._setBuffering(false);
        this._showStateOverlay(null);
      });
      video.addEventListener('canplay', () => this._setBuffering(false));
      video.addEventListener('loadedmetadata', () => {
        if (this.pendingState && this.pendingState.mediaType === 'upload') {
          const targetPos = this._computeTargetPosition(this.pendingState);
          if (Math.abs((video.currentTime || 0) - targetPos) > 1.5) {
            this._suppress(700);
            try { video.currentTime = targetPos; } catch {}
          }
        }
      });
      video.addEventListener('error', () => {
        if (this.activeType === 'html5') {
          this._setBuffering(false);
          this._showStateOverlay(
            'error',
            'Video playback failed',
            'This uploaded video could not be decoded by your browser or has been deleted.'
          );
        }
      });

      video.addEventListener('play', () => {
        if (!this.isHost || this._isSuppressed() || this.activeType !== 'html5') return;
        this.onHostAction('play', { position: video.currentTime });
      });
      video.addEventListener('pause', () => {
        if (!this.isHost || this._isSuppressed() || this.activeType !== 'html5') return;
        this.onHostAction('pause', { position: video.currentTime });
      });
      video.addEventListener('seeked', () => {
        if (!this.isHost || this._isSuppressed() || this.activeType !== 'html5') return;
        this.onHostAction('seek', { position: video.currentTime });
      });
      video.addEventListener('ratechange', () => {
        if (!this.isHost || this._isSuppressed() || this.activeType !== 'html5') return;
        this.onHostAction('rate', { playbackRate: video.playbackRate });
      });
    }

    resumeAfterUserTap() {
      this._showStateOverlay(null);
      if (this.pendingState) {
        this.applyServerState(this.pendingState, { forceSeek: true });
      }
    }
  }

  window.SyncPlayer = SyncPlayer;
})();
