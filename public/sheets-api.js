const FETCH_TIMEOUT_MS = 15000;
const FETCH_RETRY_DELAY_MS = 800;

export function createSheetsApi({
  url,
  getSessionToken,
  onSessionExpired,
  showProgress,
  hideProgress
}) {
  async function fetchWithRetry(requestUrl, options = {}, { retries = 1, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(requestUrl, { ...options, signal: controller.signal });
        clearTimeout(timer);
        return response;
      } catch (error) {
        clearTimeout(timer);
        lastError = error;
        if ((error.name !== 'AbortError' && error.name !== 'TypeError') || attempt === retries) break;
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

  async function sheetsGet(action, params = {}) {
    validateAction('sheetsGet', action);
    const token = getSessionToken();
    let baseAction = String(action);
    let extraParams = '';
    const ampIdx = baseAction.indexOf('&');
    if (ampIdx !== -1) {
      extraParams = '&' + baseAction.slice(ampIdx + 1);
      baseAction = baseAction.slice(0, ampIdx);
    }
    const query = new URLSearchParams({ action: baseAction, sessionToken: token });
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null) query.set(key, String(value));
    });
    const requestUrl = `${url}?${query.toString()}${extraParams}`;
    showProgress();
    try {
      const response = await fetchWithRetry(requestUrl, { method: 'GET' });
      if (!response.ok) throw new Error(`GET ${baseAction} failed: ${response.status}`);
      const json = await response.json();
      if (!json.ok) {
        if (json.code === 'SESSION_EXPIRED') onSessionExpired();
        throw new Error(json.error || 'Unknown API error');
      }
      return json;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('Request timed out. Check your connection and try again.');
      throw error;
    } finally {
      hideProgress();
    }
  }

  async function sheetsPost(action, payload) {
    validateAction('sheetsPost', action);
    const token = getSessionToken();
    showProgress();
    try {
      const response = await fetchWithRetry(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action, sessionToken: token, ...payload })
      });
      if (!response.ok) throw new Error(`POST ${action} failed: ${response.status}`);
      const json = await response.json();
      if (!json.ok) {
        if (json.code === 'SESSION_EXPIRED') onSessionExpired();
        throw new Error(json.error || 'Unknown API error');
      }
      return json;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('Request timed out. Check your connection and try again.');
      throw error;
    } finally {
      hideProgress();
    }
  }

  return { sheetsGet, sheetsPost };
}
