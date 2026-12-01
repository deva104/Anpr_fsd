// fetch() wrapper for the Gate Console API: sends and reads JSON, turns error replies into
// ApiError, and sends the browser to the login page when the session has ended.

export class ApiError extends Error {
  /** data: the parsed error reply, e.g. { error, field } so a form can mark that field. */
  constructor(status, message, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

/** Go to the login page, coming back to this page afterwards. */
export function goToLogin() {
  if (location.pathname === '/login.html') return;
  const next = `${location.pathname}${location.search}`;
  location.assign(`/login.html?next=${encodeURIComponent(next)}`);
}

/**
 * @param {string} path  e.g. '/api/events?size=25'
 * @param {{ method?: string, body?: object, redirectOn401?: boolean }} [options]
 *        redirectOn401: false for calls where 401 means something else (the login form,
 *        or a camera token in the simulator's "Send as camera" mode).
 * @returns {Promise<any>} the parsed JSON reply, or null for an empty one
 */
export async function api(path, { method = 'GET', body, redirectOn401 = true } = {}) {
  const options = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }

  const response = await fetch(path, options);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null; // not JSON (for example a proxy's HTML error page)
  }

  if (response.status === 401 && redirectOn401) goToLogin();
  // Signed in with a temporary password: only the Account page works until it is changed.
  if (response.status === 403 && data?.code === 'password_change_required' && location.pathname !== '/account.html') {
    location.assign('/account.html');
  }
  if (!response.ok) {
    // API routes reply { error }, ingest routes reply { status: 'error', reason }.
    const message = data?.error ?? data?.reason ?? `${response.status} ${response.statusText}`;
    throw new ApiError(response.status, message, data);
  }
  return data;
}
