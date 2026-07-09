# Secure Audio Call

Static HTML/CSS/JS audio-call app. No database tables and no Supabase SQL setup.

## How It Works

- Supabase Realtime relays encrypted room messages.
- The room key derives an AES-GCM encryption key in the browser.
- WebRTC carries the audio stream and encrypts media between peers.
- Nothing is written to a database by this app.

## Use

1. Open `index.html`.
2. Enter your name.
3. Click **Create room**.
4. Copy the invite, which includes the room code and call key.
5. Share the invite privately.
6. The other person pastes it into **Invite code** and clicks **Join**.
7. Both people click **Start audio**.

The app uses its realtime connection internally. Do not put a service-role key in this app.
