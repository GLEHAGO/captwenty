# CapTwenty — Fast Video (< 20 MB) & Photo Compressor

A 100% browser-based video and photo compressor designed to free up phone and device storage at **\$0 hosting cost**.

- **Videos (< 20 MB MP4, 10×–40× faster):** Uses browser-native **WebCodecs** (`mediabunny`) GPU hardware acceleration (Apple VideoToolbox, NVENC, QuickSync, Android MediaCodec) with automatic `FFmpeg.wasm` fallback for exotic formats.
- **Mobile Photos (Save up to 90%):** Native on-device photo compression (JPEG / WebP, Auto-optimize 2048px max edge or Keep original resolution) — shrinks 6–12 MB phone photos in milliseconds.
- **Free vs. Email-Unlocked Tiers:**
  - **Free:** 1 file at a time, up to 2 compressions per day.
  - **Free Email Unlock:** Batch compress up to **10 videos or 10 photos in one go** (with instant 1-click `.zip` download) + unlimited daily compressions.
- **Private by design:** Media files never leave the user's device.

## Run Locally

```bash
npm install
npm run dev
```

Run all unit tests:

```bash
npm test
```

## Connecting Your Mailing List Later

Set `VITE_SIGNUP_ENDPOINT` (in `.env` locally or as a GitHub Actions Repository Variable/Secret) to forward email unlocks to any mailing list webhook or endpoint (MailerLite, Kit/ConvertKit, Brevo, Mailchimp, Formspree, Google Sheets):

```bash
VITE_SIGNUP_ENDPOINT=https://your-webhook-or-form-endpoint
```

Each signup sends a JSON `POST` payload: `{ email, marketingOptIn, reason, source: "captwenty", unlockedAt }`.

## Deploy for \$0 (GitHub Pages Included)

Every push to `main` runs `.github/workflows/deploy.yml` to test, build `dist/`, and deploy automatically to `https://glehago.github.io/captwenty/`.
