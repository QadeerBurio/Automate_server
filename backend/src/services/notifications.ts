import nodemailer from 'nodemailer';
import { SOCKET_EVENTS } from '@devos/shared';
import { env } from '../config/env.js';
import { filter, Notification, User } from '../models/index.js';
import { broadcast } from './activity.js';
import { logger } from '../utils/index.js';

export type NotifyLevel = 'info' | 'success' | 'warning' | 'error';

const transport = env.SMTP_URL ? nodemailer.createTransport(env.SMTP_URL) : undefined;

/**
 * Dashboard + browser (via socket) always; email and Telegram when configured.
 * Delivery failures are logged, never thrown into the orchestrator.
 */
export async function notify(n: { title: string; message: string; level?: NotifyLevel; taskId?: unknown }): Promise<void> {
  const doc = await Notification.create(filter({ ...n, level: n.level ?? 'info' }));
  broadcast(SOCKET_EVENTS.notification, doc.toJSON());
  const link = n.taskId ? `${env.PUBLIC_URL}/tasks/${String(n.taskId)}` : env.PUBLIC_URL;

  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: `${n.title}\n${n.message}\n${link}` }),
    })
      .then((r) => {
        if (!r.ok) logger.warn({ status: r.status }, 'telegram notification failed');
      })
      .catch((err) => logger.warn({ err }, 'telegram notification failed'));
  }

  if (transport && env.NOTIFY_EMAIL_FROM && (n.level === 'error' || n.level === 'warning' || n.level === 'success')) {
    const admins = await User.find({ role: { $in: ['admin', 'developer'] } }, { email: 1 }).lean();
    if (admins.length) {
      transport
        .sendMail({ from: env.NOTIFY_EMAIL_FROM, to: admins.map((u) => u.email), subject: `[DevOS] ${n.title}`, text: `${n.message}\n\n${link}` })
        .catch((err) => logger.warn({ err }, 'email notification failed'));
    }
  }
}
