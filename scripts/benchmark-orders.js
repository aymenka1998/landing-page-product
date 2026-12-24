const { performance } = require('node:perf_hooks');
const { buildOrderIndex, filterOrderIndex, exportOrdersToCsv, orderStatus } = require('../lib/orders-engine');

const CITIES = ['الجزائر', 'وهران', 'قسنطينة', 'سطيف', 'عنابة', 'باتنة', 'تلمسان', 'بجاية'];
const STATUSES = ['جديد', 'قيد التأكيد', 'مؤكد', 'قيد التوصيل', 'مكتمل', 'ملغي'];

function generateOrders(count) {
  const list = new Array(count);
  for (let i = 0; i < count; i++) {
    list[i] = {
      rowNumber: i + 2,
      timestamp: '2026-06-01T12:00:00.000Z',
      orderId: `ORD-${String(i + 1).padStart(6, '0')}`,
      customerName: `عميل رقم ${i + 1}`,
      phone: `055${String(1000000 + (i % 8999999))}`,
      product: i % 2 === 0 ? 'ساعة ذكية برو' : 'سماعة رياضية',
      quantity: (i % 3) + 1,
      city: CITIES[i % CITIES.length],
      address: `حي رقم ${(i % 50) + 1}`,
      total: ((i % 3) + 1) * 3500,
      status: STATUSES[i % STATUSES.length],
    };
  }
  return list;
}

function legacyFilter(orders, query, status) {
  const q = query.trim().toLowerCase();
  return orders.filter((o) => {
    const haystack = JSON.stringify(o).toLowerCase();
    return (!q || haystack.includes(q)) && (!status || orderStatus(o) === status);
  });
}

function mb(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function runBenchmarks(scales = [1000, 10000, 50000]) {
  const results = [];
  for (const n of scales) {
    const orders = generateOrders(n);
    const query = 'الجزائر';
    const status = 'جديد';

    const tLegacy0 = performance.now();
    const legacyHits = legacyFilter(orders, query, status);
    const legacyFilterMs = Number((performance.now() - tLegacy0).toFixed(2));

    const tIdx0 = performance.now();
    const index = buildOrderIndex(orders);
    const indexBuildMs = Number((performance.now() - tIdx0).toFixed(2));

    const tFast0 = performance.now();
    const indexedHits = filterOrderIndex(index, { query, status });
    const indexedFilterMs = Number((performance.now() - tFast0).toFixed(2));

    const tCsv0 = performance.now();
    const csv = exportOrdersToCsv(indexedHits);
    const csvMs = Number((performance.now() - tCsv0).toFixed(2));

    const mem = process.memoryUsage();
    results.push({
      scale: n,
      matchedRows: indexedHits.length,
      parityOk: legacyHits.length === indexedHits.length,
      legacyFilterMs,
      indexBuildMs,
      indexedFilterMs,
      speedupFactor: indexedFilterMs > 0 ? Number((legacyFilterMs / indexedFilterMs).toFixed(2)) : null,
      csvExportMs: csvMs,
      csvBytes: Buffer.byteLength(csv, 'utf8'),
      rssMB: mb(mem.rss),
      heapUsedMB: mb(mem.heapUsed),
    });
  }
  return results;
}

if (require.main === module) {
  const results = runBenchmarks();
  console.table(results);
}

module.exports = { runBenchmarks };
