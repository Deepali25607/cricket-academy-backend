import { db, nowIso } from './db.js';
import { getConfig } from './config.js';

/**
 * Notification dispatch (Module J).
 * In-app notifications are always stored. Each enabled external channel gets a delivery record and is
 * handed to its provider. Providers are pluggable: the default "log" provider records the message
 * without sending it, so the app works before SMS / WhatsApp / email / push accounts exist (OQ06).
 */

// Which notification types go out on which external channel.
const CHANNEL_TYPES = {
  email: ['feedback', 'report', 'announcement', 'leave', 'absence', 'attendance_alert', 'message'],
  sms: ['absence', 'checkin'],
  whatsapp: ['absence', 'report', 'announcement', 'checkin'],
  push: null, // null = every type
};

const logProvider = {
  name: 'log',
  async send({ channel, destination, message }) {
    if (process.env.NOTIFY_LOG === 'console') console.log(`[notify:${channel}] → ${destination}: ${message}`);
    return { status: 'logged' };
  },
};

/** Register real providers here, e.g. providers.sms = msg91Provider. Each needs async send({channel,destination,message,type}). */
export const providers = { email: logProvider, sms: logProvider, whatsapp: logProvider, push: logProvider };

const destinationFor = (user, channel) =>
  channel === 'email' ? user.email : channel === 'push' ? `user:${user.id}` : user.mobile;

export function notify(userIds, type, message) {
  const cfg = getConfig().notifications;
  const at = nowIso();
  const insert = db.prepare('INSERT INTO notifications (user_id, type, message, created_at) VALUES (?, ?, ?, ?)');
  const getUser = db.prepare("SELECT id, email, mobile FROM users WHERE id = ? AND status = 'active'");
  const delivery = db.prepare(
    'INSERT INTO notification_deliveries (notification_id, user_id, channel, destination, status, error, created_at) VALUES (?,?,?,?,?,?,?)'
  );
  const jobs = [];

  for (const id of new Set(userIds)) {
    if (!id) continue;
    const user = getUser.get(id);
    if (!user) continue;
    const nid = Number(insert.run(id, type, message, at).lastInsertRowid);
    for (const [channel, types] of Object.entries(CHANNEL_TYPES)) {
      if (!cfg[channel] || (types && !types.includes(type))) continue;
      const destination = destinationFor(user, channel);
      if (!destination) {
        delivery.run(nid, id, channel, null, 'skipped', 'No contact on file', at);
        continue;
      }
      jobs.push({ nid, id, channel, destination });
    }
  }

  // Hand off asynchronously so API responses are never blocked by a slow gateway.
  for (const j of jobs) {
    Promise.resolve()
      .then(() => providers[j.channel].send({ channel: j.channel, destination: j.destination, message, type }))
      .then((r) => delivery.run(j.nid, j.id, j.channel, j.destination, r?.status ?? 'sent', null, nowIso()))
      .catch((err) => delivery.run(j.nid, j.id, j.channel, j.destination, 'failed', String(err?.message ?? err), nowIso()));
  }
}
