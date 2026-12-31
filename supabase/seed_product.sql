-- Run this once after schema.sql to seed clean starter product data.
-- Replace placeholder values from the dashboard before launching ads.
update public.product_settings
set data = $$
{
  "name": "اسم منتجك هنا",
  "type": "فئة المنتج",
  "tagline": "عنوان تسويقي قصير وواضح يبرز أهم فائدة لمنتجك",
  "description": "اكتب وصفاً مختصراً وصادقاً لمنتجك من لوحة التحكم يوضح الفائدة الرئيسية ولماذا يناسب عملاءك.",
  "price": 3500,
  "currency": "د.ج",
  "oldPrice": 4500,
  "template_id": "storedz",
  "theme_color": "#0f766e",
  "sheet_tab": "Orders",
  "badge": "عرض خاص",
  "maxQty": 10,
  "guaranteeText": "توصيل سريع | الدفع عند الاستلام",
  "cities": [
    "أدرار", "الشلف", "الأغواط", "أم البواقي", "باتنة", "بجاية", "بسكرة", "بشار",
    "البليدة", "البويرة", "تمنراست", "تبسة", "تلمسان", "تيارت", "تيزي وزو", "الجزائر",
    "الجلفة", "جيجل", "سطيف", "سعيدة", "سكيكدة", "سيدي بلعباس", "عنابة", "قالمة",
    "قسنطينة", "المدية", "مستغانم", "المسيلة", "معسكر", "ورقلة", "وهران", "البيض",
    "إليزي", "برج بوعريريج", "بومرداس", "الطارف", "تندوف", "تيسمسيلت", "الوادي",
    "خنشلة", "سوق أهراس", "تيبازة", "ميلة", "عين الدفلى", "النعامة", "عين تموشنت",
    "غرداية", "غليزان", "تيميمون", "برج باجي مختار", "أولاد جلال", "بني عباس",
    "عين صالح", "عين قزام", "تقرت", "جانت", "المغير", "المنيعة",
    "أفلو", "بريكة", "القنطرة", "بئر العاتر", "العريشة", "قصر الشلالة",
    "عين وسارة", "مسعد", "قصر البخاري", "بوسعادة", "الأبيض سيدي الشيخ"
  ],
  "shipping": {
    "mode": "store",
    "customHomePrice": 700,
    "customDeskPrice": 450
  },
  "thankYou": {
    "message": "شكراً لطلبك، سنتواصل معك قريباً لتأكيد التفاصيل والشحن.",
    "autoWhatsapp": false,
    "upsell": {
      "enabled": false,
      "title": "عرض إضافي خاص لطلبك",
      "description": "أضف قطعة إضافية أو خدمة مرافقة بسعر مخفض.",
      "oldPrice": 2000,
      "price": 1000,
      "whatsappText": "أريد إضافة العرض الخاص إلى طلبي"
    }
  },
  "whatsappNumber": "",
  "email": "",
  "landingUrl": "",
  "tracking": {
    "metaPixelId": "",
    "tiktokPixelId": ""
  },
  "images": [
    {
      "src": "/images/product-front.jpg",
      "title": "الصورة الرئيسية",
      "desc": "استبدل هذه الصورة بصورة منتجك من لوحة التحكم"
    },
    {
      "src": "/images/product-side.jpg",
      "title": "تفاصيل المنتج",
      "desc": "استبدل هذه الصورة بصورة إضافية لمنتجك"
    }
  ],
  "features": [
    {
      "icon": "✨",
      "title": "جودة عالية",
      "description": "أضف هنا الميزة الأولى الحقيقية لمنتجك."
    },
    {
      "icon": "🚚",
      "title": "توصيل لجميع الولايات",
      "description": "شحن سريع إلى باب المنزل أو مكتب التوصيل."
    },
    {
      "icon": "🤝",
      "title": "الدفع عند الاستلام",
      "description": "اطلب الآن وادفع فقط عند استلام المنتج."
    }
  ],
  "steps": [
    {
      "number": "01",
      "title": "اطلب الآن",
      "description": "املأ نموذج الطلب السريع في أسفل الصفحة."
    },
    {
      "number": "02",
      "title": "تأكيد الطلب",
      "description": "سنتواصل معك هاتفياً لتأكيد طلبك وعنوان التوصيل."
    },
    {
      "number": "03",
      "title": "الدفع عند الاستلام",
      "description": "استلم منتجك أولاً ثم ادفع بكل أمان."
    }
  ],
  "testimonials": [],
  "faq": [
    {
      "question": "كم يستغرق التوصيل؟",
      "answer": "يستغرق التوصيل عادةً من 1 إلى 3 أيام عمل حسب الولاية."
    },
    {
      "question": "كيف يمكنني الدفع؟",
      "answer": "الدفع يكون نقداً عند استلام المنتج."
    }
  ],
  "footer": {
    "brand": "اسم متجرك",
    "description": "وصف قصير لمتجرك يظهر في أسفل الصفحة.",
    "email": "",
    "phone": "",
    "socialLinks": {
      "instagram": "",
      "twitter": "",
      "tiktok": ""
    }
  }
}
$$::jsonb,
updated_at = now()
where id = 1;

-- Sync starter product into public.products if no main-product exists yet.
insert into public.products (slug, template_id, theme_color, sheet_tab, data)
select
  'main-product',
  coalesce(nullif(data->>'template_id', ''), 'storedz'),
  coalesce(nullif(data->>'theme_color', ''), '#0f766e'),
  coalesce(nullif(data->>'sheet_tab', ''), 'Orders'),
  data || jsonb_build_object(
    'slug', 'main-product',
    'template_id', coalesce(nullif(data->>'template_id', ''), 'storedz'),
    'theme_color', coalesce(nullif(data->>'theme_color', ''), '#0f766e'),
    'sheet_tab', coalesce(nullif(data->>'sheet_tab', ''), 'Orders')
  )
from public.product_settings
where id = 1 and data <> '{}'::jsonb
on conflict (slug) do nothing;
