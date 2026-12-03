const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const twilio = require('twilio');
const { createApp, configuration, normalizePhone, appointmentTime } = require('../server');
const { openStore } = require('../store');

const authToken = 'test-twilio-token';
const publicBase = 'https://dental.example';
const password = 'fake-password-for-tests-123';
const headers = { Authorization: 'Basic ' + Buffer.from('receptie:' + password).toString('base64') };
const hoursFromNow = hours => new Date(Date.now() + hours * 3_600_000).toISOString();
const payload = (hours = 3) => ({
  patientName: 'Pacient Test', phone: '0723 456 789', appointmentTime: hoursFromNow(hours), whatsappOptIn: true
});

function tempFolder(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dental-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function fixture(t, options = {}) {
  const cfg = configuration({
    DASHBOARD_PASSWORD: password,
    DEMO_MODE: options.client ? 'false' : 'true',
    PUBLIC_BASE_URL: publicBase,
    TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32),
    TWILIO_AUTH_TOKEN: authToken,
    TWILIO_FROM: 'whatsapp:+40711111111',
    TWILIO_REMINDER_CONTENT_SID: 'HX' + 'b'.repeat(32),
    DATA_DIR: tempFolder(t)
  });
  const store = openStore(cfg.directory, normalizePhone);
  const { app, runReminderCheck } = createApp(cfg, store, options.client);
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const call = (url, method = 'GET', body, authenticated = true) => fetch(origin + url, {
    method,
    headers: {
      ...(authenticated ? headers : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const webhook = (url, body, valid = true) => fetch(origin + url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Twilio-Signature': valid ? twilio.getExpectedTwilioSignature(authToken, publicBase + url, body) : 'invalid'
    },
    body: new URLSearchParams(body)
  });
  const add = async data => {
    const result = await call('/api/appointments', 'POST', data);
    assert.equal(result.status, 201);
    return (await result.json()).appointment;
  };
  return { call, webhook, add, store, runReminderCheck };
}

test('protects patient records and validates dates and local numbers', async t => {
  const { call, add } = await fixture(t);
  assert.throws(() => configuration({}), /DASHBOARD_PASSWORD/);
  assert.equal((await call('/api/appointments', 'GET', undefined, false)).status, 401);
  assert.equal((await call('/webhook/appointment', 'POST', payload(), false)).status, 401);
  assert.equal((await call('/api/run-reminders', 'POST')).status, 415);
  assert.equal((await call('/api/appointments', 'POST', { ...payload(), phone: 'bad-number' })).status, 400);
  const appointment = await add(payload());
  assert.equal(appointment.phone, '+40723456789');
  assert.equal(appointmentTime('2030-01-01T10:00'), '2030-01-01T08:00:00.000Z');
  assert.equal(appointmentTime('2030-03-31T03:30'), null);
  assert.equal(appointmentTime('2030-10-27T03:30'), null);
});

test('serializes reminder checks, records demo attempts and rejects stale edits', async t => {
  const { call, add, runReminderCheck } = await fixture(t);
  const appointment = await add(payload());
  const noConsent = await add({ ...payload(0.5), whatsappOptIn: false });
  await Promise.all([runReminderCheck(), runReminderCheck()]);
  const rows = await (await call('/api/appointments')).json();
  assert.equal(rows.find(a => a.id === appointment.id).messages.reminder48.state, 'simulated');
  assert.equal(rows.find(a => a.id === noConsent.id).messages.reminder2, null);
  assert.equal(rows.find(a => a.id === noConsent.id).needsCall, true);
  const update = { revision: appointment.revision, version: appointment.version, status: 'confirmed' };
  const url = '/api/appointments/' + appointment.id;
  assert.equal((await call(url, 'PATCH', update)).status, 200);
  assert.equal((await call(url, 'PATCH', { ...update, status: 'cancelled' })).status, 409);
});

test('uses signed delivery callbacks and ties replies to one appointment revision', async t => {
  const messages = [];
  const client = { messages: { async create(options) {
    const sid = 'SM' + String(messages.length + 1).padStart(32, '0');
    messages.push({ ...options, sid });
    return { sid, status: 'queued' };
  } } };
  const { call, webhook, add, store, runReminderCheck } = await fixture(t, { client });
  const older = await add(payload(3));
  const later = await add(payload(5));
  await runReminderCheck();
  assert.equal(messages.length, 2);
  assert.ok(messages[0].contentSid.startsWith('HX'));
  const deliveryUrl = new URL(messages[1].statusCallback);
  const callback = { MessageSid: messages[1].sid, MessageStatus: 'delivered' };
  assert.equal((await webhook(deliveryUrl.pathname + deliveryUrl.search, callback, false)).status, 403);
  assert.equal((await webhook(deliveryUrl.pathname + deliveryUrl.search, callback)).status, 204);
  await webhook(deliveryUrl.pathname + deliveryUrl.search, { ...callback, MessageStatus: 'sent' });
  assert.equal(store.getMessage(later, 'reminder48').state, 'delivered');

  const url = '/webhook/twilio-inbound';
  const reply = { From: 'whatsapp:' + later.phone, ButtonPayload: 'confirm', OriginalRepliedMessageSid: messages[1].sid, MessageSid: 'SM' + 'a'.repeat(32) };
  await webhook(url, { ...reply, From: 'whatsapp:+40755555555', MessageSid: 'SM' + 'b'.repeat(32) });
  assert.equal(store.get(later.id).status, 'pending');
  await webhook(url, reply);
  assert.equal(store.get(later.id).status, 'confirmed');
  assert.equal(store.get(older.id).status, 'pending');
  await webhook(url, { ...reply, ButtonPayload: 'reschedule', MessageSid: 'SM' + 'd'.repeat(32) });
  assert.equal(store.get(later.id).status, 'reschedule_requested');
  await webhook(url, reply);
  assert.equal(store.get(later.id).status, 'reschedule_requested');

  const current = store.get(later.id);
  const patch = { version: current.version, revision: current.revision, appointment: payload(6) };
  assert.equal((await call('/api/appointments/' + later.id, 'PATCH', patch)).status, 200);
  await webhook(url, { ...reply, ButtonPayload: 'cancel', MessageSid: 'SM' + 'c'.repeat(32) });
  assert.equal(store.get(later.id).status, 'pending');
  await webhook(url, { ...reply, ButtonPayload: 'cancel',
    MessageSid: 'SM' + 'e'.repeat(32), OriginalRepliedMessageSid: messages[0].sid });
  assert.equal(store.get(older.id).status, 'cancelled');
});

test('distinguishes rejection, rate limiting, and uncertain sends without duplicating requests', async t => {
  const attempts = [];
  const client = { messages: { async create(options) {
    attempts.push(options.to);
    const outcomes = [
      { status: 400, code: 63016 },
      { status: 429, code: 20429 },
      { code: 'ETIMEDOUT' }
    ];
    throw outcomes[attempts.length - 1];
  } } };
  const { add, store, runReminderCheck } = await fixture(t, { client });
  const rejected = await add(payload());
  const throttled = await add(payload());
  const uncertain = await add(payload());
  await runReminderCheck();
  await runReminderCheck();
  assert.equal(attempts.length, 3);
  assert.equal(store.getMessage(rejected, 'reminder48').state, 'failed');
  assert.equal(store.getMessage(throttled, 'reminder48').state, 'retry');
  assert.equal(store.getMessage(uncertain, 'reminder48').state, 'unknown');
});

test('imports existing appointments once and retains SQLite changes across starts', t => {
  const directory = tempFolder(t);
  const existing = { ...payload(), id: 'existing', confirmed: true, reminder48Sent: true };
  fs.writeFileSync(path.join(directory, 'appointments.json'), JSON.stringify({ appointments: [existing] }));
  const first = openStore(directory, normalizePhone);
  const imported = first.get(existing.id);
  assert.equal(imported.status, 'confirmed');
  assert.equal(imported.whatsappOptIn, false);
  assert.equal(first.getMessage(imported, 'reminder48').state, 'legacy');
  first.put({ ...imported, status: 'cancelled' });
  first.close();
  const second = openStore(directory, normalizePhone);
  try {
    assert.equal(second.list().length, 1);
    assert.equal(second.get(existing.id).status, 'cancelled');
  } finally {
    second.close();
  }
});
