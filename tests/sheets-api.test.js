import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsApi } from '../public/sheets-api.js';

function createApi(options = {}) {
  return createSheetsApi({
    url: 'https://example.test/api',
    getSessionToken: () => 'test-token',
    onSessionExpired: () => {},
    showProgress: () => {},
    hideProgress: () => {},
    ...options
  });
}

test('GET retries expose the attempt and delay before retrying', async () => {
  const previousFetch = globalThis.fetch;
  const retryNotices = [];
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    if (attempts === 1) throw new TypeError('Network unavailable');
    return { ok: true, json: async () => ({ ok: true }) };
  };

  try {
    await createApi({ onRetry: notice => retryNotices.push(notice) }).sheetsGet('vehicles');
    assert.equal(attempts, 2);
    assert.deepEqual(retryNotices, [
      { action: 'vehicles', attempt: 1, retries: 1, delayMs: 800 }
    ]);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('GET requests can be cancelled by the caller', async () => {
  const previousFetch = globalThis.fetch;
  let signalFetchStarted;
  const fetchStarted = new Promise(resolve => { signalFetchStarted = resolve; });
  globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signalFetchStarted();
    signal.addEventListener('abort', () => {
      const error = new Error('Aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  });
  const controller = new AbortController();

  try {
    const request = createApi().sheetsGet('vehicles', {}, { signal: controller.signal });
    await fetchStarted;
    controller.abort();
    await assert.rejects(request, { message: 'Request cancelled.' });
  } finally {
    globalThis.fetch = previousFetch;
  }
});


test('POST mutations are not retried after a network failure', async () => {
  const previousFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    throw new TypeError('Network unavailable');
  };

  try {
    await assert.rejects(createApi().sheetsPost('updateVehicle', { id: 'v-1' }), {
      message: 'Network unavailable'
    });
    assert.equal(attempts, 1);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('POST payload cannot override the action or session token', async () => {
  const previousFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return { ok: true, json: async () => ({ ok: true }) };
  };

  try {
    await createApi().sheetsPost('updateVehicle', {
      id: 'v-1',
      action: 'deleteAll',
      sessionToken: 'attacker-controlled'
    });
    assert.equal(requestBody.action, 'updateVehicle');
    assert.equal(requestBody.sessionToken, 'test-token');
    assert.equal(requestBody.id, 'v-1');
  } finally {
    globalThis.fetch = previousFetch;
  }
});
