// Locate a local Chrome/Chromium binary across macOS and Linux (or CHROME env var).
import { existsSync } from 'node:fs';

const CANDIDATES = process.platform === 'darwin'
  ? [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ]
  : [
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ];

export function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  return CANDIDATES.find((p) => existsSync(p));
}
