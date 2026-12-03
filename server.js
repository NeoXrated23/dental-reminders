require('dotenv').config();
const express = require('express');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const twilio = require('twilio');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const DB_PATH = path.join(__dirname, 'data', 'appointments.json');
const DEMO = process.env.DEMO_MODE === 'true' ||
  !process.env.TWILIO_ACCOUNT_SID ||
  !process.env.TWILIO_AUTH_TOKEN;

const client = DEMO ? null : twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);

function loadDB() {
  if (!fs.existsSync(DB_PATH)) return { appointments: [] };
  try { return JSON.parse(fs.readFileSync(DB_PATH, 'utf8')); }
  catch { return { appointments: [] }; }
}

function saveDB(db) {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

async function sendMessage(to, body) {
  if (DEMO) {
    console.log(`[DEMO] → ${to}: ${body}`);
    return;
  }
  const from = process.env.TWILIO_FROM;
  const toFmt = from.startsWith('whatsapp:') && !to.startsWith('whatsapp:')
    ? `whatsapp:${to}` : to;
  try {
    await client.messages.create({ from, to: toFmt, body });
  } catch (err) {
    console.error('Send error:', err.message);
  }
}

const normalizePhone = p => {
  let s = String(p).replace(/[^\d+]/g, '');
  if (!s.startsWith('+')) s = '+' + s;
  return s;
};

const fmtDate = iso => new Date(iso).toLocaleDateString('ro-RO');
const fmtTime = iso => new Date(iso).toLocaleTimeString('ro-RO',
  { hour: '2-digit', minute: '2-digit' });

async function runReminderCheck() {
  const db = loadDB();
  const now = Date.now();
  let changed = false;

  for (const appt of db.appointments) {
    if (appt.confirmed) continue;
    const hoursUntil = (new Date(appt.appointmentTime).getTime() - now) / 36e5;
    if (hoursUntil <= 0) continue;

    if (!appt.reminder48Sent && hoursUntil <= 48 && hoursUntil > 2) {
      await sendMessage(appt.phone,
        `Buna ziua ${appt.patientName}! Va reamintim de programarea din ${fmtDate(appt.appointmentTime)} la ${fmtTime(appt.appointmentTime)}. Raspundeti "1" pentru confirmare.`);
      appt.reminder48Sent = true;
      changed = true;
    }

    if (!appt.reminder2Sent && hoursUntil <= 2 && hoursUntil > 0) {
      await sendMessage(appt.phone,
        `Buna ziua ${appt.patientName}! Programarea dvs. este in 2 ore (${fmtTime(appt.appointmentTime)}). Raspundeti "1" pentru confirmare.`);
      appt.reminder2Sent = true;
      changed = true;
    }

    if (!appt.alerted && hoursUntil <= 3 && hoursUntil > 0 && process.env.CLINIC_PHONE) {
      await sendMessage(process.env.CLINIC_PHONE,
        `ATENTIE: ${appt.patientName} (${appt.phone}) nu a confirmat programarea de la ${fmtDate(appt.appointmentTime)} ${fmtTime(appt.appointmentTime)}. Sunati pacientul.`);
      appt.alerted = true;
      changed = true;
    }
  }

  if (changed) saveDB(db);
  return { checked: db.appointments.length, changed };
}

app.post('/webhook/appointment', (req, res) => {
  const { patientName, phone, appointmentTime } = req.body;
  if (!patientName || !phone || !appointmentTime) {
    return res.status(400).json({ error: 'Missing patientName, phone, or appointmentTime' });
  }
  const db = loadDB();
  const appt = {
    id: uuidv4(),
    patientName,
    phone: normalizePhone(phone),
    appointmentTime,
    confirmed: false,
    reminder48Sent: false,
    reminder2Sent: false,
    alerted: false,
    createdAt: new Date().toISOString()
  };
  db.appointments.push(appt);
  saveDB(db);
  res.json({ ok: true, appointment: appt });
});

app.get('/api/appointments', (_req, res) => res.json(loadDB().appointments));

app.post('/api/appointments/:id/confirm', (req, res) => {
  const db = loadDB();
  const appt = db.appointments.find(a => a.id === req.params.id);
  if (!appt) return res.status(404).json({ error: 'Not found' });
  appt.confirmed = true;
  saveDB(db);
  res.json({ ok: true });
});

app.post('/webhook/twilio-inbound', async (req, res) => {
  const from = req.body.From || '';
  const body = String(req.body.Body || '').trim().toLowerCase();
  const phone = normalizePhone(from.replace('whatsapp:', ''));
  const db = loadDB();
  const appt = db.appointments
    .filter(a => a.phone === phone && !a.confirmed)
    .sort((a, b) => new Date(a.appointmentTime) - new Date(b.appointmentTime))[0];

  if (appt && (body === '1' || body.includes('confirm') || body.includes('da'))) {
    appt.confirmed = true;
    saveDB(db);
    await sendMessage(from, 'Multumim! Programarea este confirmata. Va asteptam.');
  }
  res.type('text/xml').send('<Response></Response>');
});

app.post('/api/run-reminders', async (_req, res) => {
  const result = await runReminderCheck();
  res.json({ ok: true, ...result });
});

app.get('/health', (_req, res) => res.json({ ok: true, demo: DEMO }));

app.get('/', (_req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="ro">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dental Reminders</title>
<style>
*{box-sizing:border-box}body{font-family:system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem}
h1{font-size:1.4rem}form,.actions{display:flex;gap:.5rem;flex-wrap:wrap;margin:1rem 0;padding:1rem;background:#f5f5f5;border-radius:8px}
input{padding:.5rem;border:1px solid #ccc;border-radius:4px;font-size:1rem}
input[type=text],input[type=tel]{flex:1;min-width:140px}
button{padding:.5rem 1rem;border:0;border-radius:4px;background:#2563eb;color:#fff;font-size:.95rem}
table{width:100%;border-collapse:collapse;font-size:.9rem}th,td{text-align:left;padding:.5rem;border-bottom:1px solid #e5e5e5}
.badge{padding:.15rem .5rem;border-radius:999px;font-size:.75rem}
.confirmed{background:#dcfce7;color:#166534}.pending{background:#fef9c3;color:#854d0e}.overdue{background:#fee2e2;color:#991b1b}
.empty{text-align:center;color:#888;padding:2rem}
</style>
</head>
<body>
<h1>🦷 Dental Reminders</h1>
<form id="f">
<input name="patientName" placeholder="Nume pacient" required>
<input name="phone" type="tel" placeholder="+40712345678" required>
<input name="appointmentTime" type="datetime-local" required>
<button>Adaugă</button>
</form>
<div class="actions"><button onclick="run()">▶ Run reminder check</button></div>
<div id="s" style="color:#2563eb;min-height:1.5rem"></div>
<table><thead><tr><th>Pacient</th><th>Telefon</th><th>Programare</th><th>Status</th><th></th></tr></thead><tbody id="r"></tbody></table>
<script>
const $=id=>document.getElementById(id);
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function load(){
 const a=await(await fetch('/api/appointments')).json();
 $('r').innerHTML=a.length?a.map(x=>{
  const d=new Date(x.appointmentTime),past=d<Date.now();
  const cls=x.confirmed?'confirmed':past?'overdue':'pending';
  const lab=x.confirmed?'Confirmat':past?'Risc no-show':'În așteptare';
  return '<tr><td>'+esc(x.patientName)+'</td><td>'+esc(x.phone)+'</td><td>'+d.toLocaleString('ro-RO')+'</td><td><span class="badge '+cls+'">'+lab+'</span></td><td>'+(x.confirmed?'':'<button onclick="conf(\\''+x.id+'\\')">Confirmă</button>')+'</td></tr>';
 }).join(''):'<tr><td colspan="5" class="empty">Nicio programare.</td></tr>';
}
async function conf(id){await fetch('/api/appointments/'+id+'/confirm',{method:'POST'});load()}
async function run(){$('s').textContent='Rulează...';const d=await(await fetch('/api/run-reminders',{method:'POST'})).json();$('s').textContent='Verificate: '+d.checked}
$('f').onsubmit=async e=>{e.preventDefault();const fd=new FormData(e.target);
 const res=await fetch('/webhook/appointment',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({patientName:fd.get('patientName'),phone:fd.get('phone'),appointmentTime:new Date(fd.get('appointmentTime')).toISOString()})});
 if(res.ok){$('s').textContent='✅ Adăugat';e.target.reset();load()}else{$('s').textContent='❌ Eroare'}
};
load();setInterval(load,15000);
</script>
</body></html>`);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🦷 Dental Reminders on http://localhost:${PORT}`);
  if (DEMO) console.log('⚠️  DEMO MODE — messages logged to console');
  cron.schedule('*/15 * * * *', () => runReminderCheck());
});
