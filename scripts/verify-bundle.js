const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { runBenchmarks } = require('./benchmark-orders');

const ROOT = path.resolve(__dirname, '..');

const IGNORED_DIRS = new Set(['node_modules', '.git', '.vercel', 'clients', 'exports']);
const SENSITIVE_REL_PATHS = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.dashboard-auth.json',
  '.shipping-secrets.json',
  '.security-config.json',
  '.security-blacklist.json',
  '.security-blocked-orders.json',
  '.security-signals.json',
  '.dashboard-https.json',
  '.dashboard-server.pfx',
  'public/local-dashboard-root.cer',
]);
const GENERATED_OUTPUTS = new Set(['SHA256SUMS.txt', 'VERIFY_REPORT.json']);

const SECRET_PATTERNS = [
  { name: 'supabase_secret_key', regex: /sb_secret_[A-Za-z0-9_-]{16,}/ },
  { name: 'google_api_key', regex: /AIza[0-9A-Za-z_-]{20,}/ },
  { name: 'private_key_pem', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

const TEXT_EXTENSIONS = new Set(['.js', '.json', '.html', '.md', '.sql', '.bat', '.ps1', '.webmanifest', '.svg']);

function walk(dir, relBase = '') {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) {
        if (entry.name === '.vercel' || entry.name === 'clients' || entry.name === 'exports') results.push({ rel, full, sensitive: true, isDir: true });
        continue;
      }
      results.push(...walk(full, rel));
    } else {
      const isSensitive =
        SENSITIVE_REL_PATHS.has(rel) ||
        entry.name.endsWith('.pfx') ||
        entry.name.endsWith('.tmp') ||
        (entry.name.startsWith('.env') && entry.name !== '.env.example');
      results.push({ rel, full, sensitive: isSensitive, isDir: false });
    }
  }
  return results;
}

function sha256File(fullPath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(fullPath));
  return hash.digest('hex');
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'product-schema.json'), 'utf8'));
  const dashboardHtml = fs.readFileSync(path.join(ROOT, 'dashboard.html'), 'utf8');

  const versionChecks = {
    packageJson: pkg.version,
    schemaJson: schema.version,
    dashboardUiMatches: dashboardHtml.includes(`v${pkg.version}`),
    unified: pkg.version === schema.version && dashboardHtml.includes(`v${pkg.version}`),
  };

  const entries = walk(ROOT).sort((a, b) => a.rel.localeCompare(b.rel));
  const excludedSensitivePresent = entries.filter((e) => e.sensitive).map((e) => e.rel);
  const shippableFiles = entries.filter((e) => !e.sensitive && !e.isDir && !GENERATED_OUTPUTS.has(e.rel));

  const secretFindings = [];
  const checksumLines = [];

  for (const file of shippableFiles) {
    checksumLines.push(`${sha256File(file.full)}  ${file.rel}`);
    const ext = path.extname(file.rel).toLowerCase();
    if (TEXT_EXTENSIONS.has(ext) && file.rel !== '.env.example') {
      const content = fs.readFileSync(file.full, 'utf8');
      for (const pat of SECRET_PATTERNS) {
        if (pat.regex.test(content)) {
          secretFindings.push({ file: file.rel, pattern: pat.name });
        }
      }
    }
  }

  fs.writeFileSync(path.join(ROOT, 'SHA256SUMS.txt'), `${checksumLines.join('\n')}\n`, 'utf8');

  const testRun = spawnSync(process.execPath, ['--test', 'test/batch1-parity.test.js', 'test/batch2-failure-scenarios.test.js', 'test/batch3-ui-regression.test.js', 'test/batch4-shipping-carriers.test.js', 'test/batch5-anti-fraud.test.js', 'test/batch6-review-screenshots.test.js'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const testOutput = `${testRun.stdout || ''}\n${testRun.stderr || ''}`;
  const passMatch = testOutput.match(/pass\s+(\d+)/);
  const failMatch = testOutput.match(/fail\s+(\d+)/);

  const benchmarks = runBenchmarks([1000, 10000, 50000]);

  const report = {
    project: pkg.name,
    version: pkg.version,
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    versionChecks,
    bundleAudit: {
      shippableFileCount: shippableFiles.length,
      excludedSensitivePresent,
      secretFindingsInShippableFiles: secretFindings,
      cleanShippableCode: secretFindings.length === 0,
    },
    tests: {
      exitCode: testRun.status,
      passed: passMatch ? Number(passMatch[1]) : 0,
      failed: failMatch ? Number(failMatch[1]) : 0,
    },
    benchmarks,
    notAutomatedLiveChecks: [
      'Live Supabase database/storage roundtrip',
      'Live Vercel serverless deployment routing',
      'Live Google Apps Script Web App doGet/doPost execution',
      'Live Gemini API generation with real API key',
      'Mobile LAN HTTPS CA trust on physical Android/iOS devices',
      'Live Meta/TikTok Pixel firing on production domain',
    ],
  };

  fs.writeFileSync(path.join(ROOT, 'VERIFY_REPORT.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log(`Bundle verification complete for ${pkg.name} v${pkg.version}`);
  console.log(`- Version unified: ${versionChecks.unified}`);
  console.log(`- Shippable files hashed (SHA256SUMS.txt): ${shippableFiles.length}`);
  console.log(`- Sensitive local artifacts excluded from bundle: ${excludedSensitivePresent.length} (${excludedSensitivePresent.join(', ') || 'none'})`);
  console.log(`- Secret leaks in shippable files: ${secretFindings.length}`);
  console.log(`- Tests: ${report.tests.passed} passed, ${report.tests.failed} failed (exit ${testRun.status})`);

  if (!versionChecks.unified || secretFindings.length > 0 || testRun.status !== 0) {
    process.exit(1);
  }
}

main();
