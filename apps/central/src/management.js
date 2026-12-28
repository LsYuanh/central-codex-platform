// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// P2 browser transport. The private key never leaves IndexedDB/Web Crypto.
const prefix = '/management/v1';
const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const problem = (code, status = 0) => Object.assign(new Error(code), {code, status});

async function vault(value) {
  const open = indexedDB.open('yuanzhou-management', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('identity');
  const db = await new Promise((resolve, reject) => {
    open.onerror = open.onblocked = () => reject(problem('KEY_STORE_UNAVAILABLE'));
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('identity', value ? 'readwrite' : 'readonly');
      const store = tx.objectStore('identity');
      const request = value ? store.put(value, 'browser') : store.get('browser');
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(problem('KEY_STORE_UNAVAILABLE'));
    });
  } finally { db.close(); }
}

async function send(path, body) {
  const options = {mode: 'same-origin', cache: 'no-store', redirect: 'error', credentials: 'same-origin'};
  if (body !== undefined) {
    const {csrf} = await send('/csrf');
    options.method = 'POST';
    options.body = JSON.stringify(body);
    options.headers = {'Content-Type': 'application/json', 'X-YZ-CSRF': csrf};
  }
  options.signal = AbortSignal.timeout(path === '/checks' || path.startsWith('/people/') ? 70000 : 10000);
  const response = await fetch(prefix + path, options);
  const data = await response.json();
  if (!response.ok || !data.ok) throw problem(data.code || 'INVALID_RESPONSE', response.status);
  return data.result;
}

function exclusive(action) {
  if (!navigator.locks || !crypto.subtle) throw problem('SECURE_BROWSER_REQUIRED');
  return navigator.locks.request('yuanzhou-management-session', {signal: AbortSignal.timeout(30000)}, action);
}

export function enroll() {
  return exclusive(async () => {
    const key = await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, false, ['sign', 'verify']);
    const publicKey = encode(await crypto.subtle.exportKey('raw', key.publicKey));
    const result = await send('/enrollments', {publicKey});
    await vault({deviceId: result.deviceId, privateKey: key.privateKey});
    return result;
  });
}

export async function identity() { return (await vault())?.deviceId; }
async function prove(purpose, password, remember) {
  const identity = await vault();
  if (!identity) throw problem('ENROLLMENT_REQUIRED');
  const {deviceId, privateKey} = identity;
  const {challenge} = await send('/sessions/challenge', {deviceId, purpose});
  const message = new TextEncoder().encode(['yuanzhou/v1', purpose, deviceId, challenge].join('/'));
  const proof = await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, privateKey, message);
  return send('/sessions/' + purpose, {deviceId, challenge, signature: encode(proof), password, remember});
}

export const login = (password, remember = true) => exclusive(() => prove('login', password, remember));
export const logout = () => exclusive(() => send('/sessions/logout', {}));

// Only one tab rotates the refresh cookie. Recheck inside the lock because
// another tab may already have completed a renewal. Never replay a mutation.
export function connect() {
  return exclusive(async () => {
    try { return await send('/snapshot'); }
    catch (error) { if (error.status !== 401) throw error; }
    await prove('renew');
    return send('/snapshot');
  });
}
export async function read(path) {
  try { return await send(path); }
  catch (error) { if (error.status !== 401) throw error; }
  await connect();
  return send(path);
}
export async function change(path, body) {
  await connect();
  return send(path, body);
}
