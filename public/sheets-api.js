const FETCH_TIMEOUT_MS = 15000;
const FETCH_RETRY_DELAY_MS = 800;
const API_BASE = '/api';

export function createSheetsApi({
  getSessionToken,
  onSessionExpired,
  showProgress,
  hideProgress,
  onRetry
}) {
  function authHeaders(extra = {}) {
    const token = getSessionToken();
    return {
      ...extra,
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    };
  }

  async function fetchWithRetry(requestUrl, options = {}, { retries = 1, timeoutMs = FETCH_TIMEOUT_MS, signal, action } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal?.aborted) {
        const error = new Error('Request cancelled.');
        error.name = 'AbortError';
        throw error;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const abortRequest = () => controller.abort();
      signal?.addEventListener('abort', abortRequest, { once: true });
      try {
        const response = await fetch(requestUrl, { ...options, signal: controller.signal });
        clearTimeout(timer);
        signal?.removeEventListener('abort', abortRequest);
        return response;
      } catch (error) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abortRequest);
        lastError = error;
        if ((error.name !== 'AbortError' && error.name !== 'TypeError') || attempt === retries) break;
        if (signal?.aborted) break;
        onRetry?.({ action, attempt: attempt + 1, retries, delayMs: FETCH_RETRY_DELAY_MS });
        await new Promise(resolve => setTimeout(resolve, FETCH_RETRY_DELAY_MS));
      }
    }
    throw lastError || new Error('Request failed');
  }

  function validateAction(method, action) {
    if (action === null || action === undefined || action === '' || action === 'null' || action === 'undefined') {
      console.error(`[${method}] invalid action:`, action, '\nStack:', new Error().stack);
      throw new Error(`${method}: invalid action "${action}"`);
    }
  }

  async function requestJson(path, options = {}, action = 'request', requestOptions = {}) {
    showProgress();
    try {
      const response = await fetchWithRetry(path, options, {
        signal: requestOptions.signal,
        action,
        retries: requestOptions.retries ?? 1
      });
      let payload;
      try { payload = await response.json(); }
      catch { throw new Error(`The server returned an invalid response (${response.status}).`); }
      if (!response.ok || !payload.ok) {
        if (payload.code === 'SESSION_EXPIRED' || response.status === 401) onSessionExpired();
        throw new Error(payload.error || `${action} failed: ${response.status}`);
      }
      return payload;
    } catch (error) {
      if (error.name === 'AbortError') {
        const message = requestOptions.signal?.aborted
          ? 'Request cancelled.'
          : 'Request timed out. It is taking longer than expected. Try again.';
        throw new Error(message);
      }
      throw error;
    } finally {
      hideProgress();
    }
  }

  async function sheetsGet(action, params = {}, requestOptions = {}) {
    validateAction('sheetsGet', action);
    const baseAction = String(action).split('&')[0];
    const query = new URLSearchParams({ action: baseAction });
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null) query.set(key, String(value));
    });
    const path = baseAction === 'users'
      ? `${API_BASE}/users`
      : `${API_BASE}/sheets?${query.toString()}`;
    return requestJson(path, { method: 'GET', headers: authHeaders() }, baseAction, requestOptions);
  }

  async function sheetsPost(action, payload = {}) {
    validateAction('sheetsPost', action);
    let path = `${API_BASE}/sheets`;
    let method = 'POST';
    let body = { ...payload, action };

    if (action === 'googleLogin') {
      path = `${API_BASE}/auth/google`;
      body = { credential: payload.credential };
    } else if (action === 'login') {
      path = `${API_BASE}/auth/login`;
      body = { email: payload.email, password: payload.password };
    } else if (action === 'addUser') {
      path = `${API_BASE}/users`;
      body = { ...(payload.user || payload) };
    } else if (action === 'removeUser') {
      path = `${API_BASE}/users`;
      method = 'DELETE';
      body = { email: payload.email };
    } else if (action === 'resetPassword') {
      path = `${API_BASE}/users/password`;
      body = { email: payload.email, password: payload.password };
    } else if (action === 'logout') {
      path = `${API_BASE}/auth/logout`;
      body = {};
    }

    return requestJson(path, {
      method,
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      ...(method === 'GET' ? {} : { body: JSON.stringify(body) })
    }, action, { retries: 0 });
  }

  async function authMe() {
    return requestJson(`${API_BASE}/auth/me`, {
      method: 'GET',
      headers: authHeaders()
    }, 'session validation', { retries: 0 });
  }

  return { sheetsGet, sheetsPost, authMe };
}
