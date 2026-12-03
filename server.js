require('dotenv').config({ quiet: true });
const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const { DateTime } = require('luxon');
const twilio = require('twilio');
const { openStore } = require('./store');

const ZONE = 'Europe/Bucharest';
const HOUR = 60 * 60 * 1000;
const KINDS = ['reminder48', 'reminder2', 'alert'];
const ACTIONS = { confirm: 'confirmed', cancel: 'cancelled', reschedule: 'reschedule_requested' };
const STAFF_STATUSES = new Set(['pending', 'confirmed', 'cancelled', 'reschedule_requested', 'attended', 'no_show']);
const DELIVERY_ORDER = { accepted: 1, sent: 2, failed: 3, delivered: 4, read: 5 };

function normalizePhone(phone) {
  if (typeof phone !== 'string' || !/^\+?[\d ().-]{7,30}$/.test(phone.trim())) return null;
  let compact = phone.trim().replace(/[ ().-]/g, '');
  if (compact.startsWith('00')) compact = '+' + compact.slice(2);
  if (/^0\d{9}$/.test(compact)) compact = '+40' + compact.slice(1);
  if (/^40\d{9}$/.test(compact)) compact = '+' + compact;
  return /^\+[1-9]\d{7,14}$/.test(compact) ? compact : null;
}

function appointmentTime(input) {
  if (typeof input !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(input)) return null;
  const parsed = DateTime.fromISO(input, { zone: ZONE, setZone: true });
  if (!parsed.isValid) return null;
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(input)) {
    if (parsed.toFormat("yyyy-MM-dd'T'HH:mm") !== input.slice(0, 16) || parsed.getPossibleOffsets().length > 1) return null;
  }
  return parsed.toUTC().toISO();
}

function configuration(env) {
  if (!env.DASHBOARD_PASSWORD || env.DASHBOARD_PASSWORD.length < 20) {
    throw new Error('DASHBOARD_PASSWORD must contain at least 20 characters');
  }
  const alertMinutes = Number(env.ALERT_MINUTES ?? 60);
  if (!Number.isInteger(alertMinutes) || alertMinutes < 0 || alertMinutes > 2880) {
    throw new Error('ALERT_MINUTES must be an integer from 0 to 2880');
  }
  const demo = env.DEMO_MODE !== 'false';
  const baseUrl = env.PUBLIC_BASE_URL?.replace(/\/$/, '');
  const clinicPhone = normalizePhone(env.CLINIC_PHONE ?? '');
  const reminderTemplate = env.TWILIO_REMINDER_CONTENT_SID;
  const alertTemplate = env.TWILIO_ALERT_CONTENT_SID;
  if (!demo) {
    const base = new URL(baseUrl ?? 'http://localhost');
    if (base.protocol !== 'https:' || base.origin !== baseUrl ||
        !/^AC[a-f\d]{32}$/i.test(env.TWILIO_ACCOUNT_SID ?? '') ||
        !env.TWILIO_AUTH_TOKEN ||
        !normalizePhone((env.TWILIO_FROM ?? '').replace(/^whatsapp:/, '')) ||
        !env.TWILIO_FROM.startsWith('whatsapp:') ||
        !/^HX[a-f\d]{32}$/i.test(reminderTemplate ?? '') ||
        (env.CLINIC_PHONE && (!clinicPhone || !/^HX[a-f\d]{32}$/i.test(alertTemplate ?? '')))) {
      throw new Error('Live WhatsApp configuration is incomplete. See .env.example.');
    }
  }
  return {
    demo, baseUrl, clinicPhone, reminderTemplate, alertTemplate, alertMinutes,
    accountSid: env.TWILIO_ACCOUNT_SID, authToken: env.TWILIO_AUTH_TOKEN, from: env.TWILIO_FROM,
    username: env.DASHBOARD_USER || 'receptie', password: env.DASHBOARD_PASSWORD,
    directory: env.DATA_DIR || path.join(__dirname, 'data')
  };
}

const digest = value => crypto.createHash('sha256').update(value).digest();
const future = appointment => Date.parse(appointment.appointmentTime) > Date.now();
const format = instant => DateTime.fromISO(instant, { zone: ZONE }).toFormat('dd.MM.yyyy, HH:mm');
const safeError = value => /^\d{3,8}$/.test(String(value ?? '')) ? String(value) : null;

function createApp(config, store, client) {
  const app = express();
  app.disable('x-powered-by');
  const expectedCredentials = digest(`${config.username}:${config.password}`);
  const dashboardFile = path.join(__dirname, 'public', 'index.html');
  let running = false;

  function authenticate(req, res, next) {
    res.set('Cache-Control', 'no-store');
    const header = req.get('authorization') ?? '';
    const credentials = header.startsWith('Basic ') ? Buffer.from(header.slice(6), 'base64') : '';
    if (crypto.timingSafeEqual(digest(credentials), expectedCredentials)) return next();
    res.set('WWW-Authenticate', 'Basic realm="Dental Reminders", charset="UTF-8"');
    return res.status(401).json({ error: 'Autentificare necesară.' });
  }

  function signedWebhook(req, res, next) {
    if (config.demo) return res.sendStatus(404);
    if (!req.is('application/x-www-form-urlencoded')) return res.sendStatus(415);
    const signature = req.get('x-twilio-signature') ?? '';
    if (!twilio.validateRequest(config.authToken, signature, config.baseUrl + req.originalUrl, req.body)) {
      return res.sendStatus(403);
    }
    return next();
  }

  function patchDelivery(message, sid, status, error) {
    if (!/^SM[a-f\d]{32}$/i.test(sid ?? '') || (message.sid && message.sid !== sid)) return;
    const mapped = { queued: 'accepted', accepted: 'accepted', sending: 'accepted', sent: 'sent',
      delivered: 'delivered', read: 'read', undelivered: 'failed', failed: 'failed', canceled: 'failed' }[status];
    if (!mapped || DELIVERY_ORDER[mapped] < (DELIVERY_ORDER[message.state] ?? 0)) return;
    store.updateMessage(message, { sid, state: mapped, error: mapped === 'failed' ? safeError(error) : null });
  }

  async function send(appointment, kind) {
    let message = store.getMessage(appointment, kind);
    if (!message) {
      store.addMessage(crypto.randomUUID(), appointment, kind, 'pending');
      message = store.getMessage(appointment, kind);
    }
    if (!['pending', 'retry'].includes(message.state) || message.retry_at > Date.now()) return;
    if (config.demo) {
      store.updateMessage(message, { state: 'simulated' });
      return;
    }
    store.updateMessage(message, { state: 'sending', attempts: message.attempts + 1 });
    const alert = kind === 'alert';
    try {
      const result = await client.messages.create({
        from: config.from,
        to: 'whatsapp:' + (alert ? config.clinicPhone : appointment.phone),
        contentSid: alert ? config.alertTemplate : config.reminderTemplate,
        contentVariables: JSON.stringify({ 1: format(appointment.appointmentTime) }),
        statusCallback: config.baseUrl + '/webhook/twilio-status?id=' + message.id
      });
      const current = store.byMessageId(message.id);
      patchDelivery(current, result.sid, result.status ?? 'accepted', result.errorCode);
      const updated = store.byMessageId(message.id);
      if (updated.state === 'sending') store.updateMessage(updated, { state: 'unknown' });
    } catch (error) {
      const current = store.byMessageId(message.id);
      if (current.state !== 'sending') return;
      const retry = error.status === 429 && current.attempts < 3;
      const rejected = Number.isInteger(error.status) && error.status >= 400 && error.status < 500 && error.status !== 408;
      store.updateMessage(current, {
        state: retry ? 'retry' : rejected ? 'failed' : 'unknown',
        retry_at: retry ? Date.now() + current.attempts * 60_000 : 0,
        error: safeError(error.code)
      });
    }
  }

  async function runReminderCheck() {
    if (running) return { running: true };
    running = true;
    try {
      const appointments = store.list();
      for (const { id } of appointments) {
        for (const kind of KINDS) {
          const appointment = store.get(id);
          if (!appointment || appointment.status !== 'pending') break;
          const until = Date.parse(appointment.appointmentTime) - Date.now();
          if (!Number.isFinite(until) || until <= 0) break;
          if (kind === 'alert') {
            if (config.clinicPhone && until <= config.alertMinutes * 60_000) await send(appointment, kind);
          } else if (appointment.whatsappOptIn && (kind === 'reminder48' ? until <= 48 * HOUR && until > 2 * HOUR : until <= 2 * HOUR)) {
            await send(appointment, kind);
          }
        }
      }
      return { checked: appointments.length };
    } finally {
      running = false;
    }
  }

  function validation(body) {
    const name = typeof body.patientName === 'string' ? body.patientName.trim() : '';
    const phone = normalizePhone(body.phone);
    const time = appointmentTime(body.appointmentTime);
    if (!name || name.length > 120 || !phone || !time || Date.parse(time) <= Date.now()) return null;
    return { patientName: name, phone, appointmentTime: time, whatsappOptIn: body.whatsappOptIn === true };
  }

  function createAppointment(req, res) {
    const fields = validation(req.body ?? {});
    if (!fields) return res.status(400).json({ error: 'Verifică numele, telefonul și data viitoare. Pentru o oră ambiguă, trimite data cu offset explicit.' });
    const appointment = { ...fields, id: crypto.randomUUID(), status: 'pending', revision: 1, createdAt: new Date().toISOString() };
    store.put(appointment);
    return res.status(201).json({ ok: true, appointment: store.get(appointment.id) });
  }

  function updateAppointment(req, res) {
    const appointment = store.get(req.params.id);
    if (!appointment) return res.sendStatus(404);
    if (req.body?.revision !== appointment.revision || req.body?.version !== (appointment.version ?? 0)) {
      return res.status(409).json({ error: 'Programarea s-a schimbat. Reîncarcă lista și încearcă din nou.' });
    }
    const fields = req.body.appointment;
    if (fields) {
      const next = validation(fields);
      if (!next) return res.status(400).json({ error: 'Verifică numele, telefonul și data viitoare.' });
      const changed = next.appointmentTime !== appointment.appointmentTime || next.phone !== appointment.phone;
      const rebooked = changed || ['cancelled', 'reschedule_requested', 'no_show', 'attended'].includes(appointment.status);
      const replacement = rebooked ? { status: 'pending', revision: appointment.revision + 1, legacyReply: false } : {};
      store.put({ ...appointment, ...next, ...replacement });
    } else {
      const status = req.body.status;
      if (!STAFF_STATUSES.has(status) ||
          (['attended', 'no_show'].includes(status) && future(appointment)) ||
          (['pending', 'confirmed', 'reschedule_requested'].includes(status) && !future(appointment)) ||
          (appointment.status === 'cancelled' && status !== 'cancelled')) {
        return res.status(400).json({ error: 'Starea aleasă nu se aplică acestei programări.' });
      }
      store.put({ ...appointment, status });
    }
    return res.json({ ok: true });
  }

  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    next();
  });
  app.get('/health', (_req, res) => res.json({ ok: true, demo: config.demo }));
  const form = express.urlencoded({ extended: false, limit: '32kb' });
  app.post('/webhook/twilio-status', form, signedWebhook, (req, res) => {
    const message = typeof req.query.id === 'string' ? store.byMessageId(req.query.id) : null;
    if (message) patchDelivery(message, req.body.MessageSid, req.body.MessageStatus, req.body.ErrorCode);
    res.sendStatus(204);
  });
  app.post('/webhook/twilio-inbound', form, signedWebhook, (req, res) => {
    const phone = normalizePhone(String(req.body.From ?? '').replace(/^whatsapp:/, ''));
    const action = Object.hasOwn(ACTIONS, req.body.ButtonPayload) ? ACTIONS[req.body.ButtonPayload] : null;
    if (phone && /^(SM|MM)[a-f\d]{32}$/i.test(req.body.MessageSid ?? '')) {
      store.applyInbound(req.body.MessageSid, () => {
        if (action && typeof req.body.OriginalRepliedMessageSid === 'string') {
          const message = store.bySid(req.body.OriginalRepliedMessageSid);
          const appointment = message && message.kind !== 'alert' && store.get(message.appointment_id);
          if (appointment && appointment.revision === message.revision && appointment.phone === phone &&
              future(appointment) && appointment.status !== action &&
              ['pending', 'confirmed', 'reschedule_requested'].includes(appointment.status)) {
            store.put({ ...appointment, status: action, legacyReply: false });
          }
        } else if (String(req.body.Body ?? '').trim() === '1' && !req.body.ButtonPayload) {
          const matches = store.list().filter(a => a.phone === phone && future(a) && ['pending', 'confirmed'].includes(a.status));
          if (matches.length === 1 && matches[0].legacyReply && matches[0].status === 'pending') {
            store.put({ ...matches[0], status: 'confirmed', legacyReply: false });
          }
        }
      });
    }
    res.type('text/xml').send('<Response></Response>');
  });

  app.use(authenticate);
  app.use((req, res, next) => {
    if (['POST', 'PATCH'].includes(req.method) && !req.is('application/json')) {
      return res.status(415).json({ error: 'Trimite application/json.' });
    }
    return next();
  });
  app.use(express.json({ limit: '32kb' }));
  app.get('/', (_req, res) => res.sendFile(dashboardFile));
  app.get('/api/appointments', (_req, res) => {
    res.json(store.list().map(appointment => {
      const messages = Object.fromEntries(KINDS.map(kind => {
        const message = store.getMessage(appointment, kind);
        return [kind, message ? { state: message.state, error: message.error } : null];
      }));
      const until = Date.parse(appointment.appointmentTime) - Date.now();
      const messageProblem = Object.values(messages).some(message => ['failed', 'unknown'].includes(message?.state));
      const needsCall = until > 0 && (appointment.status === 'reschedule_requested' ||
        (appointment.status === 'pending' && (until <= config.alertMinutes * 60_000 || messageProblem)));
      return { ...appointment, confirmed: appointment.status === 'confirmed', messages, needsCall };
    }));
  });
  app.post(['/webhook/appointment', '/api/appointments'], createAppointment);
  app.patch('/api/appointments/:id', updateAppointment);
  app.post('/api/appointments/:id/confirm', (req, res) => {
    const appointment = store.get(req.params.id);
    if (!appointment) return res.sendStatus(404);
    req.body = { revision: appointment.revision, version: appointment.version ?? 0, status: 'confirmed' };
    return updateAppointment(req, res);
  });
  app.post('/api/run-reminders', async (_req, res, next) => {
    try {
      res.json({ ok: true, ...await runReminderCheck() });
    } catch (error) {
      next(error);
    }
  });
  app.use(express.static(path.join(__dirname, 'public'), { index: false }));
  app.use((error, _req, res, _next) => {
    const status = error.status >= 400 && error.status < 500 ? error.status : 500;
    if (status === 500) console.error('Request failed:', error.code ?? error.name);
    res.status(status).json({ error: status === 500 ? 'Eroare internă.' : 'Cerere invalidă.' });
  });
  return { app, runReminderCheck };
}

if (require.main === module) {
  const config = configuration(process.env);
  const store = openStore(config.directory, normalizePhone);
  const client = config.demo ? null : twilio(config.accountSid, config.authToken, { timeout: 15_000 });
  const { app, runReminderCheck } = createApp(config, store, client);
  const tick = () => runReminderCheck().catch(error => console.error('Reminder check failed:', error.code ?? error.name));
  app.listen(process.env.PORT || 3000, () => {
    console.log(`Dental Reminders ready (${config.demo ? 'demo' : 'live'})`);
    setInterval(tick, 60_000);
    tick();
  });
}

module.exports = { createApp, configuration, normalizePhone, appointmentTime };
