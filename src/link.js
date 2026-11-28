const SCHEME = 'policechase';

function makeLink({ tunnelUrl, roomId, key }) {
  const query = new URLSearchParams({
    u: tunnelUrl.replace(/\/$/, ''),
    r: roomId,
    k: key,
  });
  return `${SCHEME}://join/?${query.toString()}`;
}

function parseLink(text) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('Paste the invitation link first.');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('That is not a valid invitation link.');
  }
  if (url.protocol !== `${SCHEME}:`) {
    throw new Error('That is not a Police Chase invitation link.');
  }
  const tunnelUrl = url.searchParams.get('u');
  const roomId = url.searchParams.get('r');
  const key = url.searchParams.get('k');
  if (!tunnelUrl || !roomId || !key) throw new Error('The invitation link is incomplete.');
  let parsed;
  try {
    parsed = new URL(tunnelUrl);
  } catch {
    throw new Error('The invitation link has an invalid server address.');
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    throw new Error('The invitation link has an invalid server address.');
  }
  return { tunnelUrl: tunnelUrl.replace(/\/$/, ''), roomId, key };
}

function websocketUrl(details) {
  const url = new URL(details.tunnelUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/ws';
  url.searchParams.set('room', details.roomId);
  url.searchParams.set('key', details.key);
  return url.toString();
}

module.exports = { SCHEME, makeLink, parseLink, websocketUrl };
