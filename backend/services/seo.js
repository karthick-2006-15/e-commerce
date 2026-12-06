const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Category = require('../models/Category');
const Product = require('../models/Product');
const { getCache, setCache } = require('../utils/cache');
const { FREE_DELIVERY_THRESHOLD, DELIVERY_CHARGE } = require('../utils/pricing');

const SITE_ORIGIN = 'https://swamybakery.in';
const INDEX_HTML_PATH = path.join(__dirname, '../../frontend/index.html');

const KUMARI_SPECIAL_DEFAULTS = {
  name: 'Kumari Special',
  slug: 'kumari-special',
  displayHeading: 'Kanyakumari Special',
  seoTitle: 'Kanyakumari Special Snacks Online | Swamy Bakery',
  seoDescription: 'Explore authentic Kanyakumari special snacks, traditional banana chips, murukku and local favourites from Swamy Bakery.',
  introText: 'Discover authentic Kanyakumari special snacks prepared with traditional recipes from Monday Market, Neyyoor. Order crisp Nendran banana chips, savoury mixtures, and local favourites delivered fresh across India.',
  image: '/assets/hero-kanyakumari.webp',
};

const STATIC_PAGE_SEO = {
  '/': {
    title: 'Swamy Bakery | Authentic Kanyakumari Snacks & Traditional Sweets',
    description: 'Shop authentic Kanyakumari snacks, Nendran banana chips, traditional murukku and local favourites online from Swamy Bakery.',
    canonical: `${SITE_ORIGIN}/`,
    breadcrumb: null,
  },
  '/shop': {
    title: 'Shop Kanyakumari Snacks & Traditional Bakery Products Online | Swamy Bakery',
    description: 'Order fresh Kanyakumari banana chips, spicy mixture, and traditional South Indian snacks online from Swamy Bakery in Neyyoor & Monday Market.',
    canonical: `${SITE_ORIGIN}/shop`,
    breadcrumb: 'Shop',
  },
  '/about': {
    title: 'About Swamy Bakery | Traditional Bakery in Neyyoor & Monday Market, Kanyakumari',
    description: 'Learn the story of Swamy Bakery — serving fresh traditional snacks, banana chips, and South Indian bakery products from Monday Market, Neyyoor, Kanyakumari since 2000.',
    canonical: `${SITE_ORIGIN}/about`,
    breadcrumb: 'About Us',
  },
  '/contact': {
    title: 'Contact Swamy Bakery | Monday Market, Neyyoor, Kanyakumari',
    description: 'Contact Swamy Bakery at Monday Market, Neyyoor, Kanniyakumari, Tamil Nadu for fresh snack orders, bulk enquiries, and delivery support.',
    canonical: `${SITE_ORIGIN}/contact`,
    breadcrumb: 'Contact Us',
  },
  '/shipping-policy': {
    title: 'Shipping & Delivery Policy | Swamy Bakery Kanyakumari',
    description: 'Read Swamy Bakery shipping timelines, packaging standards, and delivery coverage from Kanyakumari across Tamil Nadu and India.',
    canonical: `${SITE_ORIGIN}/shipping-policy`,
    breadcrumb: 'Shipping Policy',
  },
  '/privacy-policy': {
    title: 'Privacy Policy | Swamy Bakery',
    description: 'Read how Swamy Bakery collects, protects, and uses customer order and account information.',
    canonical: `${SITE_ORIGIN}/privacy-policy`,
    breadcrumb: 'Privacy Policy',
  },
  '/terms': {
    title: 'Terms & Conditions | Swamy Bakery',
    description: 'Terms and conditions for ordering snacks and bakery products online from Swamy Bakery.',
    canonical: `${SITE_ORIGIN}/terms`,
    breadcrumb: 'Terms & Conditions',
  },
  '/return-policy': {
    title: 'Return & Refund Policy | Swamy Bakery',
    description: 'Read Swamy Bakery return, replacement, and refund policy for online snack orders.',
    canonical: `${SITE_ORIGIN}/return-policy`,
    breadcrumb: 'Return & Refund Policy',
  },
};

const NOINDEX_SPA_PATHS = new Set([
  '/cart',
  '/checkout',
  '/account',
  '/myorders',
  '/wishlist',
  '/order-success',
]);

// Original, culturally accurate Kanyakumari snack guides (no fabricated claims/reviews)
const GUIDES = [
  {
    slug: 'traditional-snacks-of-kanyakumari',
    title: 'Traditional Snacks of Kanyakumari You Should Try',
    seoTitle: 'Traditional Snacks of Kanyakumari You Should Try | Swamy Bakery',
    description: 'Explore the most loved traditional snacks of Kanyakumari — from crisp Nendran banana chips and savoury mixtures to festive South Indian classics from Neyyoor & Monday Market.',
    publishedAt: '2026-12-01',
    updatedAt: '2026-12-06',
    image: '/assets/hero-kanyakumari.webp',
    categoryLink: '/category/kumari-special',
    categoryLabel: 'Explore Kanyakumari Special Snacks',
    sections: [
      {
        heading: 'What Makes Kanyakumari Snacks Unique?',
        body: 'Located at the southernmost tip of Tamil Nadu where coastal flavours meet lush banana groves, Kanyakumari has a distinct snacking heritage. Across towns like Neyyoor, Monday Market, and Nagercoil, local bakeries prepare small-batch savoury snacks designed for crispness, aroma, and everyday tea-time enjoyment.',
      },
      {
        heading: 'Nendran Banana Chips & Ripen Banana Chips',
        body: 'Thinly sliced Nendran bananas fried to a golden crunch are among the most iconic snacks from Kanyakumari. Alongside classic salted banana chips, naturally sweet ripen banana chips offer a rich caramelised crispness that travels well across India.',
      },
      {
        heading: 'Savoury Mixtures — Spicy, Bombay, Gram & Sweet',
        body: 'South Indian mixtures are a staple in every Kanyakumari household. Whether you prefer fiery spicy mixture, crunchy gram mixture, classic Bombay mixture, or mildly sweet mixture, freshly prepared batches deliver balanced seasoning and crisp texture in every handful.',
      },
      {
        heading: 'Festive & Tea-Time Classics',
        body: 'Traditional delicacies such as Mundhiri Kothu and Achi Murukku hold a special place during festivals, family gatherings, and evening tea across Kanniyakumari District. At Swamy Bakery in Monday Market, Neyyoor, we continue this culinary heritage with fresh preparation and hygienic nationwide packing.',
      },
    ],
  },
  {
    slug: 'what-makes-kanyakumari-nendran-banana-chips-special',
    title: 'What Makes Kanyakumari Nendran Banana Chips Special?',
    seoTitle: 'What Makes Kanyakumari Nendran Banana Chips Special? | Swamy Bakery',
    description: 'Discover why Kanyakumari Nendran banana chips are famous for their crisp bite, golden colour, and traditional preparation at Swamy Bakery, Neyyoor.',
    publishedAt: '2026-12-02',
    updatedAt: '2026-12-06',
    image: '/assets/hero_banana_chips.webp',
    categoryLink: '/category/chips',
    categoryLabel: 'Shop Kanyakumari Banana Chips',
    sections: [
      {
        heading: 'Selecting the Right Nendran Bananas',
        body: 'Great banana chips begin with firm, mature Nendran bananas grown in the fertile soils of Kanyakumari and neighbouring regions. The starch balance of Nendran bananas creates a light, crisp snap without turning soggy.',
      },
      {
        heading: 'Uniform Slicing & Controlled Frying',
        body: 'Even thickness is essential so every chip cooks uniformly. Traditional batch frying keeps the slices crisp on the outside while preserving the natural aroma and flavour of the fruit.',
      },
      {
        heading: 'Classic Salted vs. Ripen Banana Chips',
        body: 'While classic banana chips highlight a clean, lightly salted crunch, ripen banana chips use riper slices for a naturally sweet, deeper golden finish. Both varieties are packed fresh at Swamy Bakery in 250g, 500g, and 1kg options.',
      },
    ],
  },
  {
    slug: 'guide-to-traditional-mundhiri-kothu',
    title: 'A Guide to Traditional Mundhiri Kothu from Kanyakumari',
    seoTitle: 'A Guide to Traditional Mundhiri Kothu | Swamy Bakery Kanyakumari',
    description: 'Learn about Mundhiri Kothu, the beloved festive sweet snack of Kanyakumari made with green gram, coconut, and jaggery.',
    publishedAt: '2026-12-03',
    updatedAt: '2026-12-06',
    image: '/assets/hero-brand.webp',
    categoryLink: '/category/kumari-special',
    categoryLabel: 'Browse Kanyakumari Special Snacks',
    sections: [
      {
        heading: 'A Cherished Kanyakumari Festive Tradition',
        body: 'Mundhiri Kothu (literally "bunch of grapes" in Tamil) is one of Kanyakumari’s most recognisable traditional sweets. Shaped into small bite-sized clusters, it is especially popular during Christmas, Deepavali, and family celebrations across Neyyoor and Nagercoil.',
      },
      {
        heading: 'Traditional Flavour & Texture',
        body: 'Traditionally prepared with roasted green gram (moong dal), grated coconut, jaggery, and aromatic cardamom dipped in a crisp rice-flour batter, Mundhiri Kothu balances a light crunchy shell with a warm, richly spiced centre.',
      },
      {
        heading: 'Enjoying Kanyakumari Favourites Year-Round',
        body: 'Explore Swamy Bakery’s Kanyakumari Special collection to discover fresh regional snacks crafted in Monday Market, Neyyoor, and delivered to your doorstep.',
      },
    ],
  },
  {
    slug: 'achi-murukku-south-indian-snack',
    title: 'Achi Murukku: A Traditional South Indian Snack',
    seoTitle: 'Achi Murukku: A Traditional South Indian Snack | Swamy Bakery',
    description: 'Discover the heritage of Achi Murukku (Rose Cookies), a crisp flower-shaped tea-time favourite across Kanyakumari and South India.',
    publishedAt: '2026-12-04',
    updatedAt: '2026-12-06',
    image: '/assets/hero-snacks.webp',
    categoryLink: '/shop',
    categoryLabel: 'Shop All Traditional Snacks',
    sections: [
      {
        heading: 'What is Achi Murukku?',
        body: 'Achi Murukku — often called Rose Cookies — is a delicate, flower-shaped crisp snack made by dipping a heated patterned iron mould (achi) into lightly sweetened batter and frying until golden and airy.',
      },
      {
        heading: 'Why It Is Loved Across Kanyakumari',
        body: 'In Kanniyakumari District, Achi Murukku is a signature accompaniment to afternoon filter coffee and festive gifting. Its lacy pattern gives it an unmistakable crunch that stays fresh when stored in an airtight container.',
      },
      {
        heading: 'Explore Fresh South Indian Snacks Online',
        body: 'Browse our fresh mixtures, banana chips, and Kanyakumari special snacks prepared daily at Swamy Bakery, Monday Market, Neyyoor.',
      },
    ],
  },
  {
    slug: 'how-to-store-banana-chips-and-traditional-snacks',
    title: 'How to Store Banana Chips and Traditional Snacks',
    seoTitle: 'How to Store Banana Chips & Traditional Snacks | Swamy Bakery',
    description: 'Practical storage tips to keep Kanyakumari banana chips, spicy mixture, and traditional South Indian snacks crisp and fresh for longer.',
    publishedAt: '2026-12-05',
    updatedAt: '2026-12-06',
    image: '/assets/hero-bakery.webp',
    categoryLink: '/category/mixture',
    categoryLabel: 'Shop Fresh Savoury Mixtures',
    sections: [
      {
        heading: 'Use Airtight Containers Immediately After Opening',
        body: 'Moisture in the air is the main reason crisp snacks lose their crunch. Once you open a pack of banana chips or mixture, transfer any remaining portion into a clean, dry airtight steel, glass, or food-grade container.',
      },
      {
        heading: 'Keep Away from Direct Sunlight & Kitchen Steam',
        body: 'Store snack jars in a cool, dry cupboard away from the stove, kettle steam, and direct afternoon sun. Heat accelerates staleness and softens fried snacks.',
      },
      {
        heading: 'Always Use a Dry Spoon',
        body: 'Avoid reaching into snack jars with damp hands. Serving with a dry spoon prevents humidity from entering the container and keeps your Kanyakumari snacks crisp until the last bite.',
      },
    ],
  },
  {
    slug: 'kanyakumari-special-snacks-online',
    title: 'Kanyakumari Special Snacks You Can Order Online',
    seoTitle: 'Kanyakumari Special Snacks You Can Order Online | Swamy Bakery',
    description: 'Order authentic Kanyakumari special snacks, banana chips, and freshly made mixtures online directly from Swamy Bakery in Monday Market, Neyyoor.',
    publishedAt: '2026-12-06',
    updatedAt: '2026-12-06',
    image: '/assets/hero-kanyakumari.webp',
    categoryLink: '/category/kumari-special',
    categoryLabel: 'Order Kanyakumari Special Online',
    sections: [
      {
        heading: 'From Monday Market, Neyyoor to Your Doorstep',
        body: 'Swamy Bakery has been serving families in Neyyoor and Monday Market, Kanniyakumari District since 2000. Now you can order our authentic regional snacks online with secure Razorpay checkout and tracked courier delivery across India.',
      },
      {
        heading: 'Choose Your Ideal Pack Size',
        body: 'Every snack is available in convenient 250g, 500g, and 1kg weights so you can try a quick tea-time pack or order family-sized portions for celebrations and travel.',
      },
      {
        heading: 'Freshly Packed for Safe Transit',
        body: 'Orders are sealed in protective, food-safe packaging to help preserve crunch and flavour during transit from Kanyakumari to destinations across Tamil Nadu and India.',
      },
    ],
  },
];

function escapeHtmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function toAbsoluteUrl(imgPath) {
  if (!imgPath) return `${SITE_ORIGIN}/logo.png`;
  if (/^https?:\/\//i.test(imgPath)) return imgPath;
  return `${SITE_ORIGIN}${imgPath.startsWith('/') ? '' : '/'}${imgPath}`;
}

function compute250gPrice(product) {
  const perKg = Number(product?.pricePerKg || product?.price || 0);
  return Math.max(1, Math.round((perKg / 1000) * 250));
}

function buildProductSlug(product) {
  return (product && product.slug) ? product.slug : Product.slugify(product?.name || '');
}

function promoteSsrH1(html, targetId, headingText = null) {
  // Demote homepage hero <h1> to <h2> so every SSR route has EXACTLY ONE semantic <h1>
  let out = html.replace(
    /<h1(\s+class="hero-title"[^>]*)>([\s\S]*?)<\/h1>/i,
    '<h2$1>$2</h2>'
  );
  if (targetId) {
    const escapedId = String(targetId).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
    const re = new RegExp(`<h2([^>]*\\bid="${escapedId}"[^>]*)>([\\s\\S]*?)<\\/h2>`, 'i');
    out = out.replace(re, (_, attrs, inner) => {
      const text = headingText !== null ? escapeHtmlAttr(headingText) : inner;
      return `<h1${attrs}>${text}</h1>`;
    });
  }
  return out;
}

function injectHeadMetadata(html, {
  title,
  description,
  canonical,
  ogImage = `${SITE_ORIGIN}/logo.png`,
  ogType = 'website',
  robots = 'index, follow',
  jsonLd = null,
  jsonLdId = 'dynamicSeoSchema',
}) {
  let out = html
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtmlAttr(title)}</title>`)
    .replace(/<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i, `<meta name="description" content="${escapeHtmlAttr(description)}"/>`)
    .replace(/<meta\s+name="robots"\s+content="[^"]*"\s*\/?>/i, `<meta name="robots" content="${escapeHtmlAttr(robots)}"/>`)
    .replace(/<link\s+rel="canonical"\s+id="seoCanonical"\s+href="[^"]*"\s*\/?>/i, `<link rel="canonical" id="seoCanonical" href="${escapeHtmlAttr(canonical)}" />`)
    .replace(/<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:title" content="${escapeHtmlAttr(title)}" />`)
    .replace(/<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:description" content="${escapeHtmlAttr(description)}" />`)
    .replace(/<meta\s+property="og:image"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:image" content="${escapeHtmlAttr(ogImage)}" />`)
    .replace(/<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:url" content="${escapeHtmlAttr(canonical)}" />`)
    .replace(/<meta\s+property="og:type"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:type" content="${escapeHtmlAttr(ogType)}" />`)
    .replace(/<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:title" content="${escapeHtmlAttr(title)}" />`)
    .replace(/<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:description" content="${escapeHtmlAttr(description)}" />`)
    .replace(/<meta\s+name="twitter:image"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:image" content="${escapeHtmlAttr(ogImage)}" />`);

  if (jsonLd) {
    const jsonLdBlock = `<script type="application/ld+json" id="${escapeHtmlAttr(jsonLdId)}">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>`;
    out = out.replace(/<\/head>/i, `  ${jsonLdBlock}\n</head>`);
  }
  return out;
}

function renderNotFoundPage({ title = 'Page Not Found | Swamy Bakery', heading = 'Page Not Found', message = 'The page or product you are looking for is no longer available.' } = {}) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>${escapeHtmlAttr(title)}</title>
  <meta name="robots" content="noindex, follow"/>
  <link rel="icon" type="image/png" href="/assets/icon-192.png"/>
  <link rel="stylesheet" href="/styles.css?v=10"/>
</head>
<body style="background:#FFFCF7;color:#1F2A44;font-family:'DM Sans',system-ui,sans-serif;margin:0;padding:48px 20px;display:flex;align-items:center;justify-content:center;min-height:100vh">
  <main style="max-width:560px;width:100%;background:#FFFFFF;border:1px solid #EADFD0;border-radius:18px;padding:36px 28px;text-align:center;box-shadow:0 12px 32px rgba(31,42,68,0.06)">
    <img src="/logo.webp" alt="Swamy Bakery" width="64" height="64" style="border-radius:14px;margin-bottom:14px"/>
    <h1 style="font-family:'Playfair Display',Georgia,serif;font-size:1.9rem;margin:0 0 10px;color:#1F2A44">${escapeHtmlAttr(heading)}</h1>
    <p style="color:#5B5247;line-height:1.6;margin:0 0 24px">${escapeHtmlAttr(message)}</p>
    <div style="display:flex;flex-wrap:wrap;gap:10px;justify-content:center">
      <a href="/" style="background:#D9480F;color:#fff;text-decoration:none;padding:11px 20px;border-radius:10px;font-weight:700">Back to Home</a>
      <a href="/shop" style="background:#F5EEE0;color:#1F2A44;text-decoration:none;padding:11px 20px;border-radius:10px;font-weight:700">Browse All Snacks</a>
      <a href="/category/kumari-special" style="background:#F5EEE0;color:#1F2A44;text-decoration:none;padding:11px 20px;border-radius:10px;font-weight:700">Kanyakumari Special</a>
    </div>
  </main>
</body>
</html>`;
}

function renderGuidesHubHtml(products = []) {
  const canonical = `${SITE_ORIGIN}/guides`;
  const title = 'Kanyakumari Snack Guides & Food Heritage | Swamy Bakery';
  const description = 'Read authentic guides about Kanyakumari Nendran banana chips, Mundhiri Kothu, Achi Murukku, traditional mixtures, and snack storage tips from Swamy Bakery.';
  const breadcrumb = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE_ORIGIN}/` },
      { '@type': 'ListItem', position: 2, name: 'Kanyakumari Snack Guides', item: canonical },
    ],
  };

  const cardsHtml = GUIDES.map(g => `
    <article style="background:#fff;border:1px solid #EADFD0;border-radius:16px;overflow:hidden;display:flex;flex-direction:column">
      <a href="/guides/${escapeHtmlAttr(g.slug)}" style="display:block;text-decoration:none;color:inherit">
        <img src="${escapeHtmlAttr(g.image)}" alt="${escapeHtmlAttr(g.title)}" width="600" height="340" loading="lazy" style="width:100%;height:190px;object-fit:cover;display:block"/>
      </a>
      <div style="padding:18px 20px;display:flex;flex-direction:column;gap:8px;flex:1">
        <div style="font-size:0.78rem;color:#8A7E6E">Published ${escapeHtmlAttr(g.publishedAt)} · Swamy Bakery, Neyyoor</div>
        <h2 style="font-family:'Playfair Display',Georgia,serif;font-size:1.2rem;margin:0;line-height:1.35">
          <a href="/guides/${escapeHtmlAttr(g.slug)}" style="color:#1F2A44;text-decoration:none">${escapeHtmlAttr(g.title)}</a>
        </h2>
        <p style="font-size:0.9rem;color:#5B5247;line-height:1.55;margin:0;flex:1">${escapeHtmlAttr(g.description)}</p>
        <a href="/guides/${escapeHtmlAttr(g.slug)}" style="color:#D9480F;font-weight:700;font-size:0.88rem;text-decoration:none;margin-top:6px">Read Guide →</a>
      </div>
    </article>`).join('\n');

  const productLinksHtml = products.slice(0, 6).map(p => {
    const slug = buildProductSlug(p);
    return `<a href="/product/${escapeHtmlAttr(slug)}" style="background:#F5EEE0;color:#1F2A44;text-decoration:none;padding:8px 14px;border-radius:999px;font-size:0.86rem;font-weight:600">${escapeHtmlAttr(p.name)}</a>`;
  }).join(' ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>${escapeHtmlAttr(title)}</title>
  <meta name="description" content="${escapeHtmlAttr(description)}"/>
  <meta name="robots" content="index, follow"/>
  <link rel="canonical" href="${escapeHtmlAttr(canonical)}"/>
  <link rel="icon" type="image/png" href="/assets/icon-192.png"/>
  <meta property="og:title" content="${escapeHtmlAttr(title)}"/>
  <meta property="og:description" content="${escapeHtmlAttr(description)}"/>
  <meta property="og:url" content="${escapeHtmlAttr(canonical)}"/>
  <meta property="og:type" content="website"/>
  <meta property="og:image" content="${SITE_ORIGIN}/assets/hero-kanyakumari.webp"/>
  <script type="application/ld+json">${JSON.stringify(breadcrumb).replace(/</g, '\\u003c')}</script>
</head>
<body style="margin:0;background:#FFFCF7;color:#1F2A44;font-family:'DM Sans',system-ui,-apple-system,sans-serif">
  <header style="background:#1F2A44;color:#fff;padding:14px 20px">
    <div style="max-width:1100px;margin:0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
      <a href="/" style="display:flex;align-items:center;gap:10px;color:#fff;text-decoration:none;font-weight:700;font-size:1.05rem">
        <img src="/logo.webp" alt="Swamy Bakery" width="34" height="34" style="border-radius:8px"/>
        <span>Swamy Bakery · Est. 2000</span>
      </a>
      <nav aria-label="Main navigation" style="display:flex;gap:16px;font-size:0.9rem;flex-wrap:wrap">
        <a href="/" style="color:#F5EEE0;text-decoration:none">Home</a>
        <a href="/shop" style="color:#F5EEE0;text-decoration:none">Shop</a>
        <a href="/category/kumari-special" style="color:#F5EEE0;text-decoration:none">Kanyakumari Special</a>
        <a href="/guides" style="color:#FFD166;text-decoration:none;font-weight:700">Snack Guides</a>
        <a href="/contact" style="color:#F5EEE0;text-decoration:none">Contact</a>
      </nav>
    </div>
  </header>
  <main style="max-width:1100px;margin:0 auto;padding:36px 20px 64px">
    <nav aria-label="Breadcrumb" style="font-size:0.84rem;color:#7A6F61;margin-bottom:14px">
      <a href="/" style="color:#D9480F;text-decoration:none">Home</a> / <span>Kanyakumari Snack Guides</span>
    </nav>
    <h1 style="font-family:'Playfair Display',Georgia,serif;font-size:2.1rem;margin:0 0 10px">Kanyakumari Snack Guides &amp; Culinary Traditions</h1>
    <p style="color:#5B5247;max-width:740px;line-height:1.65;margin:0 0 28px">Discover the heritage behind authentic South Indian snacks prepared in Monday Market, Neyyoor, Kanniyakumari District, Tamil Nadu.</p>
    <section style="display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:22px">
      ${cardsHtml}
    </section>
    ${productLinksHtml ? `<section style="margin-top:44px;padding-top:26px;border-top:1px solid #EADFD0">
      <h2 style="font-family:'Playfair Display',Georgia,serif;font-size:1.35rem;margin:0 0 14px">Order Fresh from Swamy Bakery</h2>
      <div style="display:flex;flex-wrap:wrap;gap:10px">${productLinksHtml}</div>
    </section>` : ''}
  </main>
  <footer style="background:#1F2A44;color:#E6DEC8;padding:26px 20px;text-align:center;font-size:0.85rem">
    <div><strong>Swamy Bakery</strong> · Monday Market, Neyyoor, Kanniyakumari District, Tamil Nadu 629802, India · Phone: +91-9080729355</div>
  </footer>
</body>
</html>`;
}

function renderGuideArticleHtml(guide, products = []) {
  const canonical = `${SITE_ORIGIN}/guides/${guide.slug}`;
  const ogImage = toAbsoluteUrl(guide.image);
  const breadcrumb = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE_ORIGIN}/` },
      { '@type': 'ListItem', position: 2, name: 'Snack Guides', item: `${SITE_ORIGIN}/guides` },
      { '@type': 'ListItem', position: 3, name: guide.title, item: canonical },
    ],
  };
  const articleSchema = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: guide.title,
    description: guide.description,
    image: ogImage,
    datePublished: guide.publishedAt,
    dateModified: guide.updatedAt,
    author: { '@type': 'Organization', name: 'Swamy Bakery', url: `${SITE_ORIGIN}/` },
    publisher: {
      '@type': 'Organization',
      name: 'Swamy Bakery',
      logo: { '@type': 'ImageObject', url: `${SITE_ORIGIN}/logo.png` },
    },
    mainEntityOfPage: { '@type': 'WebPage', '@id': canonical },
  };

  const sectionsHtml = guide.sections.map(s => `
    <h2 style="font-family:'Playfair Display',Georgia,serif;font-size:1.35rem;margin:28px 0 10px;color:#1F2A44">${escapeHtmlAttr(s.heading)}</h2>
    <p style="line-height:1.75;color:#3E3730;margin:0 0 14px">${escapeHtmlAttr(s.body)}</p>`).join('\n');

  const relatedGuides = GUIDES.filter(g => g.slug !== guide.slug).slice(0, 3).map(g =>
    `<li><a href="/guides/${escapeHtmlAttr(g.slug)}" style="color:#D9480F;text-decoration:none;font-weight:600">${escapeHtmlAttr(g.title)}</a></li>`
  ).join('\n');

  const productLinks = products.slice(0, 4).map(p => {
    const slug = buildProductSlug(p);
    return `<a href="/product/${escapeHtmlAttr(slug)}" style="background:#F5EEE0;color:#1F2A44;text-decoration:none;padding:8px 14px;border-radius:10px;font-size:0.86rem;font-weight:600">${escapeHtmlAttr(p.name)} — ₹${compute250gPrice(p)} (250g)</a>`;
  }).join(' ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>${escapeHtmlAttr(guide.seoTitle)}</title>
  <meta name="description" content="${escapeHtmlAttr(guide.description)}"/>
  <meta name="robots" content="index, follow"/>
  <link rel="canonical" href="${escapeHtmlAttr(canonical)}"/>
  <link rel="icon" type="image/png" href="/assets/icon-192.png"/>
  <meta property="og:title" content="${escapeHtmlAttr(guide.seoTitle)}"/>
  <meta property="og:description" content="${escapeHtmlAttr(guide.description)}"/>
  <meta property="og:url" content="${escapeHtmlAttr(canonical)}"/>
  <meta property="og:type" content="article"/>
  <meta property="og:image" content="${escapeHtmlAttr(ogImage)}"/>
  <meta name="twitter:card" content="summary_large_image"/>
  <meta name="twitter:title" content="${escapeHtmlAttr(guide.seoTitle)}"/>
  <meta name="twitter:description" content="${escapeHtmlAttr(guide.description)}"/>
  <meta name="twitter:image" content="${escapeHtmlAttr(ogImage)}"/>
  <script type="application/ld+json">${JSON.stringify([breadcrumb, articleSchema]).replace(/</g, '\\u003c')}</script>
</head>
<body style="margin:0;background:#FFFCF7;color:#1F2A44;font-family:'DM Sans',system-ui,-apple-system,sans-serif">
  <header style="background:#1F2A44;color:#fff;padding:14px 20px">
    <div style="max-width:860px;margin:0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
      <a href="/" style="display:flex;align-items:center;gap:10px;color:#fff;text-decoration:none;font-weight:700">
        <img src="/logo.webp" alt="Swamy Bakery" width="32" height="32" style="border-radius:8px"/>
        <span>Swamy Bakery</span>
      </a>
      <nav aria-label="Main navigation" style="display:flex;gap:14px;font-size:0.88rem;flex-wrap:wrap">
        <a href="/shop" style="color:#F5EEE0;text-decoration:none">Shop</a>
        <a href="/category/kumari-special" style="color:#F5EEE0;text-decoration:none">Kanyakumari Special</a>
        <a href="/guides" style="color:#FFD166;text-decoration:none;font-weight:700">All Guides</a>
      </nav>
    </div>
  </header>
  <main style="max-width:820px;margin:0 auto;padding:34px 20px 64px">
    <nav aria-label="Breadcrumb" style="font-size:0.84rem;color:#7A6F61;margin-bottom:14px">
      <a href="/" style="color:#D9480F;text-decoration:none">Home</a> /
      <a href="/guides" style="color:#D9480F;text-decoration:none">Snack Guides</a> /
      <span>${escapeHtmlAttr(guide.title)}</span>
    </nav>
    <article>
      <h1 style="font-family:'Playfair Display',Georgia,serif;font-size:2.1rem;line-height:1.25;margin:0 0 10px">${escapeHtmlAttr(guide.title)}</h1>
      <div style="font-size:0.84rem;color:#7A6F61;margin-bottom:20px">By Swamy Bakery (Monday Market, Neyyoor, Kanyakumari) · Updated ${escapeHtmlAttr(guide.updatedAt)}</div>
      <img src="${escapeHtmlAttr(guide.image)}" alt="${escapeHtmlAttr(guide.title)}" width="820" height="420" style="width:100%;max-height:360px;object-fit:cover;border-radius:16px;margin-bottom:20px"/>
      ${sectionsHtml}
      <div style="margin-top:28px;padding:22px;background:#F5EEE0;border-radius:14px;border:1px solid #EADFD0">
        <div style="font-weight:700;margin-bottom:10px">Order Fresh from Swamy Bakery, Kanyakumari</div>
        <div style="display:flex;flex-wrap:wrap;gap:10px;margin-bottom:14px">
          <a href="${escapeHtmlAttr(guide.categoryLink)}" style="background:#D9480F;color:#fff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:700;font-size:0.9rem">${escapeHtmlAttr(guide.categoryLabel)} →</a>
          <a href="/shop" style="background:#1F2A44;color:#fff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:700;font-size:0.9rem">View All Products</a>
        </div>
        ${productLinks ? `<div style="display:flex;flex-wrap:wrap;gap:8px">${productLinks}</div>` : ''}
      </div>
    </article>
    <aside style="margin-top:36px;padding-top:24px;border-top:1px solid #EADFD0">
      <h2 style="font-family:'Playfair Display',Georgia,serif;font-size:1.2rem;margin:0 0 10px">More Kanyakumari Snack Guides</h2>
      <ul style="line-height:1.9;padding-left:18px;margin:0">${relatedGuides}</ul>
    </aside>
  </main>
  <footer style="background:#1F2A44;color:#E6DEC8;padding:24px 20px;text-align:center;font-size:0.84rem">
    <div><strong>Swamy Bakery</strong> · Monday Market, Neyyoor, Kanniyakumari District, Tamil Nadu 629802 · +91-9080729355</div>
  </footer>
</body>
</html>`;
}

function canonicalHostRedirect(req, res, next) {
  if (process.env.NODE_ENV !== 'production') return next();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase().split(',')[0].trim();
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').toLowerCase().split(',')[0].trim();

  if (host === 'api.swamybakery.in') {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    if (!String(req.path || '').startsWith('/api/')) {
      return res.redirect(301, `${SITE_ORIGIN}${req.originalUrl}`);
    }
    return next();
  }
  if (host.endsWith('.flarelax.space') || host.endsWith('.onrender.com')) {
    res.set('X-Robots-Tag', 'noindex, nofollow');
  }
  if (host === 'www.swamybakery.in') {
    return res.redirect(301, `${SITE_ORIGIN}${req.originalUrl}`);
  }
  if (host === 'swamybakery.in' && proto === 'http') {
    return res.redirect(301, `${SITE_ORIGIN}${req.originalUrl}`);
  }
  return next();
}

function registerSeoRoutes(app) {
  // ── DYNAMIC XML SITEMAP ────────────────────────────────────
  app.get('/sitemap.xml', async (req, res) => {
    try {
      const cachedXml = getCache('seo:sitemap_xml');
      if (cachedXml) {
        res.set('Content-Type', 'application/xml; charset=utf-8');
        res.set('Cache-Control', 'public, max-age=300');
        return res.send(cachedXml);
      }

      const today = new Date().toISOString().slice(0, 10);
      const urls = [
        { loc: `${SITE_ORIGIN}/`,                changefreq: 'daily',   priority: '1.0' },
        { loc: `${SITE_ORIGIN}/shop`,            changefreq: 'daily',   priority: '0.9' },
        { loc: `${SITE_ORIGIN}/category/kumari-special`, changefreq: 'daily', priority: '0.9' },
        { loc: `${SITE_ORIGIN}/guides`,          changefreq: 'weekly',  priority: '0.8' },
        { loc: `${SITE_ORIGIN}/about`,           changefreq: 'monthly', priority: '0.6' },
        { loc: `${SITE_ORIGIN}/contact`,         changefreq: 'monthly', priority: '0.6' },
        { loc: `${SITE_ORIGIN}/shipping-policy`, changefreq: 'yearly',  priority: '0.3' },
        { loc: `${SITE_ORIGIN}/privacy-policy`,  changefreq: 'yearly',  priority: '0.3' },
        { loc: `${SITE_ORIGIN}/terms`,           changefreq: 'yearly',  priority: '0.3' },
        { loc: `${SITE_ORIGIN}/return-policy`,   changefreq: 'yearly',  priority: '0.3' },
      ];
      const seen = new Set(urls.map(u => u.loc));

      for (const g of GUIDES) {
        const loc = `${SITE_ORIGIN}/guides/${g.slug}`;
        if (!seen.has(loc)) {
          seen.add(loc);
          urls.push({ loc, lastmod: g.updatedAt || today, changefreq: 'monthly', priority: '0.7' });
        }
      }

      if (mongoose.connection.readyState === 1) {
        const [cats, products] = await Promise.all([
          Category.find({}).select('name slug updatedAt').lean(),
          Product.find({ active: { $ne: false } }).select('name slug updatedAt').lean(),
        ]);

        for (const c of cats) {
          const slug = c.slug || Category.slugify(c.name);
          if (!slug) continue;
          const loc = `${SITE_ORIGIN}/category/${slug}`;
          if (!seen.has(loc)) {
            seen.add(loc);
            urls.push({
              loc,
              lastmod: c.updatedAt ? new Date(c.updatedAt).toISOString().slice(0, 10) : today,
              changefreq: 'daily',
              priority: '0.8',
            });
          }
        }

        for (const p of products) {
          const slug = buildProductSlug(p);
          if (!slug) continue;
          const loc = `${SITE_ORIGIN}/product/${slug}`;
          if (!seen.has(loc)) {
            seen.add(loc);
            urls.push({
              loc,
              lastmod: p.updatedAt ? new Date(p.updatedAt).toISOString().slice(0, 10) : today,
              changefreq: 'daily',
              priority: '0.8',
            });
          }
        }
      }

      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(u =>
        `  <url>\n    <loc>${escapeXml(u.loc)}</loc>\n    <lastmod>${escapeXml(u.lastmod || today)}</lastmod>\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`
      ).join('\n')}\n</urlset>\n`;

      setCache('seo:sitemap_xml', xml, 60000);
      res.set('Content-Type', 'application/xml; charset=utf-8');
      res.set('Cache-Control', 'public, max-age=300');
      res.send(xml);
    } catch (err) {
      res.sendFile(path.join(__dirname, '../../frontend/sitemap.xml'));
    }
  });

  // ── GOOGLE MERCHANT CENTER PRODUCT FEED (RSS 2.0 XML) ──────
  app.get('/feeds/google-merchant.xml', async (req, res) => {
    try {
      const cached = getCache('seo:merchant_feed_xml');
      if (cached) {
        res.set('Content-Type', 'application/xml; charset=utf-8');
        res.set('Cache-Control', 'public, max-age=300');
        return res.send(cached);
      }

      const products = mongoose.connection.readyState === 1
        ? await Product.find({ active: { $ne: false } }).sort({ createdAt: -1 }).lean()
        : [];

      const itemsXml = products.map(p => {
        const slug = buildProductSlug(p);
        const link = `${SITE_ORIGIN}/product/${slug}`;
        const price250 = compute250gPrice(p);
        const shippingPrice = price250 >= FREE_DELIVERY_THRESHOLD ? '0.00' : `${Number(DELIVERY_CHARGE).toFixed(2)}`;
        const availability = Number(p.stock ?? 0) > 0 ? 'in_stock' : 'out_of_stock';
        const desc = p.seoDescription || p.description || `Fresh ${p.name} (250g pack) from Swamy Bakery, Monday Market, Neyyoor, Kanyakumari.`;
        const imgUrl = toAbsoluteUrl(p.image);
        const productType = (Array.isArray(p.categoryNames) && p.categoryNames.length ? p.categoryNames.join(' > ') : (p.category || 'Traditional Snacks'));
        return `    <item>
      <g:id>${escapeXml(`SWM-${String(p._id)}`)}</g:id>
      <g:title>${escapeXml(`${p.name} (250g) - Swamy Bakery Kanyakumari`)}</g:title>
      <g:description>${escapeXml(desc)}</g:description>
      <g:link>${escapeXml(link)}</g:link>
      <g:image_link>${escapeXml(imgUrl)}</g:image_link>
      <g:availability>${availability}</g:availability>
      <g:price>${price250}.00 INR</g:price>
      <g:brand>Swamy Bakery</g:brand>
      <g:condition>new</g:condition>
      <g:identifier_exists>false</g:identifier_exists>
      <g:google_product_category>Food, Beverages &amp; Tobacco &gt; Food Items &gt; Snack Foods</g:google_product_category>
      <g:product_type>${escapeXml(productType)}</g:product_type>
      <g:shipping>
        <g:country>IN</g:country>
        <g:service>Standard Courier</g:service>
        <g:price>${shippingPrice} INR</g:price>
      </g:shipping>
    </item>`;
      }).join('\n');

      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>Swamy Bakery — Authentic Kanyakumari Snacks</title>
    <link>${SITE_ORIGIN}/</link>
    <description>Fresh traditional Kanyakumari snacks, Nendran banana chips, and savoury mixtures from Swamy Bakery, Monday Market, Neyyoor.</description>
${itemsXml}
  </channel>
</rss>\n`;

      setCache('seo:merchant_feed_xml', xml, 60000);
      res.set('Content-Type', 'application/xml; charset=utf-8');
      res.set('Cache-Control', 'public, max-age=300');
      res.send(xml);
    } catch (err) {
      res.status(500).set('Content-Type', 'text/plain').send('Failed to generate product feed');
    }
  });

  // ── INDIVIDUAL PRODUCT SSR PAGE (/product/:slug) ───────────
  app.get('/product/:slugOrId', async (req, res) => {
    try {
      const param = String(req.params.slugOrId || '').trim();
      if (!param) {
        return res.status(404).set('Content-Type', 'text/html; charset=utf-8').send(renderNotFoundPage({
          title: 'Product Not Found | Swamy Bakery',
          heading: 'Product Not Found',
        }));
      }

      if (mongoose.connection.readyState !== 1) {
        return res.sendFile(INDEX_HTML_PATH);
      }

      let product = null;
      if (mongoose.Types.ObjectId.isValid(param)) {
        product = await Product.findById(param).lean();
        if (product && product.active !== false) {
          const canonicalSlug = buildProductSlug(product);
          if (canonicalSlug) {
            return res.redirect(301, `/product/${canonicalSlug}`);
          }
        }
      }

      if (!product) {
        const cleanSlug = Product.slugify(param);
        if (cleanSlug) {
          product = await Product.findOne({ slug: cleanSlug }).lean();
          if (!product) {
            const allProds = await Product.find({}).select('name slug active').lean();
            const matched = allProds.find(p => Product.slugify(p.name) === cleanSlug);
            if (matched) product = await Product.findById(matched._id).lean();
          }
        }
      }

      if (!product) {
        return res.status(404).set('Content-Type', 'text/html; charset=utf-8').send(renderNotFoundPage({
          title: 'Product Not Found | Swamy Bakery',
          heading: 'Product Not Found',
          message: 'Sorry, we could not find that snack. Browse our fresh Kanyakumari snacks below.',
        }));
      }

      if (product.active === false) {
        return res.status(410).set('Content-Type', 'text/html; charset=utf-8').send(renderNotFoundPage({
          title: 'Product Unavailable | Swamy Bakery',
          heading: 'Product No Longer Available',
          message: 'This product has been discontinued or removed. Explore our other freshly made Kanyakumari snacks.',
        }));
      }

      const slug = buildProductSlug(product);
      const canonical = `${SITE_ORIGIN}/product/${slug}`;
      const title = product.seoTitle || `${product.name} Online | Swamy Bakery`;
      const rawDesc = String(product.seoDescription || product.description || '').trim();
      const desc = (rawDesc.length >= 50
        ? rawDesc
        : `${rawDesc ? rawDesc + '. ' : ''}Order fresh ${product.name} online from Swamy Bakery in Monday Market, Neyyoor, Kanyakumari. Traditional South Indian snacks delivered across India.`
      ).slice(0, 160);
      const ogImage = toAbsoluteUrl(product.image);
      const price250 = compute250gPrice(product);
      const inStock = Number(product.stock ?? 0) > 0;

      let primaryCatName = product.category || 'Snacks';
      let primaryCatSlug = Category.slugify(primaryCatName);
      if (Array.isArray(product.categories) && product.categories.length) {
        const catDoc = await Category.findById(product.categories[0]).select('name slug').lean();
        if (catDoc) {
          primaryCatName = catDoc.name;
          primaryCatSlug = catDoc.slug || Category.slugify(catDoc.name);
        }
      }

      const breadcrumbSchema = {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE_ORIGIN}/` },
          { '@type': 'ListItem', position: 2, name: primaryCatName, item: `${SITE_ORIGIN}/category/${primaryCatSlug}` },
          { '@type': 'ListItem', position: 3, name: product.name, item: canonical },
        ],
      };

      const productSchema = {
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: product.name,
        description: desc,
        sku: `SWM-${String(product._id).slice(-8).toUpperCase()}`,
        image: [ogImage],
        brand: { '@type': 'Brand', name: 'Swamy Bakery' },
        category: primaryCatName,
        offers: {
          '@type': 'Offer',
          url: canonical,
          priceCurrency: 'INR',
          price: price250,
          availability: inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
          itemCondition: 'https://schema.org/NewCondition',
          seller: { '@type': 'Organization', name: 'Swamy Bakery' },
        },
      };

      // Only include AggregateRating when genuine verified review records exist
      if (Array.isArray(product.verifiedReviews) && product.verifiedReviews.length > 0 && Number(product.rating || 0) > 0) {
        productSchema.aggregateRating = {
          '@type': 'AggregateRating',
          ratingValue: Number(product.rating),
          reviewCount: product.verifiedReviews.length,
        };
      }

      let html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
      html = promoteSsrH1(html, 'pdpName', product.name);
      html = injectHeadMetadata(html, {
        title,
        description: desc,
        canonical,
        ogImage,
        ogType: 'product',
        jsonLd: [breadcrumbSchema, productSchema],
        jsonLdId: 'dynamicProductSchema',
      });

      res.set('Content-Type', 'text/html; charset=utf-8');
      res.set('Cache-Control', 'public, max-age=30');
      res.send(html);
    } catch (err) {
      res.sendFile(INDEX_HTML_PATH);
    }
  });

  // ── CATEGORY SSR PAGE (/category/:slug) ────────────────────
  app.get('/category/:slug', async (req, res) => {
    try {
      const rawSlug = Category.slugify(req.params.slug || '');
      if (!rawSlug) {
        return res.status(404).set('Content-Type', 'text/html; charset=utf-8').send(renderNotFoundPage({
          title: 'Category Not Found | Swamy Bakery',
          heading: 'Category Not Found',
        }));
      }

      let category = null;
      let products = [];

      if (mongoose.connection.readyState === 1) {
        const escapedSlug = rawSlug.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
        category = await Category.findOne({
          $or: [
            { slug: rawSlug },
            { name: new RegExp(`^${escapedSlug.replace(/-/g, '[\\s-]+')}$`, 'i') },
          ],
        }).lean();
        if (!category) {
          const allCats = await Category.find({}).lean();
          category = allCats.find(c => Category.slugify(c.name) === rawSlug) || null;
        }
        if (category) {
          const nameRegex = new RegExp(`^${String(category.name).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}$`, 'i');
          products = await Product.find({
            active: { $ne: false },
            $or: [
              { categories: category._id },
              { categoryNames: nameRegex },
              { category: nameRegex },
            ],
          }).sort({ createdAt: -1 }).limit(50).lean();
        }
      }

      if (!category && rawSlug === 'kumari-special') {
        category = KUMARI_SPECIAL_DEFAULTS;
      }

      if (!category && mongoose.connection.readyState === 1) {
        return res.status(404).set('Content-Type', 'text/html; charset=utf-8').send(renderNotFoundPage({
          title: 'Category Not Found | Swamy Bakery',
          heading: 'Category Not Found',
          message: 'We could not find that snack category. Explore all our Kanyakumari snacks below.',
        }));
      }

      const slug = category ? (category.slug || Category.slugify(category.name)) : rawSlug;
      const isKumari = slug === 'kumari-special';
      const internalName = category?.name || (isKumari ? 'Kumari Special' : rawSlug.replace(/-/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase()));
      const displayName = /[A-Z]/.test(internalName)
        ? internalName
        : internalName.replace(/\b\w/g, ch => ch.toUpperCase());
      const heading = category?.displayHeading || (isKumari ? 'Kanyakumari Special' : displayName);
      const title = category?.seoTitle || (isKumari ? KUMARI_SPECIAL_DEFAULTS.seoTitle : `${displayName} Online | Swamy Bakery Kanyakumari`);
      const desc = category?.seoDescription || (isKumari
        ? KUMARI_SPECIAL_DEFAULTS.seoDescription
        : `Order authentic fresh ${displayName} online from Swamy Bakery in Monday Market, Neyyoor, Kanyakumari.`);
      const canonical = `${SITE_ORIGIN}/category/${slug}`;
      const ogImage = toAbsoluteUrl(category?.image || (isKumari ? '/assets/hero-kanyakumari.webp' : '/logo.png'));

      const breadcrumbSchema = {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE_ORIGIN}/` },
          { '@type': 'ListItem', position: 2, name: 'Shop', item: `${SITE_ORIGIN}/shop` },
          { '@type': 'ListItem', position: 3, name: heading, item: canonical },
        ],
      };

      const collectionSchema = {
        '@context': 'https://schema.org',
        '@type': 'CollectionPage',
        '@id': `${canonical}#collection`,
        url: canonical,
        name: heading,
        alternateName: internalName,
        description: desc,
        isPartOf: { '@id': `${SITE_ORIGIN}/#website` },
        mainEntity: {
          '@type': 'ItemList',
          name: `${heading} (${internalName})`,
          numberOfItems: products.length,
          itemListElement: products.map((p, idx) => {
            const pSlug = buildProductSlug(p);
            return {
              '@type': 'ListItem',
              position: idx + 1,
              item: {
                '@type': 'Product',
                name: p.name,
                description: p.seoDescription || p.description || desc,
                sku: `SWM-${String(p._id).slice(-8).toUpperCase()}`,
                image: toAbsoluteUrl(p.image),
                brand: { '@type': 'Brand', name: 'Swamy Bakery' },
                category: internalName,
                offers: {
                  '@type': 'Offer',
                  priceCurrency: 'INR',
                  price: compute250gPrice(p),
                  availability: Number(p.stock ?? 0) > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
                  url: `${SITE_ORIGIN}/product/${pSlug}`,
                },
              },
            };
          }),
        },
      };

      let html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
      html = promoteSsrH1(html, 'shopHeroTitle', heading);
      html = injectHeadMetadata(html, {
        title,
        description: desc,
        canonical,
        ogImage,
        jsonLd: [breadcrumbSchema, collectionSchema],
        jsonLdId: 'dynamicCategorySchema',
      });

      res.set('Content-Type', 'text/html; charset=utf-8');
      res.set('Cache-Control', 'public, max-age=30');
      res.send(html);
    } catch (err) {
      res.sendFile(INDEX_HTML_PATH);
    }
  });

  // ── CONTENT STRATEGY: KANYAKUMARI SNACK GUIDES ─────────────
  app.get('/guides', async (req, res) => {
    try {
      const products = mongoose.connection.readyState === 1
        ? await Product.find({ active: { $ne: false } }).select('name slug price pricePerKg').limit(6).lean()
        : [];
      res.set('Content-Type', 'text/html; charset=utf-8');
      res.set('Cache-Control', 'public, max-age=300');
      res.send(renderGuidesHubHtml(products));
    } catch {
      res.status(500).send('Could not load guides');
    }
  });

  app.get('/guides/:slug', async (req, res) => {
    const slug = String(req.params.slug || '').trim().toLowerCase();
    const guide = GUIDES.find(g => g.slug === slug);
    if (!guide) {
      return res.status(404).set('Content-Type', 'text/html; charset=utf-8').send(renderNotFoundPage({
        title: 'Guide Not Found | Swamy Bakery',
        heading: 'Article Not Found',
        message: 'We could not find that guide. Browse all our Kanyakumari snack guides or shop fresh snacks below.',
      }));
    }
    try {
      const products = mongoose.connection.readyState === 1
        ? await Product.find({ active: { $ne: false } }).select('name slug price pricePerKg').limit(4).lean()
        : [];
      res.set('Content-Type', 'text/html; charset=utf-8');
      res.set('Cache-Control', 'public, max-age=300');
      res.send(renderGuideArticleHtml(guide, products));
    } catch {
      res.status(500).send('Could not load guide');
    }
  });

  // ── PUBLIC STATIC & INFO PAGES (SSR Metadata + Canonicals) ─
  const STATIC_H1_IDS = {
    '/shop': 'shopHeroTitle',
    '/about': 'aboutHeading',
    '/contact': 'contactHeading',
    '/shipping-policy': 'shippingHeading',
    '/privacy-policy': 'privacyHeading',
    '/terms': 'termsHeading',
    '/return-policy': 'returnHeading',
  };
  for (const [routePath, meta] of Object.entries(STATIC_PAGE_SEO)) {
    if (routePath === '/') continue; // index.html already has homepage SEO
    app.get(routePath, (req, res) => {
      try {
        const breadcrumb = meta.breadcrumb ? {
          '@context': 'https://schema.org',
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE_ORIGIN}/` },
            { '@type': 'ListItem', position: 2, name: meta.breadcrumb, item: meta.canonical },
          ],
        } : null;

        let html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
        if (STATIC_H1_IDS[routePath]) {
          html = promoteSsrH1(html, STATIC_H1_IDS[routePath]);
        }
        html = injectHeadMetadata(html, {
          title: meta.title,
          description: meta.description,
          canonical: meta.canonical,
          jsonLd: breadcrumb,
          jsonLdId: 'dynamicPageSchema',
        });
        res.set('Content-Type', 'text/html; charset=utf-8');
        res.set('Cache-Control', 'public, max-age=60');
        res.send(html);
      } catch {
        res.sendFile(INDEX_HTML_PATH);
      }
    });
  }

  // ── PRIVATE / NON-INDEXABLE SPA ROUTES (noindex, nofollow) ─
  for (const noindexPath of NOINDEX_SPA_PATHS) {
    app.get(noindexPath, (req, res) => {
      try {
        let html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
        html = injectHeadMetadata(html, {
          title: 'Swamy Bakery',
          description: STATIC_PAGE_SEO['/'].description,
          canonical: `${SITE_ORIGIN}/`,
          robots: 'noindex, nofollow',
        });
        res.set('Content-Type', 'text/html; charset=utf-8');
        res.set('X-Robots-Tag', 'noindex, nofollow');
        res.set('Cache-Control', 'no-store');
        res.send(html);
      } catch {
        res.sendFile(INDEX_HTML_PATH);
      }
    });
  }
}

module.exports = {
  SITE_ORIGIN,
  KUMARI_SPECIAL_DEFAULTS,
  GUIDES,
  canonicalHostRedirect,
  registerSeoRoutes,
  renderNotFoundPage,
};
