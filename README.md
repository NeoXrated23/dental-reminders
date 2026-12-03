# 🦷 Dental Reminders

Automated WhatsApp appointment reminders for dental clinics.

## Features
- Sends 48h and 2h reminders before appointments
- Patient confirms by replying "1" on WhatsApp
- Front-desk alert 3h before if patient hasn't confirmed
- Web dashboard for managing appointments
- Demo mode for testing without Twilio

## Deploy on Railway
1. Connect GitHub repo to Railway
2. Add environment variables (see `.env.example`)
3. Mount a volume at `/app/data`
4. Generate a domain

## Environment Variables
- `DEMO_MODE` — `true` to log messages instead of sending
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` — from Twilio Console
- `TWILIO_FROM` — Twilio sender (e.g. `whatsapp:+14155238886`)
- `CLINIC_PHONE` — front-desk number for alerts

## Endpoints
- `POST /webhook/appointment` — create appointment
- `POST /api/run-reminders` — trigger reminder check manually
- `POST /webhook/twilio-inbound` — Twilio inbound webhook
- `GET /api/appointments` — list all appointments
- `GET /health` — health check
