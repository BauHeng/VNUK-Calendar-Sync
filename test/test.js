// Runs Code.gs in the Apps Script emulator. Live tests hit the real VNUK portal with a
// dummy student ID that does not exist, so no real account is ever used.
const assert = require('assert');
const path = require('path');
const { createContext, makeResponse } = require('./harness');

const PORTAL = 'http://daotao.vnuk.udn.vn';
const BLOCK_BODY = '<html><body>Access denied</body></html>'.slice(0, 38); // same size as the reported page
assert.strictEqual(BLOCK_BODY.length, 38);
const DUMMY = { VNUK_LOGIN_URL: PORTAL + '/dang-nhap', VNUK_USERNAME: '0000000000', VNUK_PASSWORD: 'not-a-real-password' };
const blocked = () => makeResponse(200, { 'Content-Type': 'text/html' }, BLOCK_BODY);
const isLoginGet = (url, o) => /\/dang-nhap$|\/$/.test(url) && String(o.method || 'get').toLowerCase() === 'get';

let passed = 0;
function test(name, fn) {
  try { fn(); passed += 1; console.log('PASS ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + (e.stack || e).toString().split('\n').slice(0, 3).join('\n     ')); process.exitCode = 1; }
}
function loginError(ctx) {
  try { ctx.loginToVnuk_(ctx.getConfig_()); } catch (e) { return String(e.message); }
  throw new Error('login unexpectedly succeeded');
}

// 2. Live portal, normal page: form is read, token sent, portal processes the login.
test('live: normal login page -> portal processes the login and its error is reported', () => {
  const ctx = createContext({ properties: DUMMY });
  const msg = loginError(ctx);
  assert.match(msg, /VNUK rejected the login: "Mã sinh viên không tồn tại trên hệ thống\."/);
  const post = ctx.__fetchLog.find(f => f.method === 'post');
  assert.strictEqual(post.url, PORTAL + '/dang-nhap');
  assert.strictEqual(post.payload.username, DUMMY.VNUK_USERNAME);
  assert.ok(post.payload.token && post.payload.token.length === 32, 'token from the form is sent');
});

// 3. Live portal, login page replaced by a 38-character page (the reported error).
test('live: 38-character login page -> falls back to the fixed endpoint and the portal processes it', () => {
  const ctx = createContext({ properties: DUMMY, intercept: (u, o) => (isLoginGet(u, o) ? blocked() : null) });
  const msg = loginError(ctx);
  assert.match(msg, /VNUK rejected the login: "Mã sinh viên không tồn tại/);
  assert.ok(ctx.__logs.some(l => /No login form was found .*characters=38.*fixed VNUK login endpoint http:\/\/daotao\.vnuk\.udn\.vn\/dang-nhap/.test(l)));
  const post = ctx.__fetchLog.find(f => f.method === 'post');
  assert.deepStrictEqual(Object.keys(post.payload).sort(), ['password', 'username']);
});

// 4. Root URL (the value in the guide) is also blocked -> endpoint still derived from the host.
test('live: VNUK_LOGIN_URL is the site root and it is blocked -> posts to /dang-nhap', () => {
  const ctx = createContext({ properties: Object.assign({}, DUMMY, { VNUK_LOGIN_URL: PORTAL + '/' }),
    intercept: (u, o) => (isLoginGet(u, o) ? blocked() : null) });
  assert.match(loginError(ctx), /VNUK rejected the login/);
  assert.strictEqual(ctx.__fetchLog.find(f => f.method === 'post').url, PORTAL + '/dang-nhap');
});

// 5. Login page returns HTTP 403 on every attempt -> not fatal any more.
test('live: login page answers HTTP 403 -> login still attempted', () => {
  const ctx = createContext({ properties: DUMMY,
    intercept: (u, o) => (isLoginGet(u, o) ? makeResponse(403, {}, 'Forbidden') : null) });
  assert.match(loginError(ctx), /VNUK rejected the login/);
  assert.ok(ctx.__logs.some(l => /could not be read .*HTTP 403/.test(l)));
});

// 6. Everything blocked -> clear error with the page details.
test('everything blocked -> clear error naming the blocked response', () => {
  const ctx = createContext({ properties: DUMMY, intercept: () => blocked() });
  const msg = loginError(ctx);
  assert.match(msg, /did not return a logged-in page.*characters=38.*blocking requests from Google servers/);
  assert.ok(!msg.includes(DUMMY.VNUK_PASSWORD), 'password never appears in errors');
});

// 7. Field-name overrides still apply when there is no form.
test('VNUK_USERNAME_FIELD / VNUK_PASSWORD_FIELD apply in the fallback', () => {
  const ctx = createContext({ properties: Object.assign({}, DUMMY, { VNUK_USERNAME_FIELD: 'ma_sv', VNUK_PASSWORD_FIELD: 'mat_khau' }),
    intercept: (u, o) => (isLoginGet(u, o) ? blocked() : makeResponse(200, {}, '<html><input type="password" name="mat_khau"></html>')) });
  assert.match(loginError(ctx), /showed the login page again/);
  const post = ctx.__fetchLog.find(f => f.method === 'post');
  assert.deepStrictEqual(Object.keys(post.payload).sort(), ['ma_sv', 'mat_khau']);
});

// 8. Full dry-run sync with a blocked login page and a mocked logged-in portal.
function mockPortal() {
  const today = new Date(2026, 11, 4); // Friday 4 Dec 2026, inside week 1 below
  const monday = new Date(2026, 10, 30);
  const d = (base, add) => { const x = new Date(base); x.setDate(x.getDate() + add); return x; };
  const vn = x => String(x.getDate()).padStart(2, '0') + '/' + String(x.getMonth() + 1).padStart(2, '0') + '/' + x.getFullYear();
  const dash = x => vn(x).replace(/\//g, '-');
  const iso = x => x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
  const weeks = [0, 1].map(i => ({ start: d(monday, 7 * i), value: (i + 1) + '|' + (i === 0 ? iso(d(monday, 0)) : dash(d(monday, 7))) }));
  const select = '<select id="week">' + weeks.map((w, i) =>
    `<option value="${w.value}"${i === 0 ? ' selected' : ''}>Tuần ${i + 1} (${vn(w.start)} - ${vn(d(w.start, 6))})</option>`).join('') + '</select>';
  const header = '<tr><th>Ngày</th>' + Array.from({ length: 16 }, (_, i) => `<th>Tiết ${i + 1}</th>`).join('') + '</tr>';
  const table = start => '<table>' + header + Array.from({ length: 7 }, (_, i) => {
    const day = d(start, i);
    const label = (i === 6 ? 'Chủ nhật' : 'Thứ ' + (i + 2)) + '<br>' + vn(day);
    if (i === 0) return `<tr><td>${label}</td><td colspan="3">Operations Management (1) Phòng: A101</td>` + '<td></td>'.repeat(13) + '</tr>';
    if (i === 2) return `<tr><td>${label}</td>` + '<td></td>'.repeat(6) + '<td colspan="4">Business Capstone (2) Phòng: B202</td>' + '<td></td>'.repeat(3) + '</tr>'; // trailing cells omitted
    return `<tr><td>${label}</td>` + '<td></td>'.repeat(16) + '</tr>';
  }).join('') + '</table>';
  let geminiCalls = 0;
  const intercept = (url, o) => {
    const method = String(o.method || 'get').toLowerCase();
    if (url.startsWith('https://generativelanguage.googleapis.com/')) {
      geminiCalls += 1;
      const items = JSON.parse(JSON.parse(o.payload).contents[0].parts[0].text.split('Scraped classes:\n')[1]);
      const classes = items.map(it => ({ sourceIndex: it.sourceIndex, courseName: it.sourceText.split(' (')[0], courseCode: '', classCode: '(' + it.sourceText.match(/\((\d)\)/)[1] + ')', room: it.sourceText.split('Phòng: ')[1], lecturer: '', status: 'scheduled', confidence: 0.95 }));
      return makeResponse(200, {}, JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ classes }) }] } }] }));
    }
    if (url === PORTAL + '/dang-nhap' && method === 'get') return blocked();
    if (url === PORTAL + '/dang-nhap' && method === 'post') {
      if (o.payload.username !== 'student' || o.payload.password !== 'secret') return makeResponse(200, {}, '<p class="error">Sai mật khẩu</p><input type="password">');
      return makeResponse(302, { Location: PORTAL + '/', 'Set-Cookie': ['PHPSESSID=abc; path=/', 'token=t1; Max-Age=86400'] }, '');
    }
    if (url === PORTAL + '/' && /PHPSESSID=abc/.test(o.headers.Cookie || '')) return makeResponse(200, {}, '<ul><li>Cá nhân<ul><li><a href="/sinhvien/lichhoc">Lịch học</a></li></ul></li></ul>');
    if (url === PORTAL + '/sinhvien/lichhoc') return makeResponse(200, {}, '<html>' + select + table(weeks[0].start) + '</html>');
    if (url === PORTAL + '/sinhvien/lichhoc/load_tkb' && method === 'post') {
      const w = weeks.find(x => x.value === o.payload.id);
      return makeResponse(200, {}, table(w.start));
    }
    throw new Error('Unexpected request in mock: ' + method + ' ' + url);
  };
  return { intercept, today, geminiCalls: () => geminiCalls };
}

test('full sync (dry run) succeeds although the login page is blocked', () => {
  const portal = mockPortal();
  const RealDate = Date;
  const ctx = createContext({ properties: { VNUK_LOGIN_URL: PORTAL + '/dang-nhap', VNUK_USERNAME: 'student', VNUK_PASSWORD: 'secret', GEMINI_API_KEY: 'test-key', DRY_RUN: 'true', FUTURE_WEEKS: '1' }, intercept: portal.intercept });
  ctx.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(portal.today.getTime()); } static now() { return portal.today.getTime(); } };
  ctx.syncVnukCalendar();
  const dry = ctx.__logs.filter(l => l.startsWith('[DRY RUN]'));
  assert.deepStrictEqual(dry, [
    '[DRY RUN] Operations Management | 2026-11-30 07:00 to 2026-11-30 09:40 | A101',
    '[DRY RUN] Business Capstone | 2026-12-02 13:30 to 2026-12-02 17:10 | B202',
    '[DRY RUN] Operations Management | 2026-12-07 07:00 to 2026-12-07 09:40 | A101',
    '[DRY RUN] Business Capstone | 2026-12-09 13:30 to 2026-12-09 17:10 | B202'
  ]);
  assert.ok(ctx.__logs.some(l => l === 'Finished. Changed weeks: 2. Parsed classes: 4. Deferred weeks: 0. Gemini requests this run: 1. Duplicate managed events removed: 0.'));
  assert.strictEqual(portal.geminiCalls(), 1);
});

test('full sync with a wrong password stops before any Calendar work', () => {
  const portal = mockPortal();
  const ctx = createContext({ properties: { VNUK_LOGIN_URL: PORTAL + '/dang-nhap', VNUK_USERNAME: 'student', VNUK_PASSWORD: 'wrong', GEMINI_API_KEY: 'k', DRY_RUN: 'true' }, intercept: portal.intercept });
  assert.throws(() => ctx.syncVnukCalendar(), /VNUK rejected the login: "Sai mật khẩu"/);
  assert.strictEqual(portal.geminiCalls(), 0);
});

console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ', all passed'));
