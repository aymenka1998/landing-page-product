#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline/promises');
const { stdin: input, stdout: output } = require('process');

const ROOT = path.resolve(__dirname, '..');
const SCHEMA_SQL_PATH = path.join(ROOT, 'supabase', 'schema.sql');
const DEFAULT_OUT_BASE = path.join(ROOT, 'clients');

const ALGERIA_WILAYAS = [
  'أدرار', 'الشلف', 'الأغواط', 'أم البواقي', 'باتنة', 'بجاية', 'بسكرة', 'بشار',
  'البليدة', 'البويرة', 'تمنراست', 'تبسة', 'تلمسان', 'تيارت', 'تيزي وزو', 'الجزائر',
  'الجلفة', 'جيجل', 'سطيف', 'سعيدة', 'سكيكدة', 'سيدي بلعباس', 'عنابة', 'قالمة',
  'قسنطينة', 'المدية', 'مستغانم', 'المسيلة', 'معسكر', 'ورقلة', 'وهران', 'البيض',
  'إليزي', 'برج بوعريريج', 'بومرداس', 'الطارف', 'تندوف', 'تيسمسيلت', 'الوادي',
  'خنشلة', 'سوق أهراس', 'تيبازة', 'ميلة', 'عين الدفلى', 'النعامة', 'عين تموشنت',
  'غرداية', 'غليزان', 'تيميمون', 'برج باجي مختار', 'أولاد جلال', 'بني عباس',
  'عين صالح', 'عين قزام', 'تقرت', 'جانت', 'المغير', 'المنيعة',
];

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

function slugify(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function normalizeWhatsapp(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0') && digits.length === 10) return `213${digits.slice(1)}`;
  return digits;
}

function normalizeHexColor(raw) {
  const v = String(raw || '').trim();
  return /^#[0-9A-Fa-f]{6}$/.test(v) ? v.toLowerCase() : '#0f766e';
}

function normalizeHttpsUrl(raw, fallback) {
  const v = String(raw || '').trim();
  if (!v) return fallback;
  if (/^https?:\/\//i.test(v)) return v.replace(/\/+$/, '');
  return `https://${v.replace(/\/+$/, '')}`;
}

function generatePassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(10);
  let body = '';
  for (let i = 0; i < bytes.length; i++) {
    body += alphabet[bytes[i] % alphabet.length];
  }
  return `DZ-${body.slice(0, 5)}-${body.slice(5)}`;
}

function generateOrdersToken() {
  return crypto.randomBytes(24).toString('hex');
}

function dollarQuoteJson(obj) {
  const json = JSON.stringify(obj, null, 2);
  let tag = 'storedz_seed';
  while (json.includes(`$${tag}$`)) {
    tag += '_x';
  }
  return `$${tag}$\n${json}\n$${tag}$`;
}

function buildStarterProduct(cfg) {
  return {
    name: cfg.productName,
    type: 'منتج مميز',
    tagline: 'جودة عالية وتوصيل سريع لـ 58 ولاية — الدفع عند الاستلام',
    description: `اطلب ${cfg.productName} الآن من ${cfg.storeName} واستفد من التوصيل السريع والدفع عند الاستلام بكل أمان.`,
    price: cfg.price,
    currency: 'د.ج',
    oldPrice: cfg.oldPrice,
    badge: 'عرض خاص',
    maxQty: 10,
    guaranteeText: 'توصيل سريع لـ 58 ولاية • الدفع عند الاستلام',
    slug: 'main-product',
    template_id: 'storedz',
    theme_color: cfg.themeColor,
    sheet_tab: 'Orders',
    cities: ALGERIA_WILAYAS,
    thankYou: {
      message: 'شكراً لطلبك! سيتصل بك فريقنا قريباً لتأكيد التفاصيل وإرسال الطلب.',
      autoWhatsapp: false,
      upsell: {
        enabled: false,
        title: 'عرض إضافي خاص لطلبك',
        description: 'أضف قطعة إضافية بسعر مخفض عند التأكيد الهاتفي.',
        oldPrice: cfg.oldPrice,
        price: Math.max(500, Math.round(cfg.price * 0.7)),
        whatsappText: `أريد إضافة العرض الخاص لمنتج ${cfg.productName} إلى طلبي`,
      },
    },
    whatsappNumber: cfg.whatsapp,
    email: cfg.email,
    landingUrl: cfg.landingUrl,
    tracking: {
      metaPixelId: '',
      tiktokPixelId: '',
    },
    images: [
      {
        src: '/images/product-front.jpg',
        title: 'الصورة الرئيسية',
        desc: 'ارفع الصورة الرئيسية للمنتج من لوحة التحكم',
      },
      {
        src: '/images/product-side.jpg',
        title: 'تفاصيل المنتج',
        desc: 'ارفع صورة إضافية توضّح تفاصيل المنتج',
      },
    ],
    features: [
      {
        icon: '✨',
        title: 'جودة مضمونة',
        description: 'منتج مختار بعناية ومطابق للصور والمواصفات.',
      },
      {
        icon: '🚚',
        title: 'توصيل لجميع الولايات',
        description: 'توصيل سريع إلى 58 ولاية لباب المنزل أو مكتب التوصيل.',
      },
      {
        icon: '🤝',
        title: 'الدفع عند الاستلام',
        description: 'لا تدفع أي مبلغ مسبقاً — ادفع نقداً عند استلام طلبك.',
      },
    ],
    steps: [
      {
        number: '01',
        title: 'اطلب الآن',
        description: 'املأ استمارة الطلب السريع في الصفحة.',
      },
      {
        number: '02',
        title: 'تأكيد هاتفي',
        description: 'يتصل بك فريقنا لتأكيد طلبك وعنوان التوصيل.',
      },
      {
        number: '03',
        title: 'الدفع عند الاستلام',
        description: 'استلم منتجك أولاً ثم ادفع بكل أمان.',
      },
    ],
    testimonials: [],
    faq: [
      {
        question: 'كم يستغرق التوصيل؟',
        answer: 'يستغرق التوصيل عادةً من 1 إلى 3 أيام عمل حسب الولاية.',
      },
      {
        question: 'كيف يتم الدفع؟',
        answer: 'الدفع يكون نقداً عند استلام المنتج (COD).',
      },
    ],
    footer: {
      brand: cfg.storeName,
      description: `متجر ${cfg.storeName} — توصيل سريع لـ 58 ولاية والدفع عند الاستلام.`,
      email: cfg.email,
      phone: cfg.whatsapp,
      socialLinks: {
        instagram: '',
        twitter: '',
        tiktok: '',
      },
    },
  };
}

function generateClientFiles(cfg, outDir) {
  fs.mkdirSync(outDir, { recursive: true });

  const baseSchemaSql = fs.readFileSync(SCHEMA_SQL_PATH, 'utf8').trim();
  const starterProduct = buildStarterProduct(cfg);
  const quotedJson = dollarQuoteJson(starterProduct);
  const safeThemeColor = cfg.themeColor.replace(/'/g, '');

  const combinedSql = [
    `-- ============================================================`,
    `-- StoreDz Client Provisioning SQL: ${cfg.storeName} (${cfg.slug})`,
    `-- Generated: ${new Date().toISOString()}`,
    `-- Run this entire file ONCE in Supabase SQL Editor.`,
    `-- ============================================================`,
    '',
    baseSchemaSql,
    '',
    '-- Seed client store & starter product (StoreDz template)',
    `update public.product_settings`,
    `set data = ${quotedJson}::jsonb,`,
    `    updated_at = now()`,
    `where id = 1;`,
    '',
    `insert into public.products (slug, template_id, theme_color, sheet_tab, data)`,
    `values ('main-product', 'storedz', '${safeThemeColor}', 'Orders', ${quotedJson}::jsonb)`,
    `on conflict (slug) do update set`,
    `  template_id = excluded.template_id,`,
    `  theme_color = excluded.theme_color,`,
    `  sheet_tab = excluded.sheet_tab,`,
    `  data = excluded.data,`,
    `  updated_at = now();`,
    '',
  ].join('\n');

  const supabaseUrl = cfg.supabaseUrl || 'https://REPLACE_PROJECT_REF.supabase.co';
  const supabasePub = cfg.supabasePub || 'REPLACE_WITH_SUPABASE_PUBLISHABLE_KEY';
  const supabaseSecret = cfg.supabaseSecret || 'REPLACE_WITH_SUPABASE_SECRET_KEY';
  const sheetWebhook = cfg.sheetWebhook || 'https://script.google.com/macros/s/REPLACE_WITH_WEB_APP_URL/exec';
  const geminiKey = cfg.geminiKey || '';

  const dashboardEnv = [
    `# ============================================================`,
    `# Vercel Environment Variables — DASHBOARD (${cfg.slug})`,
    `# Use "Import .env" in Vercel Project Settings -> Environment Variables`,
    `# ============================================================`,
    `PRODUCT_CONFIG_SOURCE=supabase`,
    `NEXT_PUBLIC_SUPABASE_URL=${supabaseUrl}`,
    `SUPABASE_SECRET_KEY=${supabaseSecret}`,
    `DASHBOARD_PASSWORD=${cfg.dashboardPassword}`,
    `GOOGLE_SHEET_WEBHOOK=${sheetWebhook}`,
    `GOOGLE_SHEET_ACCESS_TOKEN=${cfg.ordersToken}`,
    `GEMINI_API_KEY=${geminiKey}`,
    `GEMINI_MODEL=gemini-3.1-flash-lite`,
    `GEMINI_FALLBACK_MODEL=gemini-3.5-flash-lite`,
    '',
  ].join('\n');

  const landingEnv = [
    `# ============================================================`,
    `# Vercel Environment Variables — LANDING PAGE (${cfg.slug})`,
    `# Use "Import .env" in Vercel Project Settings -> Environment Variables`,
    `# ============================================================`,
    `PRODUCT_CONFIG_SOURCE=supabase`,
    `NEXT_PUBLIC_SUPABASE_URL=${supabaseUrl}`,
    `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=${supabasePub}`,
    `NEXT_PUBLIC_WHATSAPP_NUMBER=${cfg.whatsapp}`,
    `GOOGLE_SHEET_WEBHOOK=${sheetWebhook}`,
    `GOOGLE_SHEET_ACCESS_TOKEN=${cfg.ordersToken}`,
    '',
  ].join('\n');

  const googleSheetGuide = [
    `إعداد جدول الطلبات Google Sheets للعميل: ${cfg.storeName} (${cfg.slug})`,
    `================================================================`,
    `1. افتح Google Sheet القالب واعمل File -> Make a copy باسم: طلبات - ${cfg.storeName}`,
    `2. شارك الجدول مع بريد العميل (${cfg.email || 'أدخل بريد العميل'}) بصلاحية Editor.`,
    `3. من Extensions -> Apps Script -> Project Settings -> Script Properties أضف:`,
    `   - ORDERS_ACCESS_TOKEN = ${cfg.ordersToken}`,
    `   - ORDERS_SHEET_NAME   = Orders`,
    `4. اضغط Deploy -> New deployment -> Web app (Execute as: Me | Who has access: Anyone).`,
    `5. انسخ رابط Web app URL وضعه مكان GOOGLE_SHEET_WEBHOOK في ملفي:`,
    `   - 2-vercel-dashboard.env`,
    `   - 3-vercel-landing.env`,
    '',
  ].join('\n');

  const handoverMessage = [
    `السلام عليكم ورحمة الله 👋`,
    `تم تجهيز متجرك الإلكتروني بنجاح بنظام **StoreDz** 🎉`,
    ``,
    `🛍️ رابط صفحة الهبوط (المتجر):`,
    `${cfg.landingUrl}`,
    ``,
    `🎛️ رابط لوحة التحكم (لإدارة المنتجات والطلبات):`,
    `${cfg.dashboardUrl}`,
    ``,
    `🔑 كلمة المرور للدخول أول مرة:`,
    `${cfg.dashboardPassword}`,
    ``,
    `📌 خطوات البدء السريعة (دقيقتين):`,
    `1. افتح رابط لوحة التحكم وسجّل الدخول بكلمة المرور أعلاه.`,
    `2. يُنصح بتغيير كلمة المرور فور الدخول من تبويب (🔑 كلمة المرور).`,
    `3. من تبويب (🖼️ الصور) ارفع صور منتجك، ومن (📦 المنتج) عدّل السعر والوصف ثم اضغط (💾 حفظ التغييرات).`,
    `4. استخدم زر (🔗 نسخ رابط صفحة الهبوط) لإطلاق إعلاناتك مباشرة، وتابع الطلبات من تبويب (🧾 الطلبات).`,
    ``,
    `بالتوفيق في مبيعاتك! 🚀`,
    '',
  ].join('\n');

  const files = [
    ['1-supabase.sql', combinedSql],
    ['2-vercel-dashboard.env', dashboardEnv],
    ['3-vercel-landing.env', landingEnv],
    ['4-google-sheet-setup.txt', googleSheetGuide],
    ['5-handover-whatsapp.txt', handoverMessage],
  ];

  for (const [filename, content] of files) {
    fs.writeFileSync(path.join(outDir, filename), content, 'utf8');
  }

  return {
    outDir,
    files: files.map(([name]) => name),
    dashboardPassword: cfg.dashboardPassword,
    ordersToken: cfg.ordersToken,
  };
}

async function runCli() {
  const args = parseArgs(process.argv.slice(2));
  const nonInteractive = Boolean(args['non-interactive']);

  let slug = slugify(args.slug || '');
  let storeName = String(args.store || '').trim();
  let whatsapp = normalizeWhatsapp(args.whatsapp || '');
  let email = String(args.email || '').trim();
  let productName = String(args.product || '').trim();
  let price = Number(args.price || 0);
  let oldPrice = Number(args['old-price'] || 0);
  let themeColor = normalizeHexColor(args.color || '#0f766e');
  let landingUrl = String(args['landing-url'] || '').trim();
  let dashboardUrl = String(args['dashboard-url'] || '').trim();
  let supabaseUrl = String(args['supabase-url'] || '').trim();
  let supabasePub = String(args['supabase-pub'] || '').trim();
  let supabaseSecret = String(args['supabase-secret'] || '').trim();
  let sheetWebhook = String(args['sheet-webhook'] || '').trim();
  let geminiKey = String(args['gemini-key'] || '').trim();

  if (!nonInteractive) {
    const rl = readline.createInterface({ input, output });
    try {
      console.log('\n=================================================');
      console.log('🚀 مولّد حزمة عميل جديد — StoreDz Client Kit');
      console.log('=================================================\n');

      if (!storeName) {
        storeName = (await rl.question('1) اسم متجر العميل (مثال: متجر النخبة DZ): ')).trim() || 'متجر جديد';
      }
      if (!slug) {
        const defaultSlug = slugify(storeName) || `client-${Date.now().toString().slice(-4)}`;
        const enteredSlug = (await rl.question(`2) معرّف العميل بالإنجليزية [${defaultSlug}]: `)).trim();
        slug = slugify(enteredSlug || defaultSlug) || defaultSlug;
      }
      if (!whatsapp) {
        const rawWa = (await rl.question('3) رقم واتساب العميل (مثال 0555123456 أو 213555123456): ')).trim();
        whatsapp = normalizeWhatsapp(rawWa);
      }
      if (!email) {
        email = (await rl.question('4) البريد الإلكتروني للعميل (اختياري): ')).trim();
      }
      if (!productName) {
        productName = (await rl.question('5) اسم المنتج الأول [منتج مميز]: ')).trim() || 'منتج مميز';
      }
      if (!price || !Number.isFinite(price)) {
        const rawPrice = (await rl.question('6) السعر الحالي بالدينار [3500]: ')).trim();
        price = Number(rawPrice) > 0 ? Number(rawPrice) : 3500;
      }
      if (!oldPrice || !Number.isFinite(oldPrice)) {
        const suggestedOld = Math.round(price * 1.3);
        const rawOld = (await rl.question(`7) السعر السابق قبل التخفيض [${suggestedOld}]: `)).trim();
        oldPrice = Number(rawOld) > 0 ? Number(rawOld) : suggestedOld;
      }
      const rawColor = (await rl.question(`8) اللون الرئيسي Hex [${themeColor}]: `)).trim();
      if (rawColor) themeColor = normalizeHexColor(rawColor);

      const defaultLanding = `https://${slug}-store.vercel.app`;
      const defaultDash = `https://${slug}-admin.vercel.app`;
      if (!landingUrl) {
        landingUrl = (await rl.question(`9) رابط المتجر المتوقع على Vercel [${defaultLanding}]: `)).trim() || defaultLanding;
      }
      if (!dashboardUrl) {
        dashboardUrl = (await rl.question(`10) رابط لوحة التحكم على Vercel [${defaultDash}]: `)).trim() || defaultDash;
      }
    } finally {
      rl.close();
    }
  } else {
    storeName = storeName || 'متجر تجريبي';
    slug = slug || slugify(storeName) || `client-${Date.now().toString().slice(-4)}`;
    productName = productName || 'منتج مميز';
    price = Number.isFinite(price) && price > 0 ? price : 3500;
    oldPrice = Number.isFinite(oldPrice) && oldPrice > 0 ? oldPrice : Math.round(price * 1.3);
    landingUrl = normalizeHttpsUrl(landingUrl, `https://${slug}-store.vercel.app`);
    dashboardUrl = normalizeHttpsUrl(dashboardUrl, `https://${slug}-admin.vercel.app`);
  }

  landingUrl = normalizeHttpsUrl(landingUrl, `https://${slug}-store.vercel.app`);
  dashboardUrl = normalizeHttpsUrl(dashboardUrl, `https://${slug}-admin.vercel.app`);

  const outBase = args.out ? path.resolve(String(args.out)) : DEFAULT_OUT_BASE;
  const outDir = path.join(outBase, slug);

  const result = generateClientFiles(
    {
      slug,
      storeName,
      whatsapp,
      email,
      productName,
      price,
      oldPrice,
      themeColor,
      landingUrl,
      dashboardUrl,
      supabaseUrl,
      supabasePub,
      supabaseSecret,
      sheetWebhook,
      geminiKey,
      dashboardPassword: generatePassword(),
      ordersToken: generateOrdersToken(),
    },
    outDir,
  );

  console.log('\n✅ تم إنشاء حزمة العميل بنجاح في:');
  console.log(`   ${result.outDir}\n`);
  console.log('الملفات الجاهزة:');
  result.files.forEach((f) => console.log(`   • ${f}`));
  console.log(`\n🔑 كلمة المرور المولّدة للعميل: ${result.dashboardPassword}`);
  console.log('📌 ملاحظة أمان: مجلد clients/ مستبعد تلقائياً من Git ومن verify:bundle.\n');
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error('❌ تعذر إنشاء حزمة العميل:', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  buildStarterProduct,
  dollarQuoteJson,
  generateClientFiles,
  generateOrdersToken,
  generatePassword,
  normalizeHexColor,
  normalizeWhatsapp,
  slugify,
};
