// Official 69 Algerian Wilayas (01-58 classic + 59-69 newly promoted wilayas).
// Wilayas 59-69 include `parentCode` so carrier APIs that still accept 1-58
// automatically map rates and parcels without failing.

const WILAYAS_DZ = [
  { code: 1, name: 'أدرار', nameFr: 'Adrar', parentCode: null, zone: 'south' },
  { code: 2, name: 'الشلف', nameFr: 'Chlef', parentCode: null, zone: 'north' },
  { code: 3, name: 'الأغواط', nameFr: 'Laghouat', parentCode: null, zone: 'highlands' },
  { code: 4, name: 'أم البواقي', nameFr: 'Oum El Bouaghi', parentCode: null, zone: 'east' },
  { code: 5, name: 'باتنة', nameFr: 'Batna', parentCode: null, zone: 'east' },
  { code: 6, name: 'بجاية', nameFr: 'Béjaïa', parentCode: null, zone: 'north' },
  { code: 7, name: 'بسكرة', nameFr: 'Biskra', parentCode: null, zone: 'highlands' },
  { code: 8, name: 'بشار', nameFr: 'Béchar', parentCode: null, zone: 'south' },
  { code: 9, name: 'البليدة', nameFr: 'Blida', parentCode: null, zone: 'north' },
  { code: 10, name: 'البويرة', nameFr: 'Bouira', parentCode: null, zone: 'north' },
  { code: 11, name: 'تمنراست', nameFr: 'Tamanrasset', parentCode: null, zone: 'deep_south' },
  { code: 12, name: 'تبسة', nameFr: 'Tébessa', parentCode: null, zone: 'east' },
  { code: 13, name: 'تلمسان', nameFr: 'Tlemcen', parentCode: null, zone: 'north' },
  { code: 14, name: 'تيارت', nameFr: 'Tiaret', parentCode: null, zone: 'north' },
  { code: 15, name: 'تيزي وزو', nameFr: 'Tizi Ouzou', parentCode: null, zone: 'north' },
  { code: 16, name: 'الجزائر', nameFr: 'Alger', parentCode: null, zone: 'north' },
  { code: 17, name: 'الجلفة', nameFr: 'Djelfa', parentCode: null, zone: 'highlands' },
  { code: 18, name: 'جيجل', nameFr: 'Jijel', parentCode: null, zone: 'east' },
  { code: 19, name: 'سطيف', nameFr: 'Sétif', parentCode: null, zone: 'east' },
  { code: 20, name: 'سعيدة', nameFr: 'Saïda', parentCode: null, zone: 'north' },
  { code: 21, name: 'سكيكدة', nameFr: 'Skikda', parentCode: null, zone: 'east' },
  { code: 22, name: 'سيدي بلعباس', nameFr: 'Sidi Bel Abbès', parentCode: null, zone: 'north' },
  { code: 23, name: 'عنابة', nameFr: 'Annaba', parentCode: null, zone: 'east' },
  { code: 24, name: 'قالمة', nameFr: 'Guelma', parentCode: null, zone: 'east' },
  { code: 25, name: 'قسنطينة', nameFr: 'Constantine', parentCode: null, zone: 'east' },
  { code: 26, name: 'المدية', nameFr: 'Médéa', parentCode: null, zone: 'north' },
  { code: 27, name: 'مستغانم', nameFr: 'Mostaganem', parentCode: null, zone: 'north' },
  { code: 28, name: 'المسيلة', nameFr: "M'Sila", parentCode: null, zone: 'north' },
  { code: 29, name: 'معسكر', nameFr: 'Mascara', parentCode: null, zone: 'north' },
  { code: 30, name: 'ورقلة', nameFr: 'Ouargla', parentCode: null, zone: 'highlands' },
  { code: 31, name: 'وهران', nameFr: 'Oran', parentCode: null, zone: 'north' },
  { code: 32, name: 'البيض', nameFr: 'El Bayadh', parentCode: null, zone: 'highlands' },
  { code: 33, name: 'إليزي', nameFr: 'Illizi', parentCode: null, zone: 'deep_south' },
  { code: 34, name: 'برج بوعريريج', nameFr: 'Bordj Bou Arréridj', parentCode: null, zone: 'north' },
  { code: 35, name: 'بومرداس', nameFr: 'Boumerdès', parentCode: null, zone: 'north' },
  { code: 36, name: 'الطارف', nameFr: 'El Tarf', parentCode: null, zone: 'east' },
  { code: 37, name: 'تندوف', nameFr: 'Tindouf', parentCode: null, zone: 'deep_south' },
  { code: 38, name: 'تيسمسيلت', nameFr: 'Tissemsilt', parentCode: null, zone: 'north' },
  { code: 39, name: 'الوادي', nameFr: 'El Oued', parentCode: null, zone: 'highlands' },
  { code: 40, name: 'خنشلة', nameFr: 'Khenchela', parentCode: null, zone: 'east' },
  { code: 41, name: 'سوق أهراس', nameFr: 'Souk Ahras', parentCode: null, zone: 'east' },
  { code: 42, name: 'تيبازة', nameFr: 'Tipaza', parentCode: null, zone: 'north' },
  { code: 43, name: 'ميلة', nameFr: 'Mila', parentCode: null, zone: 'east' },
  { code: 44, name: 'عين الدفلى', nameFr: 'Aïn Defla', parentCode: null, zone: 'north' },
  { code: 45, name: 'النعامة', nameFr: 'Naâma', parentCode: null, zone: 'highlands' },
  { code: 46, name: 'عين تموشنت', nameFr: 'Aïn Témouchent', parentCode: null, zone: 'north' },
  { code: 47, name: 'غرداية', nameFr: 'Ghardaïa', parentCode: null, zone: 'highlands' },
  { code: 48, name: 'غليزان', nameFr: 'Relizane', parentCode: null, zone: 'north' },
  { code: 49, name: 'تيميمون', nameFr: 'Timimoun', parentCode: null, zone: 'south' },
  { code: 50, name: 'برج باجي مختار', nameFr: 'Bordj Badji Mokhtar', parentCode: null, zone: 'deep_south' },
  { code: 51, name: 'أولاد جلال', nameFr: 'Ouled Djellal', parentCode: null, zone: 'highlands' },
  { code: 52, name: 'بني عباس', nameFr: 'Béni Abbès', parentCode: null, zone: 'south' },
  { code: 53, name: 'عين صالح', nameFr: 'In Salah', parentCode: null, zone: 'south' },
  { code: 54, name: 'عين قزام', nameFr: 'In Guezzam', parentCode: null, zone: 'deep_south' },
  { code: 55, name: 'تقرت', nameFr: 'Touggourt', parentCode: null, zone: 'highlands' },
  { code: 56, name: 'جانت', nameFr: 'Djanet', parentCode: null, zone: 'deep_south' },
  { code: 57, name: 'المغير', nameFr: "El M'Ghair", parentCode: null, zone: 'highlands' },
  { code: 58, name: 'المنيعة', nameFr: 'El Meniaa', parentCode: null, zone: 'south' },
  // 11 Newly promoted wilayas (59-69)
  { code: 59, name: 'أفلو', nameFr: 'Aflou', parentCode: 3, zone: 'highlands' },
  { code: 60, name: 'بريكة', nameFr: 'Barika', parentCode: 5, zone: 'east' },
  { code: 61, name: 'القنطرة', nameFr: 'El Kantara', parentCode: 7, zone: 'highlands' },
  { code: 62, name: 'بئر العاتر', nameFr: 'Bir El Ater', parentCode: 12, zone: 'east' },
  { code: 63, name: 'العريشة', nameFr: 'El Aricha', parentCode: 13, zone: 'north' },
  { code: 64, name: 'قصر الشلالة', nameFr: 'Ksar Chellala', parentCode: 14, zone: 'north' },
  { code: 65, name: 'عين وسارة', nameFr: 'Aïn Oussera', parentCode: 17, zone: 'highlands' },
  { code: 66, name: 'مسعد', nameFr: 'Messaad', parentCode: 17, zone: 'highlands' },
  { code: 67, name: 'قصر البخاري', nameFr: 'Ksar El Boukhari', parentCode: 26, zone: 'north' },
  { code: 68, name: 'بوسعادة', nameFr: 'Bou Saâda', parentCode: 28, zone: 'north' },
  { code: 69, name: 'الأبيض سيدي الشيخ', nameFr: 'El Abiodh Sidi Cheikh', parentCode: 32, zone: 'highlands' },
];

const WILAYA_BY_CODE = new Map(WILAYAS_DZ.map((w) => [w.code, w]));

function normalizeWilayaName(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^\d{1,2}\s*[-–—:.]\s*/, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/['’`\-_]/g, ' ')
    .replace(/\s+/g, ' ');
}

const WILAYA_BY_NAME = new Map();
for (const w of WILAYAS_DZ) {
  WILAYA_BY_NAME.set(normalizeWilayaName(w.name), w);
  WILAYA_BY_NAME.set(normalizeWilayaName(w.nameFr), w);
  WILAYA_BY_NAME.set(normalizeWilayaName(w.nameFr.normalize('NFD').replace(/[\u0300-\u036f]/g, '')), w);
}

function findWilaya(identifier) {
  if (identifier === null || identifier === undefined || identifier === '') return null;
  if (typeof identifier === 'number' && Number.isInteger(identifier)) {
    return WILAYA_BY_CODE.get(identifier) || null;
  }
  const str = String(identifier).trim();
  const codeMatch = str.match(/^0*(\d{1,2})(?:\s*[-–—:.]|$)/);
  if (codeMatch) {
    const byCode = WILAYA_BY_CODE.get(Number(codeMatch[1]));
    if (byCode) return byCode;
  }
  const exactNum = Number(str);
  if (Number.isInteger(exactNum) && WILAYA_BY_CODE.has(exactNum)) {
    return WILAYA_BY_CODE.get(exactNum);
  }
  return WILAYA_BY_NAME.get(normalizeWilayaName(str)) || null;
}

function defaultRatesForZone(code, zone, originWilayaCode = 24) {
  if (code === Number(originWilayaCode)) {
    return { home: 400, desk: 250 };
  }
  switch (zone) {
    case 'east':
      return { home: 600, desk: 400 };
    case 'north':
      return { home: 700, desk: 450 };
    case 'highlands':
      return { home: 900, desk: 550 };
    case 'south':
      return { home: 1300, desk: 850 };
    case 'deep_south':
      return { home: 1600, desk: 1000 };
    default:
      return { home: 700, desk: 450 };
  }
}

function buildDefaultWilayaRates(originWilayaCode = 24) {
  return WILAYAS_DZ.map((w) => {
    const rates = defaultRatesForZone(w.code, w.zone, originWilayaCode);
    return {
      code: w.code,
      name: w.name,
      nameFr: w.nameFr,
      parentCode: w.parentCode,
      home: rates.home,
      desk: rates.desk,
      active: true,
    };
  });
}

function buildDefaultShippingSettings(originWilayaCode = 24) {
  const safeOrigin = WILAYA_BY_CODE.has(Number(originWilayaCode)) ? Number(originWilayaCode) : 24;
  return {
    version: 1,
    originWilayaCode: safeOrigin,
    carrier: 'manual',
    carrierLabel: 'إدخال يدوي (بدون ربط API)',
    ecotrackBaseUrl: '',
    homeDeliveryEnabled: true,
    stopDeskEnabled: true,
    defaultHomePrice: 700,
    defaultDeskPrice: 450,
    freeShippingThreshold: 0,
    lastSyncedAt: null,
    wilayas: buildDefaultWilayaRates(safeOrigin),
  };
}

module.exports = {
  WILAYAS_DZ,
  WILAYA_BY_CODE,
  buildDefaultShippingSettings,
  buildDefaultWilayaRates,
  defaultRatesForZone,
  findWilaya,
  normalizeWilayaName,
};
