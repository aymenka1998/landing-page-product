const { rest } = require('./supabase');

async function getReferencedStoragePaths(fetcher = rest) {
  const response = await fetcher('products?select=slug,data');
  const products = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(products)) throw new Error('تعذر التحقق من مراجع صورة المنتج.');
  const refs = new Set();
  for (const product of products) {
    if (!Array.isArray(product?.data?.images)) continue;
    for (const image of product.data.images) {
      if (typeof image?.storagePath === 'string' && image.storagePath) {
        refs.add(image.storagePath);
      }
    }
  }
  return refs;
}

async function isReferencedByAnyProduct(storagePath, fetcher = rest) {
  const refs = await getReferencedStoragePaths(fetcher);
  return refs.has(storagePath);
}

module.exports = { getReferencedStoragePaths, isReferencedByAnyProduct };
