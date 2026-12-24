import crypto from 'node:crypto';
import { DateTime } from 'luxon';
import { AppError } from '../utils/errorHandler.js';

// NIC assigns full service URLs after login. No URL or credential comes from
// the HTTP request, and redirects must never forward authentication headers.
const hosts = {
  sandbox: ['einv-apisandbox.nic.in', 'einv-apisandbox2.nic.in'],
  production: ['api.einvoice1.gst.gov.in', 'api.einvoice2.gst.gov.in', 'einvoice1.gst.gov.in', 'einvoice2.gst.gov.in'],
};
const endpoint = (environment, value, suffix) => {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !hosts[environment].includes(url.hostname) || url.port ||
      url.username || url.password || url.search || url.hash ||
      !/^\/[a-z0-9./_-]+$/i.test(url.pathname) || !suffix.test(url.pathname)) throw new Error();
  return url.href;
};

function configuration(gstin, companyId) {
  const environment = process.env.NIC_EINVOICE_ENV;
  if (environment !== 'sandbox' && environment !== 'production') return null;
  const read = name => process.env['NIC_' + environment.toUpperCase() + '_' + name];
  if (typeof gstin !== 'string' || !/^\d{2}[A-Z0-9]{13}$/.test(gstin) || gstin !== read('GSTIN') ||
      !/^[\da-f]{24}$/i.test(String(companyId)) || String(companyId) !== read('COMPANY_ID')) return null;
  try {
    const credentials = {
      clientId: read('CLIENT_ID'), secret: read('CLIENT_SECRET'), username: read('USERNAME'), password: read('PASSWORD'),
    };
    if (Object.values(credentials).some(value => !value?.trim() || /[\r\n]/.test(value))) return null;
    const urls = {
      auth: endpoint(environment, read('AUTH_URL'), /\/v1\.04\/auth\/?$/i),
      IRN: endpoint(environment, read('IRN_URL'), /\/invoice\/?$/i),
      EWB: endpoint(environment, read('EWB_URL'), /\/ewaybill\/?$/i),
    };
    const pem = read('PUBLIC_KEY').replaceAll('\\n', '\n').trim();
    const publicKey = crypto.createPublicKey(pem.startsWith('-----BEGIN PUBLIC KEY-----')
      ? pem : { key: Buffer.from(pem, 'base64'), type: 'spki', format: 'der' });
    if (publicKey.asymmetricKeyType !== 'rsa' || publicKey.asymmetricKeyDetails.modulusLength < 2048) return null;
    const fingerprint = crypto.createHash('sha256')
      .update(JSON.stringify([environment, gstin, String(companyId), credentials, urls, pem])).digest('hex');
    return { environment, gstin, urls, publicKey, fingerprint, ...credentials };
  } catch {
    return null;
  }
}

export function nicStatus(gstin, companyId) {
  const config = configuration(gstin, companyId);
  return { configured: Boolean(config), environment: config?.environment ?? 'disabled' };
}

const failure = (code, statusCode, message) => new AppError(message, { code, statusCode });
const uncertain = () => failure('NIC_OUTCOME_UNKNOWN', 502, 'Verify this document on the NIC portal before taking any further action.');
const status = envelope => envelope.Status ?? envelope.status;

async function post(config, operation, data, token) {
  const response = await fetch(config.urls[operation], {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: {
      'Content-Type': 'application/json', client_id: config.clientId, client_secret: config.secret, Gstin: config.gstin,
      ...(token && { user_name: config.username, AuthToken: token }),
    },
    body: JSON.stringify({ Data: data }),
  });
  if (!response.ok) throw new Error();
  return response.json();
}

// The following wire formats implement NIC's v1.04 authentication and v1.03
// core APIs. The one-time AppKey wraps the session key returned by NIC.
function decrypt(key, data) {
  const cipher = crypto.createDecipheriv('aes-256-ecb', key, null);
  return Buffer.concat([cipher.update(data, 'base64'), cipher.final()]);
}

async function authenticate(config) {
  const appKey = crypto.randomBytes(32);
  try {
    const json = JSON.stringify({
      UserName: config.username, Password: config.password, AppKey: appKey.toString('base64'), ForceRefreshAccessToken: false,
    });
    const data = crypto.publicEncrypt(
      { key: config.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(Buffer.from(json).toString('base64')),
    );
    const response = await post(config, 'auth', data.toString('base64'));
    if (![1, '1'].includes(status(response))) throw new Error();
    const { AuthToken, Sek, TokenExpiry, ClientId, UserName } = response.Data;
    const expires = DateTime.fromFormat(TokenExpiry.trim(), 'yyyy-MM-dd HH:mm:ss', { zone: 'Asia/Kolkata' }).toMillis();
    const key = decrypt(appKey, Sek);
    if (key.length !== 32 || typeof AuthToken !== 'string' || !AuthToken.trim() || /[\r\n]/.test(AuthToken) ||
        !Number.isFinite(expires) || expires <= Date.now() ||
        (ClientId && ClientId !== config.clientId) || (UserName && UserName !== config.username)) throw new Error();
    return { token: AuthToken, key, expires };
  } finally {
    appKey.fill(0);
  }
}

// Share in-flight authentication only for an identical deployment and GSTIN.
let cached;
async function sessionFor(config) {
  if (cached?.fingerprint !== config.fingerprint || cached.expires <= Date.now() + 5_000) {
    cached = { fingerprint: config.fingerprint, pending: authenticate(config) };
  }
  const current = cached;
  try {
    const session = await current.pending;
    current.expires = session.expires;
    return session;
  } catch {
    if (current === cached) cached = undefined;
    throw failure('NIC_AUTH_FAILED', 502, 'NIC authentication failed. Check the API credentials and network access.');
  }
}

// Only known validation failures permit correction. New, duplicate and
// processing error codes require reconciliation. See NIC's API error list.
const validationCodes = new Set([
  1004, 1005, 1006, 1007, 1008, 1010, 1011, 1012, 1013, 1014, 1015, 1016, 1017, 1018, 1019,
  2159, 2162, 2163, 2169, 2172, 2173, 2174, 2176, 2177, 2182, 2183, 2184, 2185, 2186, 2187, 2189,
  2192, 2193, 2194, 2195, 2200, 2201, 2202, 2203, 2211, 2212, 2213, 2227, 2228, 2231, 2232, 2233,
  2234, 2235, 2238, 2239, 2240, 2242, 2243, 2244, 2246, 2247, 2248, 2255, 2258, 2259, 2260, 2261,
  2262, 2265, 2266, 2267, 2268, 2269, 2271, 2272, 2273, 2274, 2275, 2276, 2279, 2280, 2281, 2282,
  2284, 2285, 2286, 2290, 2292, 2293, 2294, 2297, 2298, 2299, 3029, 3074, 3075, 3076, 3077, 3078, 3079,
  4000, 4006, 4009, 4010, 4011, 4012, 4013, 4014, 4015, 4016, 4017, 4018, 4019, 4020, 4021, 4022,
  4023, 4024, 4025, 4027, 4028, 4029, 4030, 4031, 4032, 4033, 4034, 4035, 4036, 4037, 4038, 4039,
  4040, 4041, 4042, 4043, 4044, 4045, 4046, 4047, 4048, 4049, 4050, 4051, 4052,
]);

function rejectionCodes(details) {
  let errors = details;
  if (typeof details === 'string') {
    const value = details.trim();
    errors = JSON.parse(value.startsWith('[') ? value : Buffer.from(value, 'base64').toString('utf8'));
  }
  if (!Array.isArray(errors) || !errors.length) throw new Error();
  const codes = errors.map(error => {
    if (!['string', 'number'].includes(typeof error.ErrorCode) || !/^\d{4}$/.test(String(error.ErrorCode))) throw new Error();
    return Number(error.ErrorCode);
  });
  if (!codes.every(code => validationCodes.has(code))) throw new Error();
  return [...new Set(codes)].slice(0, 10);
}

export async function submitNic(gstin, operation, payload, companyId) {
  const config = configuration(gstin, companyId);
  if (!config) throw failure('NIC_NOT_CONFIGURED', 503, 'NIC access is unavailable for this company and GSTIN.');
  if (!['IRN', 'EWB'].includes(operation) || (operation === 'IRN' && payload?.SellerDtls?.Gstin !== gstin)
      || (operation === 'EWB' && !/^[a-f\d]{64}$/i.test(payload?.Irn))) {
    throw failure('NIC_INVALID_REQUEST', 400, 'Check the seller GSTIN and document for this NIC operation.');
  }
  const session = await sessionFor(config);
  let data;
  try {
    const cipher = crypto.createCipheriv('aes-256-ecb', session.key, null);
    data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]).toString('base64');
  } catch {
    throw failure('NIC_INVALID_REQUEST', 400, 'Unable to prepare this document for NIC.');
  }
  let codes;
  try {
    const response = await post(config, operation, data, session.token);
    if ([1, '1'].includes(status(response))) {
      const result = JSON.parse(decrypt(session.key, response.Data).toString('utf8'));
      if (operation === 'IRN' ? !/^[a-f\d]{64}$/i.test(result.Irn) : !/^\d{12,14}$/.test(String(result.EwbNo))) {
        throw new Error();
      }
      return result;
    }
    if (![0, '0'].includes(status(response)) || response.Data) throw new Error();
    codes = rejectionCodes(response.ErrorDetails);
  } catch {
    // A timeout, unexpected response or duplicate can follow successful issuance.
    // Never retry a generation call automatically or expose upstream error text.
    throw uncertain();
  }
  if (codes.includes(1005) && cached?.fingerprint === config.fingerprint) cached = undefined;
  throw failure('NIC_REJECTED', 422, 'NIC rejected this request with code(s) ' + codes.join(', ') + '. Review before retrying.');
}
