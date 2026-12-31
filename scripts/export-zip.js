#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { buildStarterProduct, normalizeHexColor, normalizeWhatsapp, slugify } = require('./new-client');

const DASHBOARD_ROOT = path.resolve(__dirname, '..');
const LANDING_ROOT = path.resolve(DASHBOARD_ROOT, '..', 'product-landing');
const EXPORTS_DIR = path.join(DASHBOARD_ROOT, 'exports');

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.vercel',
  'clients',
  'exports',
  'coverage',
  'dist-desktop',
]);

const SKIP_DASHBOARD_REL = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.dashboard-auth.json',
  '.dashboard-https.json',
  '.dashboard-server.pfx',
  'public/local-dashboard-root.cer',
  'SHA256SUMS.txt',
  'VERIFY_REPORT.json',
  'SELLER_READINESS.md',
  'new-client.bat',
  'export-zip.bat',
  'scripts/new-client.js',
  'scripts/export-zip.js',
]);

const SKIP_LANDING_REL = new Set([
  '.env',
  '.env.local',
  '.env.production',
  'tsconfig.tsbuildinfo',
  'src/config/product.backup.json',
]);

const SECRET_PATTERNS = [
  { name: 'supabase_secret_key', regex: /sb_secret_[A-Za-z0-9_-]{16,}/ },
  { name: 'supabase_publishable_key', regex: /sb_publishable_[A-Za-z0-9_-]{16,}/ },
  { name: 'google_api_key', regex: /AIza[0-9A-Za-z_-]{20,}/ },
  { name: 'private_key_pem', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'google_apps_script_exec', regex: /https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}\/exec/ },
];

const TEXT_EXTS = new Set(['.js', '.ts', '.tsx', '.mjs', '.json', '.html', '.css', '.md', '.sql', '.bat', '.ps1', '.txt', '.webmanifest', '.svg']);

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

function shouldSkipFile(rel, skipSet) {
  if (skipSet.has(rel)) return true;
  const base = path.posix.basename(rel);
  if (base.endsWith('.pfx') || base.endsWith('.tmp') || base.endsWith('.log')) return true;
  if (base.startsWith('.env') && base !== '.env.example') return true;
  return false;
}

function copyCleanTree(srcDir, dstDir, skipSet, relBase = '') {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);

    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      copyCleanTree(srcPath, dstPath, skipSet, rel);
    } else if (entry.isFile()) {
      if (shouldSkipFile(rel, skipSet)) continue;
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function scanForSecrets(dir, relBase = '') {
  const findings = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      findings.push(...scanForSecrets(full, rel));
    } else if (entry.isFile()) {
      const base = entry.name;
      if ((base.startsWith('.env') && base !== '.env.example') || base.endsWith('.pfx') || base === '.dashboard-auth.json') {
        findings.push({ file: rel, pattern: 'forbidden_sensitive_file' });
        continue;
      }
      const ext = path.extname(base).toLowerCase();
      if (TEXT_EXTS.has(ext) && base !== '.env.example') {
        const content = fs.readFileSync(full, 'utf8');
        for (const pat of SECRET_PATTERNS) {
          if (pat.regex.test(content)) {
            findings.push({ file: rel, pattern: pat.name });
          }
        }
      }
    }
  }
  return findings;
}

function sanitizeExportedPackageJson(pkgPath) {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (pkg.scripts) {
    delete pkg.scripts['new-client'];
    delete pkg.scripts['export-zip'];
  }
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

function buildCleanProductJson(opts) {
  const starter = buildStarterProduct({
    storeName: opts.storeName || 'اسم متجرك',
    whatsapp: opts.whatsapp || '',
    email: opts.email || '',
    productName: opts.productName || 'اسم منتجك هنا',
    price: opts.price || 3500,
    oldPrice: opts.oldPrice || 4500,
    themeColor: opts.themeColor || '#0f766e',
    landingUrl: '',
  });
  starter.slug = '';
  starter.images = [
    {
      src: '/images/product-hero.jpg',
      title: 'الصورة الرئيسية',
      desc: 'استبدل هذه الصورة بصورة منتجك من لوحة التحكم',
    },
    {
      src: '/images/product-side.jpg',
      title: 'تفاصيل المنتج',
      desc: 'استبدل هذه الصورة بصورة إضافية لمنتجك',
    },
  ];
  return starter;
}

function buildReadmeGuide(storeName) {
  return [
    `================================================================`,
    `دليل تشغيل حزمة StoreDz المستقلة — ${storeName}`,
    `================================================================`,
    ``,
    `مرحباً بك! تحتوي هذه الحزمة على مجلدين متجاورين يجب إبقاؤهما معاً في نفس المجلد:`,
    `  1) product-dashboard  (لوحة التحكم المحلية لإدارة المنتجات والصور والطلبات)`,
    `  2) product-landing    (صفحة الهبوط السريعة بنظام StoreDz للدفع عند الاستلام)`,
    ``,
    `----------------------------------------------------------------`,
    `الخطوة 1: المتطلبات (تُثبّت مرة واحدة فقط على الحاسوب)`,
    `----------------------------------------------------------------`,
    `- ثبّت Node.js (نسخة LTS) من الموقع الرسمي: https://nodejs.org`,
    `- (اختياري للنشر السريع) ثبّت Git من: https://git-scm.com`,
    ``,
    `----------------------------------------------------------------`,
    `الخطوة 2: التثبيت الأولي`,
    `----------------------------------------------------------------`,
    `1. فك الضغط عن الملف في مسار واضح (مثال: D:\\StoreDz).`,
    `2. افتح مجلد product-dashboard واضغط مرتين على: setup.bat`,
    `3. انتظر حتى ينتهي تثبيت الحزم للمشروعين ثم أغلق النافذة.`,
    ``,
    `----------------------------------------------------------------`,
    `الخطوة 3: تشغيل لوحة التحكم وصفحة الهبوط`,
    `----------------------------------------------------------------`,
    `1. لتشغيل لوحة التحكم: اضغط مرتين على start-product.bat داخل product-dashboard.`,
    `2. عند أول تشغيل ستظهر نافذة فيها "رمز الإعداد لمرة واحدة" — استخدمه لإنشاء كلمة مرورك.`,
    `3. لمعاينة صفحة الهبوط محلياً: افتح الطرفية داخل product-landing وشغّل:`,
    `   npm run dev`,
    `   ثم افتح في المتصفح: http://localhost:3000`,
    ``,
    `----------------------------------------------------------------`,
    `الخطوة 4: النشر على الإنترنت (مجاني عبر Vercel + Supabase + Google Sheets)`,
    `----------------------------------------------------------------`,
    `- راجع ملف SUPABASE_SETUP.md داخل product-dashboard لربط Supabase ونشر المتجر على Vercel.`,
    `- راجع ملف GOOGLE_SHEETS_ORDERS_SETUP.md لربط استقبال الطلبات في جدول Google Sheets الخاص بك.`,
    `- (اختياري) لتشغيل لوحة التحكم من هاتفك عبر نفس شبكة Wi-Fi، راجع setup-local-https.ps1.`,
    ``,
    `ملاحظة أمان: لا تشارك ملفات .env أو كلمة مرورك أو مفاتيح Supabase مع أي شخص.`,
    ``,
  ].join('\r\n');
}

function createZipWindows(stageRoot, zipPath) {
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

  const psScript = [
    '$ErrorActionPreference = "Stop"',
    '$ProgressPreference = "SilentlyContinue"',
    'Add-Type -AssemblyName System.IO.Compression',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '[System.IO.Compression.ZipFile]::CreateFromDirectory($env:STOREDZ_ZIP_SRC, $env:STOREDZ_ZIP_DST, [System.IO.Compression.CompressionLevel]::Optimal, $false)',
  ].join('; ');

  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    {
      stdio: 'inherit',
      windowsHide: true,
      env: {
        ...process.env,
        STOREDZ_ZIP_SRC: stageRoot,
        STOREDZ_ZIP_DST: zipPath,
      },
    },
  );
}

function exportStandaloneZip(options = {}) {
  if (!fs.existsSync(path.join(LANDING_ROOT, 'package.json'))) {
    throw new Error(`لم يتم العثور على مجلد product-landing في: ${LANDING_ROOT}`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(DASHBOARD_ROOT, 'package.json'), 'utf8'));
  const clientSlug = slugify(options.client || options.slug || '');
  const storeName = String(options.store || '').trim() || 'StoreDz';
  const versionTag = `v${pkg.version || '1.1.0'}`;
  const defaultZipName = clientSlug
    ? `StoreDz-${clientSlug}-${versionTag}.zip`
    : `StoreDz-Standalone-${versionTag}.zip`;
  const zipPath = options.out ? path.resolve(String(options.out)) : path.join(EXPORTS_DIR, defaultZipName);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'storedz-export-'));
  const packageFolderName = clientSlug ? `StoreDz-${clientSlug}` : `StoreDz-Standalone-${versionTag}`;
  const packageRoot = path.join(tempRoot, packageFolderName);
  const dstDashboard = path.join(packageRoot, 'product-dashboard');
  const dstLanding = path.join(packageRoot, 'product-landing');

  try {
    copyCleanTree(DASHBOARD_ROOT, dstDashboard, SKIP_DASHBOARD_REL);
    copyCleanTree(LANDING_ROOT, dstLanding, SKIP_LANDING_REL);

    // Strip seller-only scripts from exported dashboard package.json
    sanitizeExportedPackageJson(path.join(dstDashboard, 'package.json'));

    // Replace personal product.json with clean StoreDz starter config
    const cleanProduct = buildCleanProductJson({
      storeName: options.store || 'اسم متجرك',
      whatsapp: normalizeWhatsapp(options.whatsapp || ''),
      email: String(options.email || '').trim(),
      productName: String(options.product || '').trim() || 'اسم منتجك هنا',
      price: Number(options.price) > 0 ? Number(options.price) : 3500,
      oldPrice: Number(options.oldPrice) > 0 ? Number(options.oldPrice) : 4500,
      themeColor: normalizeHexColor(options.color || '#0f766e'),
    });
    fs.writeFileSync(
      path.join(dstLanding, 'src', 'config', 'product.json'),
      `${JSON.stringify(cleanProduct, null, 2)}\n`,
      'utf8',
    );

    // Add clear Arabic quickstart README at ZIP root
    fs.writeFileSync(
      path.join(packageRoot, 'اقرأني-طريقة-التشغيل.txt'),
      buildReadmeGuide(storeName),
      'utf8',
    );

    // Run strict secret-leak scan before zipping
    const findings = scanForSecrets(packageRoot);
    if (findings.length > 0) {
      const detail = findings.map((f) => `${f.file} (${f.pattern})`).join(', ');
      throw new Error(`تم إيقاف التصدير! تم اكتشاف بيانات حساسة في الحزمة: ${detail}`);
    }

    createZipWindows(tempRoot, zipPath);
    const stat = fs.statSync(zipPath);

    return {
      zipPath,
      sizeBytes: stat.size,
      secretFindings: 0,
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try {
    const args = parseArgs(process.argv.slice(2));
    console.log('\n📦 جارٍ تجهيز وفحص النسخة المستقلة النظيفة (StoreDz Standalone ZIP)...\n');
    const result = exportStandaloneZip({
      client: args.client || args.slug,
      store: args.store,
      whatsapp: args.whatsapp,
      email: args.email,
      product: args.product,
      price: args.price,
      oldPrice: args['old-price'],
      color: args.color,
      out: args.out,
    });
    const sizeMb = (result.sizeBytes / (1024 * 1024)).toFixed(2);
    console.log('✅ تم إنشاء حزمة العميل النظيفة بنجاح!');
    console.log(`   📁 المسار: ${result.zipPath}`);
    console.log(`   📏 الحجم: ${sizeMb} MB`);
    console.log('   🔒 فحص تسريب الأسرار: 0 تسريبات (تم استبعاد .env والمفاتيح والشهادات و node_modules و clients/).\n');
  } catch (err) {
    console.error('❌ فشل التصدير:', err.message || err);
    process.exit(1);
  }
}

module.exports = { exportStandaloneZip, scanForSecrets };
