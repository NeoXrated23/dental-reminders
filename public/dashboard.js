const $ = id => document.getElementById(id);
const zone = 'Europe/Bucharest';
const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
const clockFormat = new Intl.DateTimeFormat('ro-RO', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dateLabel = new Intl.DateTimeFormat('ro-RO', { timeZone: zone, weekday: 'long', month: 'long', day: 'numeric' });
const labels = {
  pending: 'În așteptare', confirmed: 'Confirmată', cancelled: 'Anulată',
  reschedule_requested: 'Vrea reprogramare', attended: 'Prezent', no_show: 'Neprezentat'
};
const delivery = {
  accepted: 'Acceptat de Twilio', sent: 'Trimis', delivered: 'Livrat', read: 'Citit', failed: 'Eșuat',
  retry: 'Se va reîncerca', sending: 'În curs', unknown: 'Rezultat necunoscut', simulated: 'Simulat',
  pending: 'În așteptare', legacy: 'Migrat, livrarea necunoscută'
};
const form = $('appointment-form');
let filter = 'today';
let appointments = [];
let editing = null;
let loading = false;
let reloadRequested = false;

function node(tag, text, className) {
  const item = document.createElement(tag);
  if (text) item.textContent = text;
  if (className) item.className = className;
  return item;
}

async function request(path, method = 'GET', body) {
  const options = method === 'GET' ? {} : {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {})
  };
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? 'Cererea nu a reușit. Încearcă din nou.');
  return data;
}

const time = a => new Date(a.appointmentTime);
const upcoming = a => time(a).getTime() > Date.now();
const localInputTime = a => dayFormat.format(time(a)) + 'T' + clockFormat.format(time(a));

function action(label, handler) {
  const button = node('button', label, 'secondary');
  button.type = 'button';
  button.addEventListener('click', () => handler(button));
  return button;
}

function edit(appointment = null) {
  editing = appointment;
  form.reset();
  $('form-error').textContent = '';
  $('form-title').textContent = appointment ? 'Editează programarea' : 'Programare nouă';
  if (appointment) {
    for (const key of ['patientName', 'phone']) form.elements[key].value = appointment[key];
    form.elements.whatsappOptIn.checked = appointment.whatsappOptIn;
    if (Number.isFinite(time(appointment).getTime())) {
      form.elements.appointmentTime.value = localInputTime(appointment);
    }
  }
  $('editor').showModal();
}

function version(appointment) {
  return { revision: appointment.revision, version: appointment.version ?? 0 };
}

async function setStatus(appointment, status, button) {
  button.disabled = true;
  $('status').textContent = '';
  try {
    await request('/api/appointments/' + encodeURIComponent(appointment.id), 'PATCH', { ...version(appointment), status });
    await load();
  } catch (error) {
    $('status').textContent = error.message;
    button.disabled = false;
  }
}

function card(a) {
  const item = node('article', null, 'card');
  const body = node('div');
  const meta = node('p', null, 'meta');
  meta.append(document.createTextNode(Number.isFinite(time(a).getTime()) ?
    dateLabel.format(time(a)) + ' · ' + clockFormat.format(time(a)) + ' · ' : 'Dată invalidă · '));
  const phone = node('a', a.phone);
  if (/^\+[1-9]\d{7,14}$/.test(a.phone)) phone.href = 'tel:' + a.phone;
  meta.append(phone);
  body.append(node('h2', a.patientName), meta);
  const badge = node('span', labels[a.status], 'badge');
  badge.dataset.state = a.status;
  item.append(body, badge);

  const actions = node('div', null, 'actions');
  if (upcoming(a) && ['pending', 'confirmed', 'reschedule_requested'].includes(a.status)) {
    if (a.status === 'pending') actions.append(action('Confirmă', button => setStatus(a, 'confirmed', button)));
    actions.append(action(a.status === 'reschedule_requested' ? 'Reprogramează' : 'Editează', () => edit(a)));
    actions.append(action('Anulează', button => {
      if (window.confirm('Anulezi această programare?')) setStatus(a, 'cancelled', button);
    }));
  } else if (['pending', 'confirmed', 'reschedule_requested'].includes(a.status)) {
    actions.append(action('Prezent', button => setStatus(a, 'attended', button)));
    actions.append(action('Neprezentat', button => setStatus(a, 'no_show', button)));
  } else if (a.status === 'cancelled') {
    actions.append(action('Reprogramează', () => edit(a)));
  }
  if (actions.childElementCount) item.append(actions);

  const details = node('details');
  details.append(node('summary', 'Starea mesajelor'));
  if (!a.whatsappOptIn) details.append(node('p', 'Pacientul nu a optat pentru mesaje WhatsApp.'));
  for (const [kind, label] of [['reminder48', 'Reminder 48 h'], ['reminder2', 'Reminder 2 h'], ['alert', 'Alertă recepție']]) {
    const message = a.messages[kind];
    const state = message ? (delivery[message.state] ?? message.state) : '—';
    details.append(node('p', label + ' · ' + state + (message?.error ? ' (' + message.error + ')' : '')));
  }
  item.append(details);
  return item;
}

function render() {
  const now = new Date();
  const today = dayFormat.format(now);
  $('today').textContent = dateLabel.format(now);
  const calls = appointments.filter(appointment => appointment.needsCall);
  $('call-count').textContent = calls.length ? String(calls.length) : '';
  const shown = {
    today: () => appointments.filter(a => Number.isFinite(time(a).getTime()) && dayFormat.format(time(a)) === today),
    calls: () => calls,
    upcoming: () => appointments.filter(a => upcoming(a) && a.status !== 'cancelled'),
    history: () => appointments.filter(a => !upcoming(a) || a.status === 'cancelled').reverse()
  }[filter]();
  const openIds = new Set([...$('appointments').querySelectorAll('details[open]')].map(detail => detail.parentElement.dataset.id));
  const focused = document.activeElement;
  const focusedCard = focused?.closest('article');
  const focusedIndex = focusedCard ? [...focusedCard.querySelectorAll('button,a[href],summary')].indexOf(focused) : -1;
  const cards = shown.map(appointment => {
    const item = card(appointment);
    item.dataset.id = appointment.id;
    item.querySelector('details').open = openIds.has(appointment.id);
    return item;
  });
  $('appointments').replaceChildren(...(cards.length ? cards : [node('p', 'Nicio programare în această listă.', 'empty')]));
  if (focusedIndex >= 0) cards.find(item => item.dataset.id === focusedCard.dataset.id)
    ?.querySelectorAll('button,a[href],summary')[focusedIndex]?.focus({ preventScroll: true });
}

async function load() {
  if (loading) {
    reloadRequested = true;
    return;
  }
  loading = true;
  try {
    const incoming = await request('/api/appointments');
    appointments = incoming.sort((a, b) => time(a) - time(b));
    $('status').textContent = '';
    render();
  } catch (error) {
    $('status').textContent = error.message;
  } finally {
    loading = false;
    if (reloadRequested) {
      reloadRequested = false;
      load();
    }
  }
}

$('filters').addEventListener('click', event => {
  const button = event.target.closest('button[data-filter]');
  if (!button) return;
  filter = button.dataset.filter;
  for (const option of $('filters').querySelectorAll('button')) option.setAttribute('aria-pressed', String(option === button));
  render();
});
$('new').addEventListener('click', () => edit());
$('dismiss').addEventListener('click', () => $('editor').close());
form.addEventListener('submit', async event => {
  event.preventDefault();
  const input = new FormData(form);
  const enteredTime = input.get('appointmentTime');
  const preserveTime = editing && Number.isFinite(time(editing).getTime()) && enteredTime === localInputTime(editing);
  const appointment = {
    patientName: input.get('patientName'), phone: input.get('phone'),
    appointmentTime: preserveTime ? editing.appointmentTime : enteredTime, whatsappOptIn: input.has('whatsappOptIn')
  };
  $('form-error').textContent = '';
  $('save').disabled = true;
  try {
    if (editing) {
      await request('/api/appointments/' + encodeURIComponent(editing.id), 'PATCH', { ...version(editing), appointment });
    } else {
      await request('/api/appointments', 'POST', appointment);
    }
    $('editor').close();
    await load();
  } catch (error) {
    if ($('editor').open) $('form-error').textContent = error.message;
  } finally {
    $('save').disabled = false;
  }
});
$('refresh').addEventListener('click', async () => {
  $('refresh').disabled = true;
  try {
    await request('/api/run-reminders', 'POST');
    await load();
  } catch (error) {
    $('status').textContent = error.message;
  } finally {
    $('refresh').disabled = false;
  }
});
request('/health').then(data => { $('demo').hidden = !data.demo; }).catch(() => {});
load();
setInterval(() => { if (!document.hidden) load(); }, 30_000);
