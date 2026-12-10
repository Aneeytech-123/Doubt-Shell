/**
 * events.js — a small in-memory "event bus" for live updates.
 *
 * Routes call publish() after they change something (a new doubt, an answer,
 * a vote...). Every open Server-Sent Events connection (routes/events.js) is
 * subscribed and forwards the event to its browser, which then re-fetches
 * the data it needs with the normal JSON API.
 *
 * Events carry only IDs and codes, never the content itself, so the normal
 * API (with its permission checks) stays the only way to read data.
 */
const { EventEmitter } = require('events');

function createEventBus() {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0); // one listener per open browser tab

  return {
    publish(event) {
      emitter.emit('event', { ...event, at: new Date().toISOString() });
    },
    subscribe(listener) {
      emitter.on('event', listener);
      return () => emitter.off('event', listener);
    },
    get connectionCount() {
      return emitter.listenerCount('event');
    },
  };
}

/** Personal events (with a userId) go only to that user; room events go to everyone logged in. */
function canReceive(event, user) {
  return event.userId === undefined || event.userId === null || event.userId === user.id;
}

/** Shortcut used by the routes: tell every open room page that something changed. */
function publishRoomChange(app, subjectCode, action, doubtId) {
  if (!app.locals.events) return;
  app.locals.events.publish({ type: 'room', subject: subjectCode, action, doubtId: doubtId || null });
}

module.exports = { createEventBus, canReceive, publishRoomChange };
