# Dental Reminders

Programări și remindere WhatsApp pentru recepția unei clinici stomatologice. Panoul funcționează pe telefon și afișează programările de azi, pacienții de sunat și starea mesajelor.

## Pornire

1. Folosește Node.js 24 și instalează dependențele cu `npm ci`.
2. Copiază `.env.example` în `.env`. Setează `DASHBOARD_PASSWORD` la o parolă aleatorie de cel puțin 20 de caractere, apoi păstrează `DEMO_MODE=true`.
3. Rulează `npm start` și deschide `http://localhost:3000`. Browserul va cere utilizatorul și parola. Utilizatorul implicit este `receptie`.
4. Rulează `npm test` pentru testele automate.

## Railway

- Montează un volum persistent la `/app/data`, setează `DATA_DIR=/app/data` și păstrează o singură replică. Dacă instalarea existentă folosește un alt director sau volum, indică directorul care conține `appointments.json`.
- SQLite importă o singură dată programările din fișierul existent și păstrează JSON-ul ca copie. Verifică numărul de programări după migrare. Datele noi se scriu în SQLite, deci o revenire la vechiul cod nu va vedea modificările făcute după migrare.
- Configurează parola și utilizatorul în Railway Variables și accesează panoul prin HTTPS. Configurează `/health` pentru verificarea serviciului.
- Folosește date fictive în demo. Bifează opțiunea WhatsApp numai pentru pacienții care au optat pentru mesaje.

## Activarea WhatsApp

1. Configurează un expeditor WhatsApp Twilio și un șablon aprobat de tip `twilio/quick-reply`. Folosește variabila `{{1}}` pentru data și ora din România. Configurează butoanele cu ID-urile exacte `confirm`, `cancel` și `reschedule`. Exemplu de text: „Bună ziua! Vă reamintim de programarea din {{1}} la clinica noastră. Vă rugăm să ne comunicați dacă puteți ajunge.”
2. Setează `PUBLIC_BASE_URL` la originea HTTPS, apoi `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` (format `whatsapp:+40…`) și `TWILIO_REMINDER_CONTENT_SID`.
3. În Twilio, configurează webhook-ul de mesaje primite ca POST la `PUBLIC_BASE_URL/webhook/twilio-inbound`. Aplicația setează URL-ul pentru starea livrării la fiecare mesaj. Webhook-urile folosesc semnătura Twilio. Acțiunile din butoane se leagă de mesajul original și de versiunea programării.
4. Pentru o alertă WhatsApp către recepție, setează `CLINIC_PHONE` și `TWILIO_ALERT_CONTENT_SID` pentru un șablon aprobat cu aceeași variabilă de dată. Lista **De sunat** funcționează și fără alerta WhatsApp. Setează `ALERT_MINUTES=0` pentru a dezactiva pragul bazat pe timp.
5. Activează `DEMO_MODE=false` și verifică livrarea și răspunsul cu un număr de test înainte de pilot. Mesajele simulate rămân marcate ca simulate. Creează o programare nouă pentru testul live.

Verificarea automată rulează la fiecare minut. Reminderele se activează la 48 h și 2 h pentru programările neconfirmate. Alerta pentru recepție este implicit la 60 de minute. Reîncercările automate se fac pentru răspunsurile Twilio 429. Un rezultat necunoscut ajunge în **De sunat** și poate fi actualizat de callback-ul Twilio. Astfel, o întrerupere în timpul trimiterii nu declanșează automat un mesaj duplicat.

## API

Panoul și rutele pentru programări folosesc autentificare HTTP Basic prin HTTPS. Cererile de modificare trebuie să trimită `Content-Type: application/json`.

- `POST /api/appointments` sau `POST /webhook/appointment` creează o programare.
- `GET /api/appointments` listează programările și starea mesajelor.
- `PATCH /api/appointments/:id` actualizează datele sau starea. Trimite câmpurile `version` și `revision` citite din listă.
- `POST /api/run-reminders` rulează verificarea manual.
- `GET /health` verifică serviciul.
