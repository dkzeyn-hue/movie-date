/* ============================================================
   MOVIE DATE — Frontend API & Upload Client
   ============================================================ */
(function () {
  'use strict';

  const TOKEN_KEY = 'md_session_token';

  function getSessionToken() {
    try {
      return localStorage.getItem(TOKEN_KEY) || '';
    } catch {
      return '';
    }
  }

  function setSessionToken(token) {
    if (!token) return;
    try {
      localStorage.setItem(TOKEN_KEY, token);
    } catch {
      // Ignore storage errors (private mode)
    }
  }

  async function request(url, options = {}) {
    const headers = Object.assign({}, options.headers || {});
    const token = getSessionToken();
    if (token) headers['X-Session-Token'] = token;

    let body = options.body;
    if (body && !(body instanceof FormData) && typeof body === 'object') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }

    const res = await fetch(url, {
      ...options,
      headers,
      body,
      credentials: 'same-origin',
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.code = data.code;
      throw err;
    }
    return data;
  }

  function uploadVideoWithProgress(roomCode, file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/rooms/${encodeURIComponent(roomCode)}/uploads`, true);
      xhr.withCredentials = true;
      const token = getSessionToken();
      if (token) xhr.setRequestHeader('X-Session-Token', token);

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && typeof onProgress === 'function') {
          const pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
          onProgress(pct, ev.loaded, ev.total);
        }
      };

      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {
          data = {};
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(data);
        } else {
          reject(new Error(data.error || `Upload failed (${xhr.status})`));
        }
      };

      xhr.onerror = () => reject(new Error('Network error during upload. Please try again.'));
      xhr.onabort = () => reject(new Error('Upload cancelled.'));

      const form = new FormData();
      form.append('video', file);
      xhr.send(form);
    });
  }

  window.MovieDateApi = {
    getSessionToken,
    setSessionToken,
    getConfig: () => request('/api/config'),
    uploadAvatar: (file) => {
      const form = new FormData();
      form.append('avatar', file);
      return request('/api/avatars', { method: 'POST', body: form });
    },
    createRoom: (payload) => request('/api/rooms', { method: 'POST', body: payload }),
    getRoomInfo: (code) => request(`/api/rooms/${encodeURIComponent(code)}/info`),
    joinRoom: (code, payload) =>
      request(`/api/rooms/${encodeURIComponent(code)}/join`, { method: 'POST', body: payload }),
    getRoom: (code) => request(`/api/rooms/${encodeURIComponent(code)}`),
    updateSettings: (code, payload) =>
      request(`/api/rooms/${encodeURIComponent(code)}/settings`, { method: 'PATCH', body: payload }),
    removeMember: (code, targetSessionId) =>
      request(`/api/rooms/${encodeURIComponent(code)}/members/${encodeURIComponent(targetSessionId)}`, {
        method: 'DELETE',
      }),
    deleteRoom: (code) => request(`/api/rooms/${encodeURIComponent(code)}`, { method: 'DELETE' }),
    getCleanupStatus: (code) => request(`/api/rooms/${encodeURIComponent(code)}/cleanup-status`),
    searchYouTube: (q) => request(`/api/youtube/search?q=${encodeURIComponent(q)}`),
    resolveYouTube: (input) => request('/api/youtube/resolve', { method: 'POST', body: { input } }),
    uploadVideoWithProgress,
    deleteUpload: (code, uploadId) =>
      request(`/api/rooms/${encodeURIComponent(code)}/uploads/${encodeURIComponent(uploadId)}`, {
        method: 'DELETE',
      }),
    getQueue: (code) => request(`/api/rooms/${encodeURIComponent(code)}/queue`),
    addToQueue: (code, payload) => request(`/api/rooms/${encodeURIComponent(code)}/queue`, { method: 'POST', body: payload }),
    removeFromQueue: (code, queueId) => request(`/api/rooms/${encodeURIComponent(code)}/queue/${encodeURIComponent(queueId)}`, { method: 'DELETE' }),
  };
})();
