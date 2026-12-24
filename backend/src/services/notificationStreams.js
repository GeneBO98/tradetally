const logger = require('../utils/logger');

// Keep tabs independent. Replacing a user's previous stream makes each
// displaced EventSource reconnect and then evict the other tab in turn.
const sseConnections = new Map();
// Browsers typically allow six HTTP/1.1 connections per origin. Leave two
// available for normal requests when one account opens several tabs.
const MAX_STREAMS_PER_USER = 4;

function removeStream(userId, stream) {
  const streams = sseConnections.get(userId);
  if (!streams?.delete(stream)) return;
  if (!streams.size) sseConnections.delete(userId);
  clearInterval(stream.heartbeat);
  if (!stream.res.destroyed && !stream.res.writableEnded) stream.res.end();
}

function writeStream(userId, stream, frame) {
  const { res } = stream;
  if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) {
    try {
      res.write(frame);
      return true;
    } catch (error) {
      logger.logDebug('Notification stream disconnected', error);
    }
  }
  removeStream(userId, stream);
  return false;
}

function sendEvent(userId, payload) {
  const streams = sseConnections.get(userId);
  if (!streams) return false;
  const frame = `data: ${JSON.stringify(payload)}\n\n`;
  let sent = false;
  for (const stream of streams) {
    if (writeStream(userId, stream, frame)) sent = true;
  }
  return sent;
}

function subscribe(userId, req, res) {
  const streams = sseConnections.get(userId) || new Set();
  const stream = { res };
  streams.add(stream);
  sseConnections.set(userId, streams);
  const close = () => removeStream(userId, stream);
  req.once('close', close);
  req.once('error', close);
  res.once('close', close);
  res.once('error', close);
  const send = payload => writeStream(userId, stream, `data: ${JSON.stringify(payload)}\n\n`);
  stream.heartbeat = setInterval(() => {
    send({ type: 'heartbeat', timestamp: new Date().toISOString() });
  }, 45000);
  if (!send({ type: 'connected', message: 'Connected to notifications stream', timestamp: new Date().toISOString() })) return;

  return payload => streams.has(stream) && send(payload);
}

function broadcast(event) {
  let sentCount = 0;
  for (const userId of sseConnections.keys()) {
    if (sendEvent(userId, event)) sentCount++;
  }
  return sentCount;
}

module.exports = {
  subscribe, sendEvent, broadcast,
  atCapacity: userId => sseConnections.get(userId)?.size >= MAX_STREAMS_PER_USER,
  has: userId => sseConnections.has(userId),
  get size() { return sseConnections.size; }
};
