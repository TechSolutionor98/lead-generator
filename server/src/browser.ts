import { chromium, type Browser } from 'playwright';
import { env, USER_AGENT } from './env.js';

/**
 * Lazy, shared Chromium instance for the Yandex scraper. We launch one browser
 * and reuse it across searches to stay light. Honors PROXY_URL and the
 * YANDEX_HEADLESS flag (set false to watch the browser / solve a captcha).
 */
let browserPromise: Promise<Browser> | null = null;

function launch(): Promise<Browser> {
  const p: Promise<Browser> = chromium
    .launch({
      headless: env.YANDEX_HEADLESS,
      proxy: env.PROXY_URL ? { server: env.PROXY_URL } : undefined,
      args: ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage'],
    })
    .then((browser) => {
      // If Chromium crashes or its window is closed, drop the cached instance so
      // the next call relaunches instead of reusing a dead browser forever.
      browser.on('disconnected', () => {
        if (browserPromise === p) browserPromise = null;
      });
      return browser;
    })
    .catch((err) => {
      if (browserPromise === p) browserPromise = null;
      throw err;
    });
  return p;
}

export async function getBrowser(): Promise<Browser> {
  if (browserPromise) {
    const existing = await browserPromise.catch(() => null);
    if (existing?.isConnected()) return existing;
    browserPromise = null;
  }
  browserPromise = launch();
  return browserPromise;
}

/** A fresh browser context with a realistic UA + Russian locale. */
export async function newContext() {
  const opts = {
    userAgent: USER_AGENT,
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    viewport: { width: 1366, height: 900 },
  };
  try {
    return await (await getBrowser()).newContext(opts);
  } catch (err) {
    // Browser died between the check and the call: relaunch once and retry.
    if (!/closed|disconnected/i.test((err as Error).message)) throw err;
    browserPromise = null;
    return (await getBrowser()).newContext(opts);
  }
}

export async function closeBrowser(): Promise<void> {
  if (browserPromise) {
    const b = await browserPromise.catch(() => null);
    browserPromise = null;
    if (b) await b.close().catch(() => undefined);
  }
}
