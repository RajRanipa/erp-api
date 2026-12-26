// A descriptive label only. Never identify or authorize a session by user agent
// or IP — two different phones can report exactly the same values.
export function deviceLabel(userAgent = '') {
  const ua = String(userAgent).slice(0, 512);
  const app = /^OrientERP\/[\d.]+ \((Android|iOS)(?: ([\d.]{1,16}))?(?:; ([a-zA-Z0-9 ._+-]{1,80}))?\)$/i.exec(ua);
  if (app) {
    const [, system, version, model] = app;
    const os = [system, version].filter(Boolean).join(' ');
    return ['Orient ERP on ' + os, model?.trim()].filter(Boolean).join(' · ');
  }
  if (/^Orient Factory Mobile Android/i.test(ua)) return 'Orient ERP on Android';
  if (/^Orient Factory Mobile iOS/i.test(ua)) return 'Orient ERP on iOS';
  if (/^OrientERP\//i.test(ua)) return 'Orient ERP app';

  const system = [
    [/iPad/i, 'iPad'], [/iPhone|iPod/i, 'iPhone'], [/Android/i, 'Android'],
    [/CrOS/i, 'ChromeOS'], [/Macintosh|Mac OS/i, 'macOS'],
    [/Windows/i, 'Windows'], [/Linux/i, 'Linux'],
  ].find(([test]) => test.test(ua))?.[1];
  const browser = [
    [/Edg(?:e|A|iOS)?\//i, 'Edge'], [/OPR\/|Opera/i, 'Opera'],
    [/SamsungBrowser\//i, 'Samsung Internet'], [/Firefox\/|FxiOS\//i, 'Firefox'],
    [/Chrome\/|CriOS\//i, 'Chrome'], [/Safari\//i, 'Safari'],
  ].find(([test]) => test.test(ua))?.[1];
  return [browser, system].filter(Boolean).join(' on ') || 'Unknown device';
}

export function sessionDevice(req) {
  const userAgent = String(req.headers['user-agent'] || '').slice(0, 512);
  return {
    userAgent,
    device: deviceLabel(userAgent),
    ip: req.ip?.replace(/^::ffff:/, ''),
  };
}
