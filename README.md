# CapTwenty — Compress Any Video Under 20 MB

A 100% browser-based video compressor that guarantees universal **MP4 (H.264 + AAC)** output strictly under **20 MB** while preserving maximum visual quality.

- **10×–40× faster with GPU hardware acceleration** — uses browser-native **WebCodecs** (`mediabunny`) to encode H.264/AAC MP4 directly on the device's GPU (Apple VideoToolbox, NVENC, QuickSync, Android MediaCodec) with instant startup, automatically falling back to self-hosted `FFmpeg.wasm` for older browsers or exotic containers (like AVI/WMV).
- **\$0 hosting & compute cost** — runs 100% locally in the user's browser on static hosting (no backend, no custom COOP/COEP headers required).
- **Private by design** — video files never leave the user's device.
- **Strict `< 20 MB` guarantee** — calculates optimal video/audio bitrates from clip duration and automatically runs a calibrated retry pass if an encode ever exceeds `19.90 MB`.
- **Two clear modes** — **Auto-optimize** (smoothly scales resolution only when needed for sharpness) and **Keep original resolution** (locks source dimensions and adjusts bitrate).

## Run Locally

```bash
npm install
npm run dev
```

Run planner unit tests:

```bash
npm test
```

## Deploy for \$0

### GitHub Pages (Included)
This repository includes `.github/workflows/deploy.yml` to automatically build and publish `dist/` to GitHub Pages on every push to `main`.
1. Open **Settings → Pages** in your GitHub repository.
2. Under **Build and deployment → Source**, select **GitHub Actions**.
3. Your live app will be available at `https://glehago.github.io/captwenty/`.

### Vercel or Netlify
- **Build command:** `npm run build`
- **Output directory:** `dist`

> Note: `dist/ffmpeg/ffmpeg-core.wasm` (~32 MB) is automatically copied from `node_modules/@ffmpeg/core` during `npm install` and `npm run build`, keeping the git repository lightweight. GitHub Pages, Vercel, and Netlify all support files up to 100 MB on their free tiers.
