// Minimal Apps Script emulator: loads Code.gs unchanged and exposes its functions.
// Real HTTP goes through curl (synchronous, no redirect following, like followRedirects:false).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const vm = require('vm');

function makeResponse(code, headers, body) {
  return {
    getResponseCode: () => code,
    getAllHeaders: () => headers,
    getContentText: () => body
  };
}

function realFetch(url, options) {
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'gas-'));
  const hFile = path.join(tmp, 'h'), bFile = path.join(tmp, 'b');
  const args = ['-sS', '-m', '30', '-D', hFile, '-o', bFile, '-w', '%{http_code}', '-X', String(options.method || 'get').toUpperCase()];
  Object.entries(options.headers || {}).forEach(([k, v]) => args.push('-H', k + ': ' + v));
  if (options.contentType) args.push('-H', 'Content-Type: ' + options.contentType);
  if (options.payload && typeof options.payload === 'object') {
    Object.entries(options.payload).forEach(([k, v]) => args.push('--data-urlencode', k + '=' + v));
  } else if (options.payload) {
    args.push('--data-raw', String(options.payload));
  }
  args.push(url);
  const run = spawnSync('curl', args, { encoding: 'utf8' });
  if (run.status !== 0) throw new Error('Exception: ' + run.stderr.trim());
  const headers = {};
  fs.readFileSync(hFile, 'utf8').split(/\r?\n/).slice(1).forEach(line => {
    const i = line.indexOf(':');
    if (i <= 0) return;
    const k = line.slice(0, i).trim(), v = line.slice(i + 1).trim();
    if (headers[k] === undefined) headers[k] = v;
    else headers[k] = [].concat(headers[k], v); // Apps Script returns repeated headers as an array
  });
  const body = fs.readFileSync(bFile, 'utf8');
  fs.rmSync(tmp, { recursive: true, force: true });
  return makeResponse(Number(run.stdout), headers, body);
}

function createContext(opts = {}) {
  const props = Object.assign({}, opts.properties || {});
  const logs = [];
  const fetchLog = [];
  const ctx = {
    console: { log: (...a) => { logs.push(a.join(' ')); if (opts.verbose) console.log('   [log]', ...a); } },
    UrlFetchApp: {
      fetch(url, options) {
        fetchLog.push({ url, method: (options.method || 'get').toLowerCase(), payload: options.payload, cookie: (options.headers || {}).Cookie || '' });
        if (opts.intercept) {
          const r = opts.intercept(url, options, realFetch);
          if (r) return r;
        }
        return realFetch(url, options);
      }
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      Charset: { UTF_8: 'utf8' },
      computeDigest: (alg, value) => Array.from(crypto.createHash(alg).update(String(value), 'utf8').digest()).map(b => (b > 127 ? b - 256 : b)),
      sleep: () => {},
      formatDate(date, tz, pattern) {
        const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
          .formatToParts(date).map(x => [x.type, x.value]));
        return pattern.replace('yyyy', p.year).replace('MM', p.month).replace('dd', p.day).replace('HH', p.hour).replace('mm', p.minute);
      }
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: k => (k in props ? props[k] : null),
        setProperty: (k, v) => { props[k] = String(v); },
        deleteProperty: k => { delete props[k]; }
      })
    },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
    MailApp: { sendEmail: () => { throw new Error('MailApp should not be called in tests'); } },
    CalendarApp: opts.CalendarApp || { getCalendarById: () => null },
    ScriptApp: { getProjectTriggers: () => [] }
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(opts.codeFile || path.join(__dirname, '..', 'Code.gs'), 'utf8'), ctx, { filename: 'Code.gs' });
  ctx.__logs = logs;
  ctx.__fetchLog = fetchLog;
  ctx.__props = props;
  return ctx;
}

module.exports = { createContext, makeResponse, realFetch };
