const BASE_URL = 'https://sabarimalaonline.org';
const SUMMARY_PATH = '/api/eDarshan/darshansummary/100001';

const COMMON_HEADERS = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-GB,en-US;q=0.9,en;q=0.8',
  'cache-control': 'no-cache',
  pragma: 'no-cache',
  origin: BASE_URL,
  referer: `${BASE_URL}/`,
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

// In-memory session (no DB)
let session = { token: null, cookie: '', loggedInAt: null };

class AuthError extends Error {}

function mergeCookies(existing, setCookieHeaders) {
  const jar = new Map();
  for (const part of existing.split(';').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    jar.set(part.slice(0, i), part.slice(i + 1));
  }
  for (const header of setCookieHeaders) {
    const pair = header.split(';')[0];
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function login() {
  const { SABARIMALA_USERNAME, SABARIMALA_PASSWORD } = process.env;
  if (!SABARIMALA_USERNAME || !SABARIMALA_PASSWORD) {
    throw new Error('SABARIMALA_USERNAME / SABARIMALA_PASSWORD missing in .env');
  }

  const res = await fetch(`${BASE_URL}/api/tof/authenticateEntry`, {
    method: 'POST',
    headers: { ...COMMON_HEADERS, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: SABARIMALA_USERNAME, password: SABARIMALA_PASSWORD }),
  });

  if (!res.ok) throw new Error(`Login failed: HTTP ${res.status}`);
  const data = await res.json();
  if (!data.loginSuccess) throw new Error('Login rejected (loginSuccess=false) - check username/password');

  const token = res.headers.get('tof-auth-token');
  const cookie = mergeCookies('', res.headers.getSetCookie?.() ?? []);

  if (!token) {
    // The token header name is a guess from the browser request; print what we got so it can be fixed.
    console.warn('[login] No "tof-auth-token" response header. Headers received:', [...res.headers.keys()].join(', '));
  }

  session = { token, cookie, loggedInAt: new Date() };
  console.log(`[login] Logged in as ${data.firstName ?? ''} ${data.lastName ?? ''} (userId ${data.userId})`);
  return session;
}

async function fetchSummaryOnce() {
  const headers = { ...COMMON_HEADERS, 'content-type': 'application/json' };
  if (session.token) headers['tof-auth-token'] = session.token;
  if (session.cookie) headers.cookie = session.cookie;

  const res = await fetch(`${BASE_URL}${SUMMARY_PATH}`, { method: 'POST', headers, body: '' });

  if (res.status === 401 || res.status === 403) throw new AuthError(`HTTP ${res.status}`);
  if (!res.ok) throw new Error(`darshansummary failed: HTTP ${res.status}`);

  session.cookie = mergeCookies(session.cookie, res.headers.getSetCookie?.() ?? []);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    // Expired sessions often come back as an HTML login page
    throw new AuthError('Non-JSON response (session probably expired)');
  }
}

// The darshansummary API is public, so we never log in (avoids repeated logins on the account).
// login() is kept above but unused. To re-enable login, restore the commented lines below.
async function getDarshanSummary() {
  // if (!session.token && !session.cookie) await login();
  try {
    return await fetchSummaryOnce();
  } catch (err) {
    if (!(err instanceof AuthError)) throw err;
    throw new Error(`darshansummary now seems to need login (${err.message}) - login is disabled`);
    // console.log(`[summary] Auth problem (${err.message}), logging in again...`);
    // await login();
    // return fetchSummaryOnce();
  }
}

/**
 * A date counts as open if it is listed in availableDatesList, or if it is inside the
 * bookable range and no longer listed in bookedDates / blockedDates.
 */
function evaluateDate(summary, date) {
  const available = summary.availableDatesList ?? [];
  const booked = summary.bookedDates ?? [];
  const blocked = summary.blockedDates ?? [];
  const [start, end] = summary.startAndEndDates ?? [];

  if (available.includes(date)) return { date, open: true, reason: 'listed in availableDatesList' };
  if (blocked.includes(date)) return { date, open: false, reason: 'blocked' };
  if (booked.includes(date)) return { date, open: false, reason: 'fully booked' };
  if (start && end && (date < start || date > end)) {
    return { date, open: false, reason: `outside bookable range ${start} to ${end}` };
  }
  return { date, open: true, reason: 'no longer in bookedDates' };
}

module.exports = { login, getDarshanSummary, evaluateDate, getSession: () => session };
