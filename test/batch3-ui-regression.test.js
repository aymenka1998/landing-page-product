const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function extractInlineScript(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match && match[1], 'Expected inline <script> block');
  return match[1];
}

test('dashboard.html and login.html inline scripts parse cleanly with zero syntax errors', () => {
  const dashboardHtml = fs.readFileSync(path.join(ROOT, 'dashboard.html'), 'utf8');
  const loginHtml = fs.readFileSync(path.join(ROOT, 'login.html'), 'utf8');

  const dashScript = extractInlineScript(dashboardHtml);
  const loginScript = extractInlineScript(loginHtml);

  assert.doesNotThrow(() => new Function(dashScript), 'dashboard.html script has syntax error');
  assert.doesNotThrow(() => new Function(loginScript), 'login.html script has syntax error');
});

test('dashboard.html includes debounce, indexed search, pagination, rollback, dirty tracking, and sanitized tel href', () => {
  const html = fs.readFileSync(path.join(ROOT, 'dashboard.html'), 'utf8');

  assert.match(html, /ORDERS_SEARCH_DEBOUNCE_MS\s*=\s*250/);
  assert.match(html, /debouncedOrderSearch\s*=\s*debounce/);
  assert.match(html, /function rebuildOrderIndex\(/);
  assert.match(html, /id="ordersPagination"/);
  assert.match(html, /id="rollback"/);
  assert.match(html, /\/product\/rollback/);
  assert.match(html, /function sanitizeTelHref\(/);
  assert.match(html, /href:\s*`tel:\$\{safeTel\}`/);
  assert.match(html, /if \(response\.status === 401\)/);
  assert.match(html, /v1\.1\.0/);
  assert.match(html, /<option value="cosmetics">Cosmetics — كوسمتيك \/ عناية بالبشرة<\/option>/);
  assert.equal(
    (html.match(/<option value="cosmetics">Cosmetics — كوسمتيك \/ عناية بالبشرة<\/option>/g) || []).length,
    2,
    'Expected cosmetics option in both templateId and npTemplate selects',
  );
  // Ensure old unindexed per-keystroke JSON.stringify search is gone
  assert.doesNotMatch(html, /const haystack = JSON\.stringify\(o\)\.toLowerCase\(\)/);
});

test('start-product.bat opens https only when TLS files exist and http otherwise', () => {
  const bat = fs.readFileSync(path.join(ROOT, 'start-product.bat'), 'utf8');
  assert.match(bat, /if exist "%~dp0\.dashboard-server\.pfx" if exist "%~dp0\.dashboard-https\.json"/i);
  assert.match(bat, /https:\/\/localhost:4000/);
  assert.match(bat, /http:\/\/localhost:4000/);
});

test('order deletion is wired consistently across dashboard UI, server.js, lib/orders.js, and Google Apps Script', () => {
  const html = fs.readFileSync(path.join(ROOT, 'dashboard.html'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const ordersLib = fs.readFileSync(path.join(ROOT, 'lib', 'orders.js'), 'utf8');
  const gasSrc = fs.readFileSync(path.join(ROOT, 'google-apps-script-orders.js'), 'utf8');

  assert.match(html, /async function deleteOrder\(/);
  assert.match(html, /method:\s*'DELETE'/);
  assert.match(html, /<th>حذف<\/th>/);
  assert.match(serverSrc, /app\.delete\('\/api\/orders'/);
  assert.match(ordersLib, /\['GET',\s*'PATCH',\s*'DELETE'\]/);
  assert.match(ordersLib, /callSheet\('delete'/);
  assert.match(gasSrc, /data\.action === 'delete'/);
  assert.match(gasSrc, /function deleteOrder_\(/);
  assert.match(gasSrc, /sheet\.deleteRow\(rowNumber\)/);
});
