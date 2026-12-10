/**
 * GET /api/events — live updates with Server-Sent Events (SSE).
 *
 * The browser opens this URL with `new EventSource('/api/events')` and keeps
 * the HTTP response open. Whenever something changes, the server writes a
 * message in the text/event-stream format:
 *
 *     event: room
 *     data: {"subject":"CN","action":"answer-posted","doubtId":12}
 *
 * SSE is one-way (server -> browser), runs over normal HTTP, sends the session
 * cookie automatically and reconnects by itself, so no extra library is needed.
 */
const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { canReceive } = require('../services/events');

const HEARTBEAT_MS = 25000; // a comment line keeps proxies from closing an idle connection

const router = express.Router();

router.get('/', requireAuth, (req, res) => {
  const { db, events } = req.app.locals;
  const user = req.user;

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // stop reverse proxies (e.g. Nginx) from buffering the stream
  });
  res.flushHeaders();

  const send = (name, data) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);

  // Tell the browser how long to wait before reconnecting, then send a first message.
  res.write('retry: 5000\n\n');
  const { n: unread } = db
    .prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND is_read = 0')
    .get(user.id);
  send('ready', { unread });

  const unsubscribe = events.subscribe((event) => {
    if (!canReceive(event, user)) return;
    const { type, userId, ...data } = event; // never send the user id back
    send(type, data);
  });
  const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);

  // The browser closed the tab or navigated away: stop listening.
  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
});

module.exports = router;
