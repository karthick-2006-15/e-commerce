// ============================================================
// API CONFIG
// ============================================================
function resolveApiBase() {
  const meta = document.querySelector('meta[name="api-base-url"]')?.content?.trim();
  if (meta) return meta.replace(/\/+$/, '');
  if (window.__SWAMY_API_BASE__) return String(window.__SWAMY_API_BASE__).replace(/\/+$/, '');
  if (window.location.protocol === 'file:') return 'http://localhost:5000/api';
  const isLocalHost = ['localhost', '127.0.0.1'].includes(window.location.hostname);
  if (isLocalHost && window.location.port && window.location.port !== '5000') {
    return 'http://localhost:5000/api';
  }
  return window.location.origin + '/api';
}
const API_BASE = resolveApiBase();
function resolveMediaUrl(url) {
  if (!url) return '';
  const s = String(url).trim();
  if (/^https?:\/\//i.test(s) || s.startsWith('data:')) return s;
  if (s.startsWith('/api/')) {
    const apiOrigin = API_BASE.replace(/\/api\/?$/, '');
    return apiOrigin ? `${apiOrigin}${s}` : s;
  }
  return s;
}
function productImgAlt(p) {
  const custom = p && p.imageAlt ? String(p.imageAlt).trim() : '';
  return safeSanitize(custom || `${(p && p.name) || 'Snack'} — Fresh Kanyakumari Snack | Swamy Bakery`);
}
let RAZORPAY_KEY = '';
apiFetch('/config').then(data => { if(data.success && data.razorpayKeyId) RAZORPAY_KEY = data.razorpayKeyId.trim(); }).catch(()=>{});

let CATEGORIES = [];



// Genuine customer reviews only (populated when verified reviews exist; no fabricated testimonials)
const REVIEWS = [];

// ============================================================
// STATE
// ============================================================
let cart       = JSON.parse(localStorage.getItem('swamy_cart') || '[]');
let wishlist   = JSON.parse(localStorage.getItem('swamy_wish') || '[]');
let authToken  = localStorage.getItem('swamy_token') || null;
let authUser   = JSON.parse(localStorage.getItem('swamy_user') || 'null');
let appliedCoupon = null;

function getMergedProducts() {
  try {
    const adminProds = JSON.parse(localStorage.getItem('admin_products') || 'null');
    if (adminProds && adminProds.length) return adminProds;
  } catch {}
  return [];
}

let allProducts          = getMergedProducts();
let shopProductsFiltered = [...allProducts];
let currentProduct       = null;
let currentQty           = 1;
let currentDetailWeight  = 250; // grams, default 250g for detail page
let maxPrice             = 1000;
let selectedSlot         = 'Today 2–4 PM';

function safeSanitize(str) {
  const s = String(str ?? '');
  if (typeof DOMPurify !== 'undefined') return DOMPurify.sanitize(s);
  return s.replace(/[&<>"']/g, ch => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[ch]));
}

function renderProductFallbackHtml(label = 'Freshly Made · Photo Soon', isPdp = false) {
  return `<div class="${isPdp ? 'pdp-img-fallback' : 'img-fallback'}" role="img" aria-label="${safeSanitize(label)}"><div class="img-fallback-emblem"><i class="ph ph-cookie"></i></div><span class="img-fallback-caption">${safeSanitize(label)}</span></div>`;
}

function handleImgFallback(img, iconClass = 'ph-cookie') {
  img.style.display = 'none';
  const parent = img.parentElement;
  if (parent && !parent.querySelector('.img-fallback')) {
    const isCard = parent.classList.contains('product-card-img');
    const fb = document.createElement('div');
    fb.className = isCard ? 'img-fallback' : 'img-fallback img-fallback--compact';
    fb.innerHTML = isCard
      ? `<div class="img-fallback-emblem"><i class="ph ${iconClass}"></i></div><span class="img-fallback-caption">Freshly Made · Photo Soon</span>`
      : `<i class="ph ${iconClass}"></i>`;
    parent.appendChild(fb);
  }
}

// ============================================================
// API HELPER
// ============================================================
let _lastBackendWarmAt = 0;
function warmBackendForCheckout() {
  const now = Date.now();
  if (now - _lastBackendWarmAt < 180000) return;
  _lastBackendWarmAt = now;
  fetch(API_BASE + '/health', { method: 'GET', cache: 'no-store' }).catch(() => {});
}

async function apiFetch(path, options = {}) {
  const timeoutMs = options.timeoutMs || 15000;
  const { timeoutMs: _omitTimeout, ...fetchOpts } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = { 'Content-Type': 'application/json', ...(fetchOpts.headers || {}) };
  if (authToken) headers['Authorization'] = 'Bearer ' + authToken;
  try {
    const res = await fetch(API_BASE + path, { ...fetchOpts, headers, signal: controller.signal });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const e = new Error(err.message || `HTTP ${res.status}`);
      e.status = res.status;
      e.data = err;
      e.requestId = res.headers.get('X-Request-Id') || err.requestId || null;
      throw e;
    }
    return res.json();
  } catch (err) {
    if (err.name === 'AbortError') {
      const te = new Error('Server is taking longer than expected to respond. Your cart and details are safe — tap Retry to continue.');
      te.isTimeout = true;
      throw te;
    }
    if (err instanceof TypeError || /failed to fetch/i.test(String(err.message || ''))) {
      const ne = new Error('Unable to reach Swamy Bakery right now. Please check your internet connection and tap Retry.');
      ne.isNetworkError = true;
      throw ne;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================
// NAVIGATION  (SPA history-aware)
// ============================================================
let _currentPage = 'home';

const PAGE_SEO = {
  home: {
    title: 'Swamy Bakery | Authentic Kanyakumari Snacks & Traditional Sweets',
    desc: 'Shop authentic Kanyakumari snacks, Nendran banana chips, traditional murukku and local favourites online from Swamy Bakery.',
    path: '/',
  },
  shop: {
    title: 'Shop Fresh Snacks, Sweets & Chips — Swamy Bakery Kanyakumari',
    desc: 'Browse fresh banana chips, spicy mixture, murukku, and traditional sweets baked daily at Swamy Bakery in Neyyoor & Monday Market, Kanyakumari.',
    path: '/shop',
  },
  about: {
    title: 'About Swamy Bakery — Neyyoor & Monday Market, Kanyakumari Since 2000',
    desc: 'Learn about Swamy Bakery’s heritage in Neyyoor & Monday Market, Kanyakumari district, Tamil Nadu — FSSAI certified traditional snacks and sweets since 2000.',
    path: '/about',
  },
  contact: {
    title: 'Contact Swamy Bakery — Neyyoor, Monday Market, Kanyakumari',
    desc: 'Contact Swamy Bakery in Neyyoor & Monday Market, Kanyakumari (629802), Tamil Nadu. Call or WhatsApp +91 9080729355 or email swamybakery3@gmail.com.',
    path: '/contact',
  },
  shipping: {
    title: 'Shipping Policy — Swamy Bakery Kanyakumari',
    desc: 'Delivery timelines, courier charges, and shipping policy for Swamy Bakery orders from Kanyakumari, Tamil Nadu.',
    path: '/shipping-policy',
  },
  privacy: {
    title: 'Privacy Policy — Swamy Bakery',
    desc: 'Read how Swamy Bakery protects your personal, delivery, and payment information.',
    path: '/privacy-policy',
  },
  terms: {
    title: 'Terms & Conditions — Swamy Bakery',
    desc: 'Terms and conditions for ordering snacks and sweets online from Swamy Bakery.',
    path: '/terms',
  },
  refund: {
    title: 'Refund & Cancellation Policy — Swamy Bakery',
    desc: 'Refund, replacement, and order cancellation policy for Swamy Bakery online orders.',
    path: '/return-policy',
  },
};

const KUMARI_SPECIAL_META = {
  name: 'Kumari Special',
  slug: 'kumari-special',
  displayHeading: 'Kanyakumari Special',
  eyebrow: 'A TASTE OF OUR HOMELAND',
  seoTitle: 'Kanyakumari Special Snacks Online | Swamy Bakery',
  seoDescription: 'Explore authentic Kanyakumari special snacks, traditional banana chips, murukku and local favourites from Swamy Bakery.',
  image: '/assets/hero-kanyakumari.webp',
};

function getProductSlug(p) {
  if (!p) return '';
  return p.slug || slugifyCategory(p.name || '') || String(p._id || p.id || '');
}

let _activeCategorySlug = null;

function slugifyCategory(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function getProductCategoryNames(p) {
  if (!p) return [];
  const names = [];
  const seen = new Set();
  const pushUnique = (val) => {
    const clean = String(val || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      names.push(clean);
    }
  };
  if (Array.isArray(p.categoryNames)) p.categoryNames.forEach(pushUnique);
  if (Array.isArray(p.categoryDetails)) p.categoryDetails.forEach(d => pushUnique(d?.name));
  if (Array.isArray(p.categories) && CATEGORIES.length) {
    p.categories.forEach(cid => {
      const cat = CATEGORIES.find(c => c._id && String(c._id) === String(cid));
      if (cat) pushUnique(cat.name);
    });
  }
  if (p.category) pushUnique(p.category);
  return names;
}

function productBelongsToCategory(p, catInput) {
  if (!p || !catInput) return false;
  const targetObj = typeof catInput === 'object' ? catInput : findCategoryMeta(catInput);
  const targetId = targetObj?._id ? String(targetObj._id) : null;
  const targetName = String(targetObj?.name || (typeof catInput === 'string' ? catInput : '')).trim().toLowerCase();
  const targetSlug = slugifyCategory(targetObj?.slug || targetName);

  if (targetId && Array.isArray(p.categories) && p.categories.some(cid => String(cid) === targetId)) {
    return true;
  }
  if (Array.isArray(p.categoryDetails) && p.categoryDetails.some(d =>
    (targetId && String(d?._id) === targetId) ||
    slugifyCategory(d?.slug || d?.name) === targetSlug
  )) {
    return true;
  }
  const names = getProductCategoryNames(p);
  return names.some(n => n.toLowerCase() === targetName || slugifyCategory(n) === targetSlug);
}

function dedupeProductsById(list) {
  const seen = new Set();
  const out = [];
  for (const p of (list || [])) {
    const id = String(p._id || p.id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(p);
  }
  return out;
}

function findCategoryMeta(slugOrName) {
  const raw = String(slugOrName || '').trim();
  if (!raw) return null;
  const slug = slugifyCategory(raw);
  const lower = raw.toLowerCase();
  const found = CATEGORIES.find(c =>
    (c._id && String(c._id) === raw) ||
    slugifyCategory(c.slug || c.name) === slug ||
    String(c.name || '').toLowerCase() === lower
  );
  if (found) {
    const isKumari = slugifyCategory(found.slug || found.name) === 'kumari-special';
    return {
      ...found,
      slug: found.slug || slugifyCategory(found.name),
      displayHeading: found.displayHeading || (isKumari ? KUMARI_SPECIAL_META.displayHeading : found.name),
      eyebrow: isKumari ? KUMARI_SPECIAL_META.eyebrow : '',
      seoTitle: found.seoTitle || (isKumari ? KUMARI_SPECIAL_META.seoTitle : `${found.name} Snacks | Swamy Bakery`),
      seoDescription: found.seoDescription || (isKumari
        ? KUMARI_SPECIAL_META.seoDescription
        : `Order fresh ${found.name} online from Swamy Bakery in Neyyoor & Monday Market, Kanyakumari.`),
    };
  }
  if (slug === 'kumari-special') {
    return { ...KUMARI_SPECIAL_META };
  }
  return {
    name: raw.replace(/-/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase()),
    slug,
    displayHeading: raw.replace(/-/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase()),
    eyebrow: '',
    seoTitle: `${raw} | Swamy Bakery`,
    seoDescription: `Browse fresh ${raw} snacks from Swamy Bakery, Kanyakumari.`,
  };
}

function setMetaTag(selector, attr, value) {
  const el = document.querySelector(selector);
  if (el && value) el.setAttribute(attr, value);
}

function updateSeoForCategory(catMeta, products = []) {
  if (!catMeta) return;
  const origin = 'https://swamybakery.in';
  const slug = catMeta.slug || slugifyCategory(catMeta.name);
  const isKumari = slug === 'kumari-special';
  const internalName = catMeta.name || (isKumari ? 'Kumari Special' : slug);
  const heading = catMeta.displayHeading || (isKumari ? 'Kanyakumari Special' : internalName);
  const title = catMeta.seoTitle || (isKumari ? KUMARI_SPECIAL_META.seoTitle : `${internalName} Snacks | Swamy Bakery`);
  const desc = catMeta.seoDescription || (isKumari
    ? KUMARI_SPECIAL_META.seoDescription
    : `Discover fresh ${internalName} snacks from Swamy Bakery in Neyyoor & Monday Market, Kanyakumari.`);
  const canonical = `${origin}/category/${slug}`;
  const ogImg = catMeta.image
    ? (catMeta.image.startsWith('http') ? catMeta.image : `${origin}${catMeta.image.startsWith('/') ? '' : '/'}${catMeta.image}`)
    : (isKumari ? `${origin}/assets/hero-kanyakumari.webp` : `${origin}/logo.png`);

  document.title = title;
  setMetaTag('meta[name="description"]', 'content', desc);
  const canonEl = document.getElementById('seoCanonical') || document.querySelector('link[rel="canonical"]');
  if (canonEl) canonEl.setAttribute('href', canonical);
  setMetaTag('meta[property="og:title"]', 'content', title);
  setMetaTag('meta[property="og:description"]', 'content', desc);
  setMetaTag('meta[property="og:url"]', 'content', canonical);
  setMetaTag('meta[property="og:image"]', 'content', ogImg);
  setMetaTag('meta[name="twitter:title"]', 'content', title);
  setMetaTag('meta[name="twitter:description"]', 'content', desc);
  setMetaTag('meta[name="twitter:image"]', 'content', ogImg);

  const existingProdLd = document.getElementById('dynamicProductSchema');
  if (existingProdLd) existingProdLd.remove();

  const breadcrumbSchema = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: `${origin}/` },
      { '@type': 'ListItem', position: 2, name: 'Shop', item: `${origin}/shop` },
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
    isPartOf: { '@id': `${origin}/#website` },
    mainEntity: {
      '@type': 'ItemList',
      name: `${heading} (${internalName})`,
      numberOfItems: products.length,
      itemListElement: products.slice(0, 50).map((p, idx) => ({
        '@type': 'ListItem',
        position: idx + 1,
        item: {
          '@type': 'Product',
          name: p.name,
          description: p.description || desc,
          image: p.image ? (resolveMediaUrl(p.image).startsWith('http') ? resolveMediaUrl(p.image) : `${origin}${p.image.startsWith('/') ? '' : '/'}${p.image}`) : `${origin}/logo.png`,
          brand: { '@type': 'Brand', name: 'Swamy Bakery' },
          category: internalName,
          offers: {
            '@type': 'Offer',
            priceCurrency: 'INR',
            price: getPriceByWeight(p.pricePerKg || p.price || 0, 250),
            availability: Number(p.stock ?? 0) > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
            url: `${origin}/product/${getProductSlug(p)}`,
          },
        },
      })),
    },
  };

  const existingCatLd = document.getElementById('dynamicCategorySchema');
  const scriptEl = existingCatLd || document.createElement('script');
  scriptEl.id = 'dynamicCategorySchema';
  scriptEl.type = 'application/ld+json';
  scriptEl.textContent = JSON.stringify([breadcrumbSchema, collectionSchema]);
  if (!existingCatLd) document.head.appendChild(scriptEl);
}

function updateSeoForPage(page, product = null) {
  const origin = 'https://swamybakery.in';
  let title = PAGE_SEO[page]?.title || PAGE_SEO.home.title;
  let desc = PAGE_SEO[page]?.desc || PAGE_SEO.home.desc;
  let canonical = origin + (PAGE_SEO[page]?.path || '/');

  const legacyProdLd = document.getElementById('schema-product');
  if (legacyProdLd) legacyProdLd.remove();
  const existingCatLd = document.getElementById('dynamicCategorySchema');
  if (existingCatLd) existingCatLd.remove();

  const existingProdLd = document.getElementById('dynamicProductSchema');
  if (product) {
    const unit250 = getPriceByWeight(product.pricePerKg || product.price || 0, 250);
    const pSlug = getProductSlug(product);
    const ogImg = product.image
      ? (resolveMediaUrl(product.image).startsWith('http') ? resolveMediaUrl(product.image) : `${origin}${product.image.startsWith('/') ? '' : '/'}${product.image}`)
      : `${origin}/logo.png`;
    title = product.seoTitle || `${product.name} Online | Swamy Bakery`;
    desc = (product.seoDescription || product.description || product.desc || `Order fresh ${product.name} online from Swamy Bakery in Monday Market, Neyyoor, Kanyakumari.`).slice(0, 160);
    canonical = `${origin}/product/${pSlug}`;
    const primaryCat = getProductCategoryNames(product)[0] || product.category || 'Snacks';
    const primaryCatSlug = slugifyCategory(primaryCat);
    const breadcrumb = {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: `${origin}/` },
        { '@type': 'ListItem', position: 2, name: primaryCat, item: `${origin}/category/${primaryCatSlug}` },
        { '@type': 'ListItem', position: 3, name: product.name, item: canonical },
      ],
    };
    const schema = {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: product.name,
      description: desc,
      sku: `SWM-${String(getProductId(product)).slice(-8).toUpperCase()}`,
      image: [ogImg],
      brand: { '@type': 'Brand', name: 'Swamy Bakery' },
      category: primaryCat,
      offers: {
        '@type': 'Offer',
        priceCurrency: 'INR',
        price: unit250,
        availability: Number(product.stock ?? 0) > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
        itemCondition: 'https://schema.org/NewCondition',
        seller: { '@type': 'Organization', name: 'Swamy Bakery' },
        url: canonical,
      },
    };
    // Only include AggregateRating when genuine verified review records exist
    if (Array.isArray(product.verifiedReviews) && product.verifiedReviews.length > 0 && Number(product.rating || 0) > 0) {
      schema.aggregateRating = {
        '@type': 'AggregateRating',
        ratingValue: Number(product.rating),
        reviewCount: product.verifiedReviews.length,
      };
    }
    const scriptEl = existingProdLd || document.createElement('script');
    scriptEl.id = 'dynamicProductSchema';
    scriptEl.type = 'application/ld+json';
    scriptEl.textContent = JSON.stringify([breadcrumb, schema]);
    if (!existingProdLd) document.head.appendChild(scriptEl);
    setMetaTag('meta[property="og:image"]', 'content', ogImg);
    setMetaTag('meta[property="og:type"]', 'content', 'product');
    setMetaTag('meta[name="twitter:image"]', 'content', ogImg);
  } else if (existingProdLd) {
    existingProdLd.remove();
    setMetaTag('meta[property="og:image"]', 'content', `${origin}/logo.png`);
    setMetaTag('meta[property="og:type"]', 'content', 'website');
    setMetaTag('meta[name="twitter:image"]', 'content', `${origin}/logo.png`);
  }

  document.title = title;
  setMetaTag('meta[name="description"]', 'content', desc);
  const canonEl = document.getElementById('seoCanonical') || document.querySelector('link[rel="canonical"]');
  if (canonEl) canonEl.setAttribute('href', canonical);
  setMetaTag('meta[property="og:title"]', 'content', title);
  setMetaTag('meta[property="og:description"]', 'content', desc);
  setMetaTag('meta[property="og:url"]', 'content', canonical);
  setMetaTag('meta[name="twitter:title"]', 'content', title);
  setMetaTag('meta[name="twitter:description"]', 'content', desc);
}

function navigate(page, opts = {}) {
  closeMobileMenu({ skipScrollRestore: true, restoreFocus: false });
  if (page !== 'category') {
    _activeCategorySlug = null;
  }
  // Push a history entry so swipe-back stays inside the app (and cleanly resets /category/:slug path)
  if (!opts.fromPopstate) {
    const targetUrl = page === 'home' ? '/#home' : '/#' + page;
    history.pushState({ page }, '', targetUrl);
  }
  _currentPage = page;
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  const el = document.getElementById('page-' + page);
  if (el) el.classList.add('active');
  document.querySelectorAll('.nav-links a').forEach(a => a.classList.remove('active'));
  const navEl = document.getElementById('nav-' + page);
  if (navEl) navEl.classList.add('active');
  document.querySelectorAll('.mbn-item').forEach(b => b.classList.remove('active'));
  const mbnEl = document.getElementById('mbn-' + page);
  if (mbnEl) mbnEl.classList.add('active');
  window.scrollTo(0, 0);
  if (page !== 'product') {
    updateSeoForPage(page);
  }
  if (page === 'shop')     renderShop();
  if (page === 'cart')     renderCart();
  if (page === 'checkout') renderCheckout();
  if (page === 'wishlist') renderWishlist();
  if (page === 'about')    renderAbout();
  if (page === 'myorders') renderMyOrders();
  if (page === 'account')  renderAccount();
  updateCartBadge();
  updateWishlistBadge();
  if (typeof trackInstallEngagement === 'function') trackInstallEngagement(page);
}

function openCategoryPage(slugOrName, opts = {}) {
  closeMobileMenu({ skipScrollRestore: true, restoreFocus: false });
  const catMeta = findCategoryMeta(slugOrName);
  const slug = catMeta?.slug || slugifyCategory(slugOrName);
  if (!slug) {
    navigate('shop', opts);
    return;
  }
  _activeCategorySlug = slug;
  _pendingCategoryFilter = catMeta?.name || slug;

  if (!opts.fromPopstate) {
    const cleanUrl = `/category/${slug}`;
    if (opts.replace) {
      history.replaceState({ page: 'category', categorySlug: slug }, '', cleanUrl);
    } else {
      history.pushState({ page: 'category', categorySlug: slug }, '', cleanUrl);
    }
  }

  _currentPage = 'shop';
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  const shopEl = document.getElementById('page-shop');
  if (shopEl) shopEl.classList.add('active');
  document.querySelectorAll('.nav-links a').forEach(a => a.classList.remove('active'));
  const navShop = document.getElementById('nav-shop');
  if (navShop) navShop.classList.add('active');
  document.querySelectorAll('.mbn-item').forEach(b => b.classList.remove('active'));
  const mbnShop = document.getElementById('mbn-shop');
  if (mbnShop) mbnShop.classList.add('active');
  window.scrollTo(0, 0);

  renderShop({ categorySlug: slug });
  updateCartBadge();
  updateWishlistBadge();
  if (typeof trackInstallEngagement === 'function') trackInstallEngagement('shop');
}

function navigateToCategories() {
  navigate('home');
  setTimeout(() => {
    document.getElementById('homeCategories')?.scrollIntoView({ behavior: 'smooth' });
  }, 80);
}

let _pendingSearchQuery = null;

function handleHomeSearch(e) {
  if (e) e.preventDefault();
  const q = document.getElementById('homeSearchInput')?.value.trim() || '';
  if (q) saveRecentSearch(q);
  closeSmartSearchDropdown();
  _pendingSearchQuery = q;
  navigate('shop');
}

// ── Swipe-back / hardware back-button handler ───────────────
let _lastBackPress = 0;

window.addEventListener('popstate', function(e) {
  const state = e.state;
  const catPathMatch = String(window.location.pathname || '').match(/^\/category\/([^/?#]+)/i);
  if (state && state.page === 'category' && state.categorySlug) {
    openCategoryPage(state.categorySlug, { fromPopstate: true });
    return;
  }
  if (catPathMatch && catPathMatch[1]) {
    openCategoryPage(decodeURIComponent(catPathMatch[1]), { fromPopstate: true });
    return;
  }
  if (state && state.page) {
    // Navigate to the page encoded in the history state (no new push)
    navigate(state.page, { fromPopstate: true });
    // If a specific product was stored, re-open it
    if (state.page === 'product' && state.pid) {
      openProduct(state.pid, { fromPopstate: true });
    }
  } else {
    // We've reached the bottom of our history stack (home page)
    const now = Date.now();
    if (now - _lastBackPress < 2000) {
      // Second back within 2s → let the browser exit
      return;
    }
    _lastBackPress = now;
    // Push a sentinel so we don't exit immediately
    history.pushState({ page: 'home' }, '', '/#home');
    navigate('home', { fromPopstate: true });
    showToast('Press back again to exit');
  }
});

// ============================================================
// HOME
// ============================================================
// ============================================================
// SKELETON & ERROR STATE HELPERS
// ============================================================
function renderProductSkeletons(elId, count = 4) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.innerHTML = Array.from({ length: count }, () => `
    <div class="skeleton-card" aria-hidden="true">
      <div class="skeleton skeleton-img"></div>
      <div class="skeleton-body">
        <div class="skeleton skeleton-line" style="width:55%"></div>
        <div class="skeleton skeleton-line" style="height:16px"></div>
        <div class="skeleton skeleton-line" style="width:40%"></div>
      </div>
    </div>`).join('');
}

function renderCategorySkeletons(elId, count = 4) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.innerHTML = Array.from({ length: count }, () => `<div class="skeleton skeleton-cat" aria-hidden="true"></div>`).join('');
}

function renderApiErrorState(elOrId, message, retryFnCall) {
  const el = typeof elOrId === 'string' ? document.getElementById(elOrId) : elOrId;
  if (!el) return;
  el.innerHTML = `
    <div class="api-error-card" role="alert">
      <i class="ph ph-wifi-slash"></i>
      <h3 style="font-size:1.05rem;margin-bottom:0.35rem">Something went wrong</h3>
      <p>${safeSanitize(message)}</p>
      <button type="button" class="btn-primary btn-sm" onclick="${retryFnCall}">Retry</button>
    </div>`;
}

function renderHomeCategories() {
  const catEl = document.getElementById('homeCategories');
  if (!catEl) return;
  if (!CATEGORIES.length) {
    catEl.innerHTML = '<p style="color:var(--text2);padding:1rem 0">Categories will appear here shortly.</p>';
    return;
  }
  catEl.innerHTML = CATEGORIES.map(c => {
    const slug = c.slug || slugifyCategory(c.name);
    const safeName = safeSanitize(c.name);
    return `<a href="/category/${encodeURIComponent(slug)}" class="category-card" style="text-decoration:none;color:inherit" onclick="openCategoryPage('${safeSanitize(slug).replace(/'/g, "\\'")}'); return false;">
      ${c.image
        ? `<img src="${c.image}" alt="${safeName} — Swamy Bakery" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"/>
           <div style="display:none;width:100%;height:100%;align-items:center;justify-content:center;font-size:3rem;background:var(--cream2);color:var(--brown)"><i class="ph ph-package"></i></div>`
        : `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:3.5rem;background:var(--cream2);color:var(--brown)"><i class="ph ph-package"></i></div>`
      }
      <div class="category-overlay">
        <div class="cat-name">${safeName}</div>
        <div class="cat-count">${c.count} item${c.count !== 1 ? 's' : ''}</div>
        <div class="cat-arrow">›</div>
      </div>
    </a>`;
  }).join('');
}

function renderRecentlyViewed() {
  const sec = document.getElementById('recentlyViewedSection');
  const grid = document.getElementById('recentlyViewedProducts');
  if (!sec || !grid || !allProducts.length) return;
  let recentIds = [];
  try { recentIds = JSON.parse(localStorage.getItem('swamy_recent') || '[]'); } catch {}
  const items = recentIds.map(id => findProduct(id)).filter(Boolean).slice(0, 4);
  if (!items.length) {
    sec.style.display = 'none';
    return;
  }
  sec.style.display = 'block';
  renderProductGrid('recentlyViewedProducts', items);
}

async function initHome() {
  initHeroCarousel();
  renderCategorySkeletons('homeCategories', 4);
  renderProductSkeletons('featuredProducts', 4);
  renderProductSkeletons('popularSnacksProducts', 2);
  renderProductSkeletons('specialOffersProducts', 2);
  renderProductSkeletons('newArrivalsProducts', 2);

  const testSec = document.getElementById('homeTestimonialsSection');
  const revEl = document.getElementById('homeReviews');
  if (revEl) {
    if (REVIEWS.length > 0) {
      if (testSec) testSec.style.display = '';
      revEl.innerHTML = REVIEWS.map(r =>
        `<div class="review-card">
          <div class="review-stars">${r.stars}</div>
          <p class="review-text">"${safeSanitize(r.text)}"</p>
          <div class="reviewer">
            <div class="reviewer-avatar">${safeSanitize(r.initials)}</div>
            <div><div class="reviewer-name">${safeSanitize(r.name)}</div><div class="reviewer-location">${safeSanitize(r.location)}</div></div>
          </div>
        </div>`).join('');
    } else {
      if (testSec) testSec.style.display = 'none';
      revEl.innerHTML = '';
    }
  }

  const [catRes, prodRes] = await Promise.allSettled([
    apiFetch('/categories'),
    apiFetch('/products'),
  ]);

  if (prodRes.status === 'fulfilled' && prodRes.value?.success) {
    const prods = prodRes.value.products || [];
    allProducts = prods;

    if (catRes.status === 'fulfilled' && catRes.value?.categories?.length) {
      CATEGORIES = catRes.value.categories.map(c => ({
        _id: c._id,
        name: c.name,
        slug: c.slug || slugifyCategory(c.name),
        displayHeading: c.displayHeading || '',
        seoTitle: c.seoTitle || '',
        seoDescription: c.seoDescription || '',
        image: c.image || '',
        emoji: c.emoji || '<i class="ph ph-package"></i>',
        count: typeof c.productCount === 'number'
          ? c.productCount
          : prods.filter(p => productBelongsToCategory(p, c)).length,
      }));
    } else {
      const uniqueCats = [...new Set(prods.flatMap(p => getProductCategoryNames(p)).filter(Boolean))];
      CATEGORIES = uniqueCats.map(name => {
        const sample = prods.find(p => productBelongsToCategory(p, name));
        return {
          name,
          slug: slugifyCategory(name),
          image: sample?.image || '',
          emoji: '<i class="ph ph-package"></i>',
          count: prods.filter(p => productBelongsToCategory(p, name)).length,
        };
      });
    }
    renderHomeCategories();

    renderProductGrid('featuredProducts', prods.slice(0, 8));
    const offers = prods.filter(p => p.oldPrice && p.oldPrice > p.price);
    renderProductGrid('specialOffersProducts', (offers.length ? offers : prods).slice(0, 4));
    const popular = [...prods].sort((a, b) => (b.reviews || 0) - (a.reviews || 0) || (b.rating || 0) - (a.rating || 0));
    renderProductGrid('popularSnacksProducts', popular.slice(0, 4));
    const newest = [...prods].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    renderProductGrid('newArrivalsProducts', newest.slice(0, 4));
    renderRecentlyViewed();
    renderPopularSearchChips();
  } else {
    const errMsg = prodRes.status === 'rejected' ? prodRes.reason?.message : 'Unable to load products right now.';
    renderApiErrorState('featuredProducts', errMsg || 'Unable to load products right now.', 'initHome()');
    ['popularSnacksProducts', 'specialOffersProducts', 'newArrivalsProducts'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = '<p style="color:var(--text2);padding:1rem;grid-column:1/-1">Products unavailable. Please retry above.</p>';
    });
    if (catRes.status === 'fulfilled' && catRes.value?.categories?.length) {
      CATEGORIES = catRes.value.categories.map(c => ({ name: c.name, image: c.image || '', count: 0 }));
      renderHomeCategories();
    } else {
      renderApiErrorState('homeCategories', 'Could not load categories.', 'initHome()');
    }
  }

  loadActiveCouponBanner();
}

// ============================================================
// PRODUCT CARD
// ============================================================
function getProductId(p) { return p._id || p.id; }

const WEIGHT_OPTIONS = [
  { label: '250g', grams: 250 },
  { label: '500g', grams: 500 },
  { label: '750g', grams: 750 },
  { label: '1kg',  grams: 1000 },
];

function getPriceByWeight(pricePerKg, weight) {
  return Math.round((pricePerKg / 1000) * weight);
}

function getProductPricePerKg(p) {
  return p.pricePerKg || p.price || 0;
}

const VALID_WEIGHT_GRAMS = new Set(WEIGHT_OPTIONS.map(w => w.grams));

function normalizeWeightGrams(grams) {
  const n = Number(grams);
  return VALID_WEIGHT_GRAMS.has(n) ? n : WEIGHT_OPTIONS[0].grams;
}

// Per-product selected weight state (keyed by product ID; defaults to 250g)
const selectedProductWeight = {};

function getSelectedProductWeight(pid) {
  return normalizeWeightGrams(selectedProductWeight[String(pid)]);
}

function syncProductCardUI(pid, grams) {
  const key = String(pid);
  const validGrams = normalizeWeightGrams(grams);
  const p = findProduct(key);
  const cards = document.querySelectorAll(`.product-card[data-product-id="${CSS.escape(key)}"]`);

  cards.forEach(card => {
    card.dataset.selectedGrams = String(validGrams);
    const buttons = card.querySelectorAll('.weight-btn');
    buttons.forEach(b => {
      const isMatch = Number(b.dataset.grams) === validGrams;
      b.classList.toggle('active', isMatch);
      b.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
    });

    if (!p) return;
    const pricePerKg = getProductPricePerKg(p);
    const newPrice = getPriceByWeight(pricePerKg, validGrams);
    const priceEl = card.querySelector('.js-card-price');
    if (priceEl) priceEl.textContent = '₹' + newPrice;

    const oldPriceEl = card.querySelector('.js-card-oldprice');
    const offEl = card.querySelector('.js-card-off');
    const savEl = card.querySelector('.js-card-savings');

    if (p.oldPrice && p.oldPrice > pricePerKg) {
      const oldPrice = getPriceByWeight(p.oldPrice, validGrams);
      const off = oldPrice > newPrice ? Math.round((1 - newPrice / oldPrice) * 100) : 0;
      const diff = Math.max(0, Math.round(oldPrice - newPrice));
      if (oldPriceEl) oldPriceEl.textContent = '₹' + oldPrice;
      if (offEl) offEl.textContent = off > 0 ? off + '% OFF' : '';
      if (savEl) {
        savEl.textContent = diff > 0 ? 'Save ₹' + diff : '';
        savEl.style.display = diff > 0 ? 'inline-block' : 'none';
      }
    }
  });
}

function selectCardWeight(pid, grams, btnEl = null) {
  const key = String(pid);
  const rawGrams = btnEl && btnEl.dataset && btnEl.dataset.grams ? Number(btnEl.dataset.grams) : grams;
  const validGrams = normalizeWeightGrams(rawGrams);
  selectedProductWeight[key] = validGrams;
  syncProductCardUI(key, validGrams);
}

function addToCartWithWeight(pid, qty = 1, triggerEl = null) {
  const key = String(pid);
  let grams = getSelectedProductWeight(key);
  if (triggerEl && typeof triggerEl.closest === 'function') {
    const card = triggerEl.closest('.product-card');
    const activeBtn = card ? card.querySelector('.weight-btn.active[data-grams]') : null;
    if (activeBtn && activeBtn.dataset.grams) {
      grams = normalizeWeightGrams(activeBtn.dataset.grams);
      selectedProductWeight[key] = grams;
    } else if (card && card.dataset.selectedGrams) {
      grams = normalizeWeightGrams(card.dataset.selectedGrams);
      selectedProductWeight[key] = grams;
    }
  }
  addToCart(key, qty, grams);
}

function productCard(p) {
  const pid = String(getProductId(p));
  const pSlug = getProductSlug(p);
  const pHref = `/product/${encodeURIComponent(pSlug)}`;
  const wishlisted = wishlist.includes(pid);
  const pricePerKg = getProductPricePerKg(p);
  const selectedGrams = getSelectedProductWeight(pid);
  const displayPrice = getPriceByWeight(pricePerKg, selectedGrams);
  const displayOldPrice = p.oldPrice && p.oldPrice > pricePerKg ? getPriceByWeight(p.oldPrice, selectedGrams) : 0;
  const off = displayOldPrice > displayPrice ? Math.round((1 - displayPrice / displayOldPrice) * 100) : 0;
  const savings = off > 0 ? Math.round(displayOldPrice - displayPrice) : 0;

  const hasReviews = Array.isArray(p.verifiedReviews) && p.verifiedReviews.length > 0 && Number(p.rating || 0) > 0;
  const ratingVal = hasReviews ? Number(p.rating).toFixed(1) : null;
  const stars = hasReviews ? ('★'.repeat(Math.floor(p.rating)) + (p.rating % 1 >= 0.5 ? '½' : '')) : '';

  const outOfStock = p.stock !== undefined && p.stock <= 0;
  const lowStock = !outOfStock && p.stock !== undefined && p.stock <= 10;
  const stockClass = outOfStock ? 'out' : (lowStock ? 'low' : '');
  const stockLabel = outOfStock ? 'Out of Stock' : (lowStock ? `Only ${p.stock} left` : 'In Stock');

  const topBadge = p.badge ? safeSanitize(p.badge) : (off > 0 ? `${off}% OFF` : '');

  return `
  <div class="product-card" data-product-id="${pid}" data-selected-grams="${selectedGrams}">
    <div class="product-card-img">
      <a href="${pHref}" class="product-card-link" aria-label="View ${safeSanitize(p.name)}" onclick="openProduct('${pid}');return false;">
        ${topBadge ? `<div class="product-badge">${topBadge}</div>` : ''}
        ${p.image
          ? `<img src="${resolveMediaUrl(p.image)}" alt="${productImgAlt(p)}" width="400" height="400" loading="lazy" onerror="handleImgFallback(this)" style="object-fit:cover;width:100%;height:100%;"/>`
          : renderProductFallbackHtml('Freshly Made · Photo Soon', false)}
        <div class="product-card-img-overlay"></div>
      </a>
      <button type="button" class="wishlist-btn ${wishlisted ? 'active' : ''}" aria-label="Toggle Wishlist" onclick="toggleWishlist(event,'${pid}')">
        <svg viewBox="0 0 24 24"><path d="M20.84 4.61a5.5 5.5 0 00-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 00-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 000-7.78z"/></svg>
      </button>
    </div>
    <div class="product-card-body">
      <div class="product-rating">
        ${hasReviews
          ? `<span class="stars">${stars}</span><span class="rating-count">${ratingVal} (${p.verifiedReviews.length})</span>`
          : `<span class="product-new-badge"><i class="ph ph-sparkle"></i> Freshly Made</span>`}
      </div>
      <div class="product-top-meta">
        <span class="product-category">${safeSanitize(p.category || 'Snacks')}</span>
        <span class="product-stock-tag ${stockClass}">${stockLabel}</span>
      </div>
      <a href="${pHref}" class="product-name product-name-link" onclick="openProduct('${pid}');return false;">${safeSanitize(p.name)}</a>
      <div class="weight-selector" role="group" aria-label="Select weight for ${safeSanitize(p.name)}">
        ${WEIGHT_OPTIONS.map(w => {
          const isSel = w.grams === selectedGrams;
          return '<button type="button" class="weight-btn' + (isSel ? ' active' : '') + '"'
            + ' aria-pressed="' + (isSel ? 'true' : 'false') + '"'
            + ' onclick="event.stopPropagation();selectCardWeight(\'' + pid + '\',' + w.grams + ',this)"'
            + ' data-grams="' + w.grams + '">' + w.label + '</button>';
        }).join('')}
      </div>
      <div class="product-footer">
        <div class="product-price-wrap">
          <div class="product-price-line">
            <span class="product-price js-card-price">₹${displayPrice}</span>
            ${displayOldPrice > displayPrice ? `<span class="product-price-old js-card-oldprice">₹${displayOldPrice}</span>` : ''}
            ${off > 0 ? `<span class="product-discount-pill js-card-off">${off}% OFF</span>` : ''}
          </div>
          ${savings > 0 ? `<div class="product-savings js-card-savings">Save ₹${savings}</div>` : ''}
        </div>
        <button type="button" class="add-cart-btn js-card-add-btn" ${outOfStock ? 'disabled' : ''} onclick="event.stopPropagation();addToCartWithWeight('${pid}',1,this)">${outOfStock ? 'Sold Out' : '+ Add'}</button>
      </div>
    </div>
  </div>`;
}

function renderProductGrid(elId, list) {
  const el = document.getElementById(elId);
  if (el) el.innerHTML = list.length
    ? list.map(p => productCard(p)).join('')
    : '<p style="color:var(--text2);padding:2rem;grid-column:1/-1">No products found.</p>';
}

// ============================================================
// SHOP & CATEGORY PAGES
// ============================================================
let _pendingCategoryFilter = null;

function updateShopHeaderForCategory(catMeta = null) {
  const bcEl = document.getElementById('shopBreadcrumbs');
  const eyebrowEl = document.getElementById('shopHeroEyebrow');
  const titleEl = document.getElementById('shopHeroTitle');
  const descEl = document.getElementById('shopHeroDesc');

  if (catMeta) {
    const slug = catMeta.slug || slugifyCategory(catMeta.name);
    const isKumari = slug === 'kumari-special';
    const heading = catMeta.displayHeading || (isKumari ? 'Kanyakumari Special' : catMeta.name);
    const desc = catMeta.seoDescription || (isKumari
      ? KUMARI_SPECIAL_META.seoDescription
      : `Explore authentic ${catMeta.name} prepared fresh daily at Swamy Bakery.`);

    if (bcEl) {
      bcEl.style.display = 'flex';
      bcEl.innerHTML = `<a href="/" onclick="navigate('home');return false;">Home</a><span>/</span><a href="/#shop" onclick="navigate('shop');return false;">Shop</a><span>/</span><span aria-current="page">${safeSanitize(heading)}</span>`;
    }
    if (eyebrowEl) {
      if (isKumari) {
        eyebrowEl.textContent = 'A TASTE OF OUR HOMELAND · KUMARI SPECIAL';
        eyebrowEl.style.display = 'inline-block';
      } else {
        eyebrowEl.style.display = 'none';
      }
    }
    if (titleEl) titleEl.textContent = heading;
    if (descEl) descEl.textContent = desc;
  } else {
    if (bcEl) bcEl.style.display = 'none';
    if (eyebrowEl) eyebrowEl.style.display = 'none';
    if (titleEl) titleEl.textContent = 'Our Snack Shop';
    if (descEl) descEl.textContent = 'Freshly made snacks — delivered to your doorstep';
  }
}

async function renderShop(opts = {}) {
  renderProductSkeletons('shopProducts', 6);
  const countEl = document.getElementById('shopCount');
  if (countEl) countEl.textContent = 'Loading snacks...';

  const targetSlugOrName = opts.categorySlug || _activeCategorySlug || _pendingCategoryFilter || null;
  if (targetSlugOrName) {
    updateShopHeaderForCategory(findCategoryMeta(targetSlugOrName));
  } else {
    updateShopHeaderForCategory(null);
  }

  const [catRes, prodRes] = await Promise.allSettled([
    apiFetch('/categories'),
    apiFetch('/products?limit=200'),
  ]);

  if (catRes.status === 'fulfilled' && catRes.value?.categories?.length) {
    CATEGORIES = catRes.value.categories.map(c => ({
      _id: c._id,
      name: c.name,
      slug: c.slug || slugifyCategory(c.name),
      displayHeading: c.displayHeading || '',
      seoTitle: c.seoTitle || '',
      seoDescription: c.seoDescription || '',
      image: c.image || '',
      emoji: c.emoji || '<i class="ph ph-package"></i>',
      count: typeof c.productCount === 'number' ? c.productCount : 0,
    }));
  }

  if (prodRes.status === 'fulfilled' && prodRes.value?.success) {
    const data = prodRes.value;
    allProducts = dedupeProductsById(data.products || []);
    if (!CATEGORIES.length && allProducts.length) {
      CATEGORIES = [...new Set(allProducts.flatMap(p => getProductCategoryNames(p)).filter(Boolean))]
        .map(name => ({ name, slug: slugifyCategory(name), image: '', count: 0 }));
    }

    const activeCatMeta = targetSlugOrName ? findCategoryMeta(targetSlugOrName) : null;
    const activeCatName = activeCatMeta ? activeCatMeta.name : 'All';

    const chipsEl = document.getElementById('shopCategoryChips');
    if (chipsEl) {
      const catNames = ['All', ...CATEGORIES.map(c => c.name)];
      chipsEl.innerHTML = catNames.map(name => {
        const isActive = activeCatName.toLowerCase() === name.toLowerCase();
        return `<button type="button" class="chip ${isActive ? 'active' : ''}" onclick="setCategoryFilter('${safeSanitize(name).replace(/'/g, "\\'")}', this)">${safeSanitize(name)}</button>`;
      }).join('');
    }
    const catFiltersEl = document.getElementById('categoryFilters');
    if (catFiltersEl) {
      catFiltersEl.innerHTML = CATEGORIES.map((c, idx) => {
        const isChecked = !activeCatMeta || slugifyCategory(c.slug || c.name) === slugifyCategory(activeCatMeta.slug || activeCatMeta.name);
        return `<div class="filter-option">
          <input type="checkbox" id="cat_${idx}" data-cat-name="${safeSanitize(c.name)}" data-cat-slug="${safeSanitize(c.slug || slugifyCategory(c.name))}" ${isChecked ? 'checked' : ''} onchange="applyFilters()"/>
          <label for="cat_${idx}">${safeSanitize(c.name)}</label>
        </div>`;
      }).join('');
    }

    if (activeCatMeta) {
      _activeCategorySlug = activeCatMeta.slug || slugifyCategory(activeCatMeta.name);
      _pendingCategoryFilter = null;
      shopProductsFiltered = dedupeProductsById(
        allProducts.filter(p => productBelongsToCategory(p, activeCatMeta) && p.price <= maxPrice)
      );
      updateShopHeaderForCategory(activeCatMeta);
      updateSeoForCategory(activeCatMeta, shopProductsFiltered);
    } else if (_pendingSearchQuery !== null) {
      const q = _pendingSearchQuery.toLowerCase();
      const shopSearch = document.querySelector('#page-shop input[type="search"], #page-shop input[placeholder*="Search"]');
      if (shopSearch) shopSearch.value = _pendingSearchQuery;
      shopProductsFiltered = dedupeProductsById(q
        ? allProducts.filter(p =>
            (p.name || '').toLowerCase().includes(q) ||
            getProductCategoryNames(p).some(cn => cn.toLowerCase().includes(q)) ||
            (p.description || '').toLowerCase().includes(q)
          )
        : [...allProducts]);
      _pendingSearchQuery = null;
      updateShopHeaderForCategory(null);
      updateSeoForPage('shop');
    } else {
      shopProductsFiltered = [...allProducts];
      updateShopHeaderForCategory(null);
      updateSeoForPage('shop');
    }
    renderShopGrid();
  } else {
    const msg = prodRes.status === 'rejected' ? prodRes.reason?.message : 'Unable to load shop items.';
    renderApiErrorState('shopProducts', msg || 'Unable to load shop items. Please try again.', 'renderShop()');
    if (countEl) countEl.textContent = 'Unavailable';
  }
}

function renderShopGrid() {
  const uniqueList = dedupeProductsById(shopProductsFiltered);
  renderProductGrid('shopProducts', uniqueList);
  const countEl = document.getElementById('shopCount');
  if (countEl) countEl.textContent = `Showing ${uniqueList.length} snack${uniqueList.length !== 1 ? 's' : ''}`;
}

function applyFilters() {
  const checkedBoxes = [...document.querySelectorAll('#categoryFilters input[type="checkbox"]:checked')];
  const checkedCats = checkedBoxes.map(el => el.dataset.catSlug || el.dataset.catName || '').filter(Boolean);
  shopProductsFiltered = dedupeProductsById(
    allProducts.filter(p =>
      checkedCats.some(cat => productBelongsToCategory(p, cat)) &&
      p.price <= maxPrice
    )
  );
  renderShopGrid();
}

function updatePriceFilter(val) {
  maxPrice = parseInt(val);
  document.getElementById('priceLabel').textContent = '₹' + val;
  applyFilters();
}

function sortProducts() {
  const val = document.getElementById('sortSelect').value;
  if (val === 'price_asc')  shopProductsFiltered.sort((a,b) => a.price - b.price);
  if (val === 'price_desc') shopProductsFiltered.sort((a,b) => b.price - a.price);
  if (val === 'rating')     shopProductsFiltered.sort((a,b) => (b.rating||0) - (a.rating||0));
  if (val === 'popular')    shopProductsFiltered.sort((a,b) => (b.reviews||0) - (a.reviews||0));
  renderShopGrid();
}

function toggleFilters() { document.getElementById('shopFilters').classList.toggle('open'); }

function setCategoryFilter(cat, btnElement) {
  document.querySelectorAll('#shopCategoryChips .chip').forEach(el => el.classList.remove('active'));
  if (btnElement) btnElement.classList.add('active');

  if (cat === 'All') {
    _activeCategorySlug = null;
    history.pushState({ page: 'shop' }, '', '/#shop');
    updateShopHeaderForCategory(null);
    updateSeoForPage('shop');
    document.querySelectorAll('#categoryFilters input[type="checkbox"]').forEach(cb => { cb.checked = true; });
    shopProductsFiltered = dedupeProductsById(allProducts.filter(p => p.price <= maxPrice));
  } else {
    const catMeta = findCategoryMeta(cat);
    const slug = catMeta?.slug || slugifyCategory(cat);
    _activeCategorySlug = slug;
    history.pushState({ page: 'category', categorySlug: slug }, '', `/category/${slug}`);
    updateShopHeaderForCategory(catMeta);
    document.querySelectorAll('#categoryFilters input[type="checkbox"]').forEach(cb => {
      cb.checked = (cb.dataset.catSlug || slugifyCategory(cb.dataset.catName)) === slug;
    });
    shopProductsFiltered = dedupeProductsById(
      allProducts.filter(p => productBelongsToCategory(p, catMeta) && p.price <= maxPrice)
    );
    updateSeoForCategory(catMeta, shopProductsFiltered);
  }
  renderShopGrid();
}

function searchProducts(query) {
  const q = (query || '').toLowerCase().trim();
  const baseList = _activeCategorySlug
    ? allProducts.filter(p => productBelongsToCategory(p, _activeCategorySlug))
    : allProducts;
  if (!q) {
    shopProductsFiltered = dedupeProductsById(baseList.filter(p => p.price <= maxPrice));
  } else {
    shopProductsFiltered = dedupeProductsById(baseList.filter(p =>
      (p.name || '').toLowerCase().includes(q) ||
      getProductCategoryNames(p).some(cn => cn.toLowerCase().includes(q)) ||
      (p.description || '').toLowerCase().includes(q) ||
      (Array.isArray(p.tags) && p.tags.some(t => String(t).toLowerCase().includes(q)))
    ));
  }
  renderShopGrid();
}

function filterByCategory(cat) {
  openCategoryPage(cat);
}

// ============================================================
// PRODUCT DETAIL
// ============================================================
async function openProduct(pid, opts = {}) {
  closeMobileMenu({ skipScrollRestore: true, restoreFocus: false });
  currentQty = 1;
  currentDetailWeight = getSelectedProductWeight(pid);
  let p = allProducts.find(x => String(x._id || x.id) === String(pid) || getProductSlug(x) === String(pid).toLowerCase());
  if (!p) {
    try {
      const data = await apiFetch('/products/' + encodeURIComponent(pid));
      if (data.success) p = data.product;
    } catch {}
  }
  if (!p) {
    showToast('Product not found or unavailable.');
    navigate('shop');
    return;
  }
  currentProduct = p;
  const resolvedId = String(p._id || p.id || pid);
  const resolvedSlug = getProductSlug(p);
  currentDetailWeight = getSelectedProductWeight(resolvedId);

  // Track recently viewed
  let recent = JSON.parse(localStorage.getItem('swamy_recent') || '[]');
  recent = recent.filter(id => id !== resolvedId);
  recent.unshift(resolvedId);
  if(recent.length > 8) recent.pop();
  localStorage.setItem('swamy_recent', JSON.stringify(recent));

  if (!opts.fromPopstate) {
    history.pushState({ page: 'product', pid: resolvedId, slug: resolvedSlug }, '', '/product/' + encodeURIComponent(resolvedSlug));
  }
  _currentPage = 'product';
  document.querySelectorAll('.page').forEach(pg => pg.classList.remove('active'));
  const el = document.getElementById('page-product');
  if (el) el.classList.add('active');
  window.scrollTo(0, 0);
  updateCartBadge();

  // Populate Breadcrumbs (with clickable category link)
  const pdpCats = getProductCategoryNames(p);
  const primaryCat = pdpCats[0] || p.category || '';
  const primaryCatSlug = primaryCat ? slugifyCategory(primaryCat) : '';
  document.getElementById('pdpBreadcrumbs').innerHTML =
    `<a href="/" onclick="navigate('home');return false;">Home</a> <span style="margin:0 5px">/</span> ` +
    `<a href="/#shop" onclick="navigate('shop');return false;">Shop</a>` +
    (primaryCat ? ` <span style="margin:0 5px">/</span> <a href="/category/${encodeURIComponent(primaryCatSlug)}" onclick="openCategoryPage('${safeSanitize(primaryCatSlug).replace(/'/g, "\\'")}');return false;">${safeSanitize(primaryCat)}</a>` : '') +
    ` <span style="margin:0 5px">/</span> ${safeSanitize(p.name)}`;

  // Image
  const mainImg = document.getElementById('pdpMainImg');
  if (mainImg) {
    const fallbackEl = mainImg.parentElement.querySelector('.pdp-img-fallback');
    if (fallbackEl) fallbackEl.remove();
    if (p.image) {
      mainImg.style.display = 'block';
      mainImg.src = resolveMediaUrl(p.image);
      mainImg.alt = p.imageAlt || `${p.name} — Fresh Kanyakumari Snack | Swamy Bakery`;
      mainImg.onerror = function() {
        this.style.display = 'none';
        if (!this.parentElement.querySelector('.pdp-img-fallback')) {
          this.parentElement.insertAdjacentHTML('beforeend', renderProductFallbackHtml(`${p.name} · Photo Coming Soon`, true));
        }
      };
    } else {
      mainImg.style.display = 'none';
      mainImg.parentElement.insertAdjacentHTML('beforeend', renderProductFallbackHtml(`${p.name} · Photo Coming Soon`, true));
    }
  }

  // Info
  document.getElementById('pdpName').textContent = p.name;

  const hasReviews = Array.isArray(p.verifiedReviews) && p.verifiedReviews.length > 0 && Number(p.rating || 0) > 0;
  if (hasReviews) {
    const ratingVal = Number(p.rating).toFixed(1);
    document.getElementById('pdpRating').innerHTML = '<span style="color:var(--color-accent)">' + '★'.repeat(Math.floor(p.rating)) + (p.rating % 1 >= 0.5 ? '½' : '') + '</span> ' + ratingVal;
    document.getElementById('pdpReviewCount').textContent = `(${p.verifiedReviews.length} Review${p.verifiedReviews.length === 1 ? '' : 's'})`;
  } else {
    document.getElementById('pdpRating').innerHTML = '<span class="product-new-badge"><i class="ph ph-sparkle"></i> Freshly Made</span>';
    document.getElementById('pdpReviewCount').textContent = 'No reviews yet';
  }

  document.getElementById('pdpDesc').textContent = p.description || 'Freshly made in our kitchen, packed with care and delivered to your door.';

  // Pricing & Weights
  renderPdpPricing();
  
  const wOpts = document.getElementById('pdpWeightOptions');
  wOpts.setAttribute('role', 'group');
  wOpts.setAttribute('aria-label', 'Select product weight');
  wOpts.innerHTML = WEIGHT_OPTIONS.map(w => {
    const isSel = w.grams === currentDetailWeight;
    return `<button type="button" class="weight-btn${isSel ? ' active' : ''}" aria-pressed="${isSel ? 'true' : 'false'}" data-grams="${w.grams}" onclick="selectPdpWeight(${w.grams})">${w.label}</button>`;
  }).join('');

  // Qty
  document.getElementById('pdpQtyDisplay').textContent = '1';

  // Stock badge from MongoDB product.stock
  const stockBadge = document.getElementById('pdpStockBadge');
  const outOfStock = p.stock !== undefined && p.stock <= 0;
  if (stockBadge) {
    stockBadge.className = 'pdp-stock-badge' + (outOfStock ? ' out' : (p.stock !== undefined && p.stock <= 10 ? ' low' : ''));
    stockBadge.textContent = outOfStock ? 'Out of Stock' : (p.stock !== undefined && p.stock <= 10 ? `Only ${p.stock} left` : 'In Stock');
  }

  // Ingredients, FSSAI & Legal Metrology Info from MongoDB
  const ingTab = document.getElementById('pdpTabIngredients');
  if (ingTab) {
    const ingText = p.ingredients ? safeSanitize(p.ingredients) : 'Prepared fresh with traditional ingredients (contact store for specific batch details).';
    const wLabel = currentDetailWeight >= 1000 ? (currentDetailWeight / 1000) + 'kg' : currentDetailWeight + 'g';
    ingTab.innerHTML = `
      <p><strong>Product Name:</strong> ${safeSanitize(p.name)}</p>
      <p><strong>Net Weight:</strong> <span id="pdpSpecNetWeight">${wLabel}</span> &middot; <strong>Price:</strong> MRP (Inclusive of all taxes)</p>
      <p><strong>Ingredients:</strong> ${ingText}</p>
      <p><strong>Best Before:</strong> 30 days from date of manufacture.</p>
      <p><strong>Manufacturing Date:</strong> Freshly prepared in small batches; exact date of manufacture and batch number are printed on the package.</p>
      <p><strong>Manufactured &amp; Packed By:</strong> Swamy Bakery, Monday Market, Neyyoor, Kanniyakumari District, Tamil Nadu 629802, India.</p>
      <p><strong>FSSAI Registration No.:</strong> 22418083000777</p>
      <p><strong>Allergen Info:</strong> Prepared in a kitchen that handles nuts, dairy (ghee/milk), and wheat/gram flour.</p>
      <p><strong>Storage:</strong> Store in a cool, dry place in an airtight container.</p>`;
  }

  // Actions (main + sticky mobile bar)
  const addAction = () => {
    if (outOfStock) { showToast('Sorry, this item is currently out of stock'); return; }
    addToCart(getProductId(p), currentQty, currentDetailWeight);
    navigate('cart');
  };
  const pdpAddBtn = document.getElementById('pdpAddBtn');
  const pdpStickyAddBtn = document.getElementById('pdpStickyAddBtn');
  [pdpAddBtn, pdpStickyAddBtn].forEach(b => {
    if (!b) return;
    b.disabled = outOfStock;
    b.textContent = outOfStock ? 'Out of Stock' : 'Add to Cart';
    b.onclick = addAction;
  });
  
  const wishBtn = document.getElementById('pdpWishBtn');
  wishBtn.innerHTML = wishlist.includes(resolvedId) ? '<i class="ph-fill ph-heart" style="color:var(--orange)"></i>' : '<i class="ph ph-heart"></i>';
  wishBtn.onclick = (e) => toggleWishlist(e, resolvedId);

  // Reviews Tab & Single Canonical Product JSON-LD
  updateSeoForPage('product', p);
  const reviewsList = document.getElementById('pdpReviewsList');
  if (hasReviews && REVIEWS && REVIEWS.length) {
    reviewsList.innerHTML = `<div class="review-card" style="margin-bottom:1rem">
      <div class="review-stars" style="color:var(--color-accent);margin-bottom:0.4rem">${'★'.repeat(Math.round(p.rating || 5))}</div>
      <p class="review-text" style="font-size:0.9rem;margin-bottom:0.4rem">Rated ${Number(p.rating).toFixed(1)}/5 across ${p.verifiedReviews.length} verified customer order${p.verifiedReviews.length === 1 ? '' : 's'}.</p>
    </div>`;
  } else {
    reviewsList.innerHTML = '<div style="padding:1rem;background:var(--color-surface);border-radius:var(--r);color:var(--text2);font-size:0.9rem">No customer reviews yet for this product. Be the first to review after your order!</div>';
  }

  // Frequently Bought Together (complementary items from other categories — exclude current product by resolvedId & slug)
  const fbtSec = document.getElementById('pdpFbtSection');
  const fbt = allProducts.filter(x => String(x._id || x.id) !== resolvedId && getProductSlug(x) !== resolvedSlug && x.category !== p.category).slice(0, 4);
  if (fbtSec) {
    if (fbt.length) {
      fbtSec.style.display = 'block';
      renderProductGrid('pdpFrequentlyBought', fbt);
    } else {
      fbtSec.style.display = 'none';
    }
  }

  // Related Products (strictly exclude current product by resolvedId & slug)
  const related = allProducts.filter(x => String(x._id || x.id) !== resolvedId && getProductSlug(x) !== resolvedSlug && x.category === p.category).slice(0, 4);
  renderProductGrid('pdpRelatedProducts', related);
}

function updatePdpQty(delta) {
  currentQty = Math.max(1, Math.min(10, currentQty + delta));
  const el = document.getElementById('pdpQtyDisplay');
  if (el) el.textContent = currentQty;
  renderPdpPricing();
}

function selectPdpWeight(grams) {
  const validGrams = normalizeWeightGrams(grams);
  currentDetailWeight = validGrams;
  if (currentProduct) {
    const pid = String(getProductId(currentProduct));
    selectedProductWeight[pid] = validGrams;
    syncProductCardUI(pid, validGrams);
  }
  document.querySelectorAll('#pdpWeightOptions .weight-btn').forEach(b => {
    const isMatch = Number(b.dataset.grams) === validGrams;
    b.classList.toggle('active', isMatch);
    b.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
  });
  renderPdpPricing();
}

function renderPdpPricing() {
  if(!currentProduct) return;
  const pricePerKg = getProductPricePerKg(currentProduct);
  const newPrice = getPriceByWeight(pricePerKg, currentDetailWeight);
  const wLabel = currentDetailWeight >= 1000 ? (currentDetailWeight / 1000) + 'kg' : currentDetailWeight + 'g';
  document.getElementById('pdpPrice').textContent = `₹${newPrice}`;
  const netWeightEl = document.getElementById('pdpNetWeight');
  if (netWeightEl) netWeightEl.textContent = wLabel;
  const specWeightEl = document.getElementById('pdpSpecNetWeight');
  if (specWeightEl) specWeightEl.textContent = wLabel;
  const stickyPriceEl = document.getElementById('pdpStickyPrice');
  if (stickyPriceEl) stickyPriceEl.textContent = `₹${newPrice * currentQty}`;
  const stickyMetaEl = document.getElementById('pdpStickyMeta');
  if (stickyMetaEl) {
    stickyMetaEl.textContent = `${wLabel} × ${currentQty} · Total`;
  }
  
  if (currentProduct.oldPrice) {
    const oldPrice = getPriceByWeight(currentProduct.oldPrice, currentDetailWeight);
    document.getElementById('pdpOldPrice').textContent = `₹${oldPrice}`;
    const off = Math.round((1 - newPrice / oldPrice) * 100);
    document.getElementById('pdpDiscount').textContent = `${off}% OFF`;
    document.getElementById('pdpDiscount').style.display = 'inline-block';
  } else {
    document.getElementById('pdpOldPrice').textContent = '';
    document.getElementById('pdpDiscount').style.display = 'none';
  }
}

function switchPdpTab(tab) {
  document.querySelectorAll('.pdp-tab').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('.pdp-tab-content').forEach(c => c.style.display = 'none');
  
  if(tab === 'ingredients') {
    document.querySelectorAll('.pdp-tab')[0].classList.add('active');
    document.getElementById('pdpTabIngredients').style.display = 'block';
  } else {
    document.querySelectorAll('.pdp-tab')[1].classList.add('active');
    document.getElementById('pdpTabReviews').style.display = 'block';
  }
}

// ============================================================
// CART
// ============================================================
function findProduct(pid) {
  return allProducts.find(p => String(p._id||p.id) === String(pid));
}

function addToCart(pid, qty = 1, weightGrams = 250) {
  const validWeight = normalizeWeightGrams(weightGrams);
  const p = findProduct(pid);
  if (p && p.stock !== undefined && p.stock <= 0) {
    showToast('Sorry, this item is currently out of stock');
    return;
  }
  const pricePerKg = p ? getProductPricePerKg(p) : 0;
  const computedPrice = getPriceByWeight(pricePerKg, validWeight);
  const key = String(pid) + '_' + validWeight;
  const maxAllowed = p && p.stock !== undefined ? Math.min(10, p.stock) : 10;
  const existing = cart.find(c => c.key === key);
  if (existing) existing.qty = Math.min(maxAllowed, existing.qty + qty);
  else cart.push({ key, id: String(pid), weight: validWeight, price: computedPrice, qty: Math.min(maxAllowed, qty) });
  saveCart();
  triggerCartAddedFeedback();
  const wLabel = validWeight >= 1000 ? (validWeight / 1000) + 'kg' : validWeight + 'g';
  showToast(`Added (${wLabel}) to cart! <i class="ph ph-shopping-cart"></i>`);
}

function removeFromCart(keyOrId) {
  cart = cart.filter(c => (c.key || c.id) !== keyOrId && String(c.id) !== String(keyOrId));
  saveCart(); renderCart();
}

function updateCartQty(keyOrId, delta) {
  const item = cart.find(c => (c.key || c.id) === keyOrId || String(c.id) === String(keyOrId));
  if (!item) return;
  item.qty = Math.max(1, Math.min(10, item.qty + delta));
  saveCart(); renderCart();
}

function saveCart() {
  localStorage.setItem('swamy_cart', JSON.stringify(cart));
  localStorage.removeItem('swamy_checkout_idem');
  updateCartBadge();
}

function getCheckoutIdempotencyKey() {
  let key = localStorage.getItem('swamy_checkout_idem');
  if (!key) {
    key = 'chk_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem('swamy_checkout_idem', key);
  }
  return key;
}

function triggerCartAddedFeedback() {
  ['headerCartBtn', 'mbn-cart'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove('cart-bump');
    void el.offsetWidth;
    el.classList.add('cart-bump');
  });
}

function updateCartBadge() {
  const total = cart.reduce((s,c) => s + c.qty, 0);
  const el = document.getElementById('cartBadge');
  if (el) el.textContent = total;
  const mbnEl = document.getElementById('mbnCartBadge');
  if (mbnEl) {
    mbnEl.textContent = total > 99 ? '99+' : String(total);
    mbnEl.style.display = total > 0 ? 'flex' : 'none';
  }
  const sbbEl = document.getElementById('sbbBadge');
  if (sbbEl) sbbEl.textContent = total;
}

function updateWishlistBadge() {
  const wb = document.getElementById('wishBadge');
  if (!wb) return;
  const count = wishlist.length;
  wb.textContent = count;
  wb.style.display = count > 0 ? 'flex' : 'none';
}

const FREE_DELIVERY_THRESHOLD = 999;
const DELIVERY_CHARGE = 79;
const COUPON_MIN_ORDER = 499;

function getCartTotals() {
  let productSavings = 0;
  const subtotal = cart.reduce((s,c) => {
    const p = findProduct(c.id);
    const itemPrice = c.price != null ? c.price : (p?.price || 0);
    if (p && p.oldPrice && p.oldPrice > getProductPricePerKg(p)) {
      const oldPerUnit = getPriceByWeight(p.oldPrice, c.weight || 250);
      if (oldPerUnit > itemPrice) productSavings += (oldPerUnit - itemPrice) * c.qty;
    }
    return s + (itemPrice * c.qty);
  }, 0);
  // Delivery charge and coupon discount are calculated independently on items subtotal (matches backend pricing.js)
  const delivery = subtotal >= FREE_DELIVERY_THRESHOLD ? 0 : DELIVERY_CHARGE;
  let discount = 0;
  let couponEligible = false;
  let couponMinRequired = 0;
  if (appliedCoupon) {
    couponMinRequired = Number(appliedCoupon.min || 0);
    couponEligible = couponMinRequired <= 0 || subtotal >= couponMinRequired;
    if (couponEligible) {
      if (appliedCoupon.type === 'percent' && appliedCoupon.value != null) {
        discount = Math.round((subtotal * Number(appliedCoupon.value)) / 100);
      } else if (appliedCoupon.type === 'flat' && appliedCoupon.value != null) {
        discount = Math.min(Number(appliedCoupon.value), subtotal);
      } else {
        discount = Math.min(Number(appliedCoupon.discount || 0), subtotal);
      }
    }
  }
  const totalSavings = productSavings + discount + (delivery === 0 && subtotal > 0 ? DELIVERY_CHARGE : 0);
  const total    = Math.max(0, subtotal - discount) + delivery;
  return { subtotal, delivery, discount, couponEligible, couponMinRequired, productSavings, totalSavings, total };
}

function renderCart() {
  const el = document.getElementById('cartLayout');
  if (!el) return;
  if (cart.length === 0) {
    el.innerHTML = `<div style="grid-column:1/-1"><div class="empty-state"><div class="empty-icon"><i class="ph ph-shopping-cart"></i></div><h3>Your cart is empty</h3><p>Add some freshly made snacks!</p><button class="btn-primary" onclick="navigate('shop')">Browse Snacks →</button></div></div>`;
    return;
  }
  if (!allProducts || allProducts.length === 0) {
    el.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:2rem;color:var(--text2)">Loading your cart items...</div>`;
    apiFetch('/products').then((data) => {
      allProducts = data.products || [];
      if (_currentPage === 'cart') renderCart();
    }).catch(() => {});
    return;
  }
  const { subtotal, delivery, discount, couponEligible, couponMinRequired, productSavings, totalSavings, total } = getCartTotals();
  const freePct = Math.min(100, Math.round((subtotal / FREE_DELIVERY_THRESHOLD) * 100));
  el.innerHTML = `
    <div class="cart-items">
      <div class="free-delivery-bar">
        ${delivery === 0
          ? `<span><i class="ph-fill ph-check-circle" style="color:var(--color-success)"></i> You unlocked <strong>FREE Delivery</strong> (saved ₹${DELIVERY_CHARGE})!</span>`
          : `<span>Add <strong>₹${FREE_DELIVERY_THRESHOLD - subtotal}</strong> more to unlock <strong>FREE Delivery</strong> (₹${DELIVERY_CHARGE} below ₹${FREE_DELIVERY_THRESHOLD})</span>`}
        <div class="free-delivery-track"><div class="free-delivery-fill" style="width:${freePct}%"></div></div>
      </div>
      <h3 style="font-size:1rem;font-weight:700;color:var(--brown);margin-bottom:1rem;padding-bottom:0.7rem;border-bottom:1px solid var(--cream2)">${cart.length} Item${cart.length>1?'s':''}</h3>
      ${cart.map(c => {
        const p = findProduct(c.id);
        if (!p) return '';
        return `<div class="cart-item">
          <div class="cart-item-img" onclick="openProduct('${p._id || p.id}')" style="cursor:pointer">
            ${p.image ? `<img src="${resolveMediaUrl(p.image)}" alt="${productImgAlt(p)}" loading="lazy" onerror="handleImgFallback(this)"/>` : '<div style="display:flex;align-items:center;justify-content:center;font-size:2rem;width:100%;height:100%"><i class="ph ph-popcorn"></i></div>'}
          </div>
          <div class="cart-item-info">
            <div class="cart-item-name" onclick="openProduct('${p._id || p.id}')" style="cursor:pointer;text-transform:capitalize">${safeSanitize(p.name)}</div>
            <div class="cart-item-meta">${safeSanitize(p.category || 'Snacks')} · ${c.weight >= 1000 ? (c.weight/1000)+'kg' : (c.weight||250)+'g'}</div>
            <div class="cart-qty">
              <button class="cart-qty-btn" aria-label="Decrease Quantity" onclick="updateCartQty('${c.key || c.id}',-1)">−</button>
              <div class="cart-qty-val">${c.qty}</div>
              <button class="cart-qty-btn" aria-label="Increase Quantity" onclick="updateCartQty('${c.key || c.id}',1)">+</button>
            </div>
            <button class="remove-btn" onclick="removeFromCart('${c.key || c.id}')">✕ Remove</button>
          </div>
          <div class="cart-item-price">₹${(c.price||p.price)*c.qty}<div style="font-size:0.75rem;color:var(--text2);font-weight:400">₹${c.price||p.price} each</div></div>
        </div>`;
      }).join('')}
    </div>
    <div class="cart-summary">
      <h3 style="font-size:1rem;font-weight:700;color:var(--brown);margin-bottom:1.1rem;padding-bottom:0.7rem;border-bottom:1px solid var(--cream2)">Price Breakdown</h3>
      <div class="summary-row"><span>Items Subtotal</span><span>₹${subtotal}</span></div>
      ${productSavings > 0 ? `<div class="summary-row" style="color:var(--color-success);font-weight:600"><span>Product Savings</span><span>−₹${productSavings}</span></div>` : ''}
      ${discount > 0 ? `<div class="summary-row" style="color:var(--color-success);font-weight:600"><span>Coupon (${safeSanitize(appliedCoupon.code)})</span><span>−₹${discount}</span></div>` : ''}
      ${appliedCoupon && !couponEligible && couponMinRequired > 0 ? `<div style="font-size:0.78rem;color:#B45309;background:rgba(245,158,11,0.12);padding:6px 10px;border-radius:8px;margin-bottom:8px">Coupon <strong>${safeSanitize(appliedCoupon.code)}</strong> requires a minimum order of ₹${couponMinRequired} (add ₹${couponMinRequired - subtotal} more).</div>` : ''}
      <div class="summary-row"><span>Delivery Charges</span><span>${delivery===0?'<span style="color:var(--color-success);font-weight:700">FREE</span>':'₹'+delivery}</span></div>
      <div class="promo-input">
        <input type="text" id="promoInput" placeholder="Enter coupon code" value="${appliedCoupon ? safeSanitize(appliedCoupon.code) : ''}"/>
        <button onclick="${appliedCoupon ? 'removeCoupon()' : 'applyPromo()'}">${appliedCoupon ? '✕ Remove' : 'Apply'}</button>
      </div>
      ${totalSavings > 0 ? `<div class="summary-row" style="background:rgba(30,126,52,0.08);padding:8px 10px;border-radius:8px;color:var(--color-success);font-weight:700;font-size:0.84rem"><span>Total Savings on this order</span><span>₹${totalSavings}</span></div>` : ''}
      <div class="summary-row total"><span>Final Payable</span><span>₹${total}</span></div>
      <button class="btn-primary cart-inline-checkout-btn" style="width:100%;justify-content:center;margin-bottom:0.8rem;margin-top:0.5rem" onclick="navigate('checkout')">Proceed to Checkout →</button>
      <button class="btn-outline" style="width:100%;justify-content:center" onclick="navigate('shop')">Continue Shopping</button>
    </div>
    <div class="cart-sticky-checkout" id="cartStickyCheckout">
      <div>
        <div style="font-size:0.72rem;color:var(--text2)">${totalSavings > 0 ? `Saving ₹${totalSavings} · ` : ''}Total Payable</div>
        <div style="font-size:1.15rem;font-weight:700;color:var(--color-primary)">₹${total}</div>
      </div>
      <button class="btn-primary" style="flex:1;justify-content:center;padding:12px 16px" onclick="navigate('checkout')">Proceed to Checkout →</button>
    </div>`;
  setupCartStickyCheckoutObserver();
}

let _cartStickyObserver = null;
function setupCartStickyCheckoutObserver() {
  if (_cartStickyObserver) {
    _cartStickyObserver.disconnect();
    _cartStickyObserver = null;
  }
  const stickyEl = document.getElementById('cartStickyCheckout');
  if (!stickyEl || typeof IntersectionObserver === 'undefined') return;
  const targets = [
    document.querySelector('#page-cart .cart-inline-checkout-btn'),
    document.querySelector('footer'),
  ].filter(Boolean);
  if (!targets.length) return;
  const visibleMap = new Map();
  _cartStickyObserver = new IntersectionObserver((entries) => {
    entries.forEach(e => visibleMap.set(e.target, e.isIntersecting));
    const shouldHide = Array.from(visibleMap.values()).some(Boolean);
    stickyEl.classList.toggle('is-hidden', shouldHide);
  }, { threshold: 0.15 });
  targets.forEach(t => _cartStickyObserver.observe(t));
}

async function applyPromo() {
  const code = document.getElementById('promoInput')?.value.trim().toUpperCase();
  if (!code) { showToast('Please enter a promo code'); return; }
  const { subtotal } = getCartTotals();
  try {
    const res = await fetch(`${API_BASE}/coupons/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, subtotal }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      showToast(`<i class="ph ph-x-circle"></i> ${data.message || 'Invalid or expired promo code'}`);
      return;
    }
    appliedCoupon = {
      code: data.code,
      type: data.type || 'flat',
      value: data.value !== undefined ? Number(data.value) : Number(data.discount || 0),
      min: Number(data.min || 0),
      discount: Number(data.discount || 0),
    };
    showToast(`<i class="ph ph-check-circle"></i> ${data.code} applied! You save ₹${data.discount}`);
    renderCart();
  } catch {
    showToast('Could not validate promo code');
  }
}

function removeCoupon() {
  appliedCoupon = null;
  showToast('Promo code removed');
  renderCart();
}

async function loadActiveCouponBanner() {
  try {
    const res = await fetch(`${API_BASE}/coupons`);
    const data = await res.json();
    const active = (data.coupons || []).filter(c => c.active);
    if (!active.length) return;
    const c = active[0];
    const label = c.type === 'percent' ? `${c.discount}% Off` : `₹${c.discount} Off`;
    const ann = document.getElementById('announcementBar');
    if (ann) {
      ann.innerHTML = `<span><i class="ph ph-sparkle"></i> Use code <strong>${safeSanitize(c.code)}</strong> for ${label}${c.min ? ` (min ₹${c.min})` : ''} · Free Delivery on Orders ₹${FREE_DELIVERY_THRESHOLD}+</span>`;
    }
    const banner = document.getElementById('ctaBanner');
    if (banner) {
      banner.innerHTML = `
        <h2>Ready to Order? Get ${label} Your Next Order!</h2>
        <p>Use code <strong style="color:var(--orange-light)">${c.code}</strong> at checkout${c.min ? ` (min ₹${c.min})` : ''}.</p>
        <button class="btn-primary" onclick="navigate('shop')">Order Now <i class="ph ph-shopping-cart"></i></button>`;
    }
    document.querySelectorAll('.offer-tag').forEach(el => {
      el.innerHTML = `🏷️ Use <strong>${c.code}</strong> for ${label} your order!`;
    });
  } catch {}
}

// ============================================================
// CHECKOUT
// ============================================================
function getSavedAddresses() {
  try { return JSON.parse(localStorage.getItem('swamy_saved_addresses') || '[]'); }
  catch { return []; }
}

function saveAddressToLocal(addr) {
  try {
    const list = getSavedAddresses();
    const exists = list.some(a => a.line1 === addr.line1 && a.pincode === addr.pincode);
    if (!exists) {
      list.unshift(addr);
      localStorage.setItem('swamy_saved_addresses', JSON.stringify(list.slice(0, 5)));
    }
  } catch {}
}

function applySavedAddress(idx) {
  const addr = getAllSavedAddresses()[idx];
  if (!addr) return;
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
  const fName = addr.firstName || (addr.name ? addr.name.split(' ')[0] : '');
  const lName = addr.lastName || (addr.name ? addr.name.split(' ').slice(1).join(' ') : '');
  const line1 = addr.line1 || [addr.house, addr.street].filter(Boolean).join(', ');
  const line2 = addr.line2 || [addr.area, addr.landmark].filter(Boolean).join(', ');
  setVal('ch-fname', fName);
  setVal('ch-lname', lName);
  setVal('ch-phone', addr.phone);
  setVal('ch-email', addr.email || authUser?.email || '');
  setVal('ch-addr1', line1);
  setVal('ch-addr2', line2);
  setVal('ch-city', addr.city);
  setVal('ch-pin', addr.pincode);
  setVal('ch-state', addr.state || 'Tamil Nadu');
  if (addr.pincode && /^\d{6}$/.test(addr.pincode)) {
    checkCheckoutPincodeServiceability(addr.pincode);
  }
  showToast('Saved address filled!');
}

function renderCheckout() {
  if (cart.length === 0) { navigate('shop'); return; }
  // Wake Render backend & MongoDB pool while customer reviews address/summary
  warmBackendForCheckout();
  const { subtotal, delivery, discount, couponEligible, couponMinRequired, total } = getCartTotals();
  const savedAddrs = getAllSavedAddresses();
  const sel = getSelectedDeliveryAddress();
  const defFirstName = sel?.name ? sel.name.split(' ')[0] : (authUser?.name?.split(' ')[0] || '');
  const defLastName  = sel?.name ? sel.name.split(' ').slice(1).join(' ') : (authUser?.name?.split(' ').slice(1).join(' ') || '');
  const defPhone     = sel?.phone || authUser?.phone || '';
  const defEmail     = sel?.email || authUser?.email || '';
  const defLine1     = sel?.line1 || [sel?.house, sel?.street].filter(Boolean).join(', ') || '';
  const defLine2     = sel?.line2 || [sel?.area, sel?.landmark].filter(Boolean).join(', ') || '';
  const defCity      = sel?.city || '';
  const defPin       = sel?.pincode || '';
  const defState     = sel?.state || 'Tamil Nadu';

  document.getElementById('checkoutLayout').innerHTML = `
    <div>
      <div class="form-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:1rem;padding-bottom:0.75rem;border-bottom:1px solid var(--cream2)">
          <h3 style="margin:0;padding:0;border:none">Delivery Address</h3>
          <button type="button" class="btn-outline btn-sm" onclick="openLocationModal('manual')"><i class="ph ph-map-pin"></i> Pick on Map / GPS</button>
        </div>
        ${savedAddrs.length ? `
          <div style="margin-bottom:1rem">
            <label style="font-size:0.78rem;font-weight:700;color:var(--text2);display:block;margin-bottom:6px">Saved Addresses</label>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              ${savedAddrs.map((a, i) => `<button type="button" class="btn-outline btn-sm" onclick="applySavedAddress(${i})">${safeSanitize(a.name || a.firstName || 'Saved')} · ${safeSanitize(a.pincode || '')}</button>`).join('')}
            </div>
          </div>` : ''}
        <div class="form-row">
          <div class="form-group"><label>First Name *</label><input type="text" id="ch-fname" placeholder="Ramu" value="${safeSanitize(defFirstName)}"/></div>
          <div class="form-group"><label>Last Name</label><input type="text" id="ch-lname" placeholder="Swamy" value="${safeSanitize(defLastName)}"/></div>
        </div>
        <div class="form-group"><label>Phone *</label><input type="tel" id="ch-phone" placeholder="9876543210" maxlength="10" inputmode="numeric" value="${safeSanitize(defPhone)}"/></div>
        <div class="form-group"><label for="ch-email">Email Address (Optional)</label><input type="email" id="ch-email" placeholder="you@email.com (optional)" value="${safeSanitize(defEmail)}" autocomplete="email"/></div>
        <div class="form-group"><label>Address Line 1 *</label><input type="text" id="ch-addr1" placeholder="House/Flat no., Street name" value="${safeSanitize(defLine1)}"/></div>
        <div class="form-group"><label>Address Line 2</label><input type="text" id="ch-addr2" placeholder="Area, Landmark (optional)" value="${safeSanitize(defLine2)}"/></div>
        <div class="form-row">
          <div class="form-group"><label>City *</label><input type="text" id="ch-city" placeholder="Chennai" value="${safeSanitize(defCity)}"/></div>
          <div class="form-group"><label>Pincode *</label><input type="text" id="ch-pin" placeholder="600001" maxlength="6" inputmode="numeric" value="${safeSanitize(defPin)}" oninput="checkCheckoutPincodeServiceability(this.value)"/></div>
        </div>
        <div id="checkoutPinServiceStatus" class="loc-pin-service-status" style="display:none"></div>
        <div class="form-group"><label>State</label>
          <select id="ch-state">
            ${['Tamil Nadu','Kerala','Karnataka','Andhra Pradesh','Telangana','Puducherry','Maharashtra','Delhi','Gujarat','West Bengal','Rajasthan','Uttar Pradesh','Other'].map(st => `<option ${defState === st ? 'selected' : ''}>${st}</option>`).join('')}
          </select>
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:0.85rem;color:var(--text2);cursor:pointer">
          <input type="checkbox" id="ch-save-addr" checked style="accent-color:var(--color-cta)"/> Save address for faster checkout
        </label>
      </div>

      <div class="form-card">
        <h3>Payment Method</h3>
        <div class="payment-options">
          <div class="payment-option selected" style="cursor:default">
            <input type="radio" name="pay" value="online" checked readonly/>
            <div class="payment-icon"><i class="ph ph-credit-card"></i></div>
            <div>
              <div class="payment-label">UPI / Cards / NetBanking (Razorpay)</div>
              <div class="payment-sub">100% secure online payment · Instant order confirmation</div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div class="cart-summary checkout-summary-card" style="position:sticky;top:80px">
      <h3 style="font-size:1rem;font-weight:700;color:var(--brown);margin-bottom:1.2rem;padding-bottom:0.8rem;border-bottom:1px solid var(--cream2)">Order Summary</h3>
      ${cart.map(c => {
        const p = findProduct(c.id);
        if (!p) return '';
        return `<div style="display:flex;gap:10px;align-items:center;margin-bottom:0.8rem">
          <div style="width:40px;height:40px;border-radius:8px;overflow:hidden;flex-shrink:0;background:var(--cream2)">
            ${p.image ? `<img src="${resolveMediaUrl(p.image)}" alt="${productImgAlt(p)}" loading="lazy" onerror="handleImgFallback(this)" style="width:100%;height:100%;object-fit:cover"/>` : '<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:1.2rem"><i class="ph ph-popcorn"></i></div>'}
          </div>
          <div style="flex:1;min-width:0"><div style="font-size:0.88rem;font-weight:600;color:var(--brown);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${safeSanitize(p.name)}</div><div style="font-size:0.75rem;color:var(--text2)">${c.weight >= 1000 ? (c.weight/1000)+'kg' : (c.weight||250)+'g'} × ${c.qty}</div></div>
          <div style="font-weight:600;color:var(--brown);font-size:0.9rem;flex-shrink:0">₹${(c.price||p.price)*c.qty}</div>
        </div>`;
      }).join('')}
      <div style="border-top:1px solid var(--cream2);padding-top:0.8rem;margin-top:0.5rem">
        <div class="summary-row"><span>Subtotal</span><span>₹${subtotal}</span></div>
        ${discount > 0 ? `<div class="summary-row" style="color:green;font-weight:600"><span>Discount (${safeSanitize(appliedCoupon.code)})</span><span>−₹${discount}</span></div>` : ''}
        ${appliedCoupon && !couponEligible && couponMinRequired > 0 ? `<div style="font-size:0.75rem;color:#B45309;margin:-2px 0 6px">Coupon <strong>${safeSanitize(appliedCoupon.code)}</strong> requires min order ₹${couponMinRequired} (not applied).</div>` : ''}
        <div class="summary-row"><span>Delivery</span><span>${delivery===0?'<span style="color:green;font-weight:600">FREE</span>':'₹'+delivery}</span></div>
        <div style="font-size:0.76rem;color:${delivery===0?'var(--color-success)':'var(--text2)'};margin:-4px 0 8px">
          ${delivery === 0 ? `FREE delivery unlocked (orders ₹${FREE_DELIVERY_THRESHOLD}+)` : `₹${DELIVERY_CHARGE} delivery below ₹${FREE_DELIVERY_THRESHOLD} · Add ₹${FREE_DELIVERY_THRESHOLD - subtotal} more for FREE delivery`}
        </div>
        <div class="summary-row total"><span>Total to Pay</span><span>₹${total}</span></div>
      </div>
      <div id="checkoutProgressBox" class="checkout-progress-box" role="status" aria-live="polite" style="display:none"></div>
      <div id="checkoutErrorBox" class="checkout-error-box" role="alert" aria-live="assertive" style="display:none"></div>
      <button type="button" class="btn-primary checkout-pay-btn" id="placeOrderBtn" onclick="placeOrder()">Pay ₹${total}</button>
      
      <div style="margin-top:1.5rem;display:flex;flex-direction:column;gap:12px">
        <div style="display:flex;align-items:center;gap:10px;font-size:0.85rem;color:var(--text2)">
          <i class="ph ph-shield-check" style="font-size:1.4rem;color:var(--green)"></i>
          <span><strong>Secure Checkout</strong><br>SSL Encrypted Payment</span>
        </div>
        <div style="display:flex;align-items:center;gap:10px;font-size:0.85rem;color:var(--text2)">
          <i class="ph ph-truck" style="font-size:1.4rem;color:var(--orange)"></i>
          <span><strong>Fast Delivery</strong><br>Pan India Shipping</span>
        </div>
        <div style="display:flex;align-items:center;gap:10px;font-size:0.85rem;color:var(--text2)">
          <i class="ph ph-plant" style="font-size:1.4rem;color:var(--brown)"></i>
          <span><strong>FSSAI Certified</strong><br>100% Quality Assured</span>
        </div>
      </div>
    </div>`;
  if (defPin && /^\d{6}$/.test(defPin)) {
    checkCheckoutPincodeServiceability(defPin);
  }
}

let _checkoutInFlight = false;
let _checkoutRetryCount = 0;
let _checkoutProgressTimers = [];

function clearCheckoutProgressTimers() {
  while (_checkoutProgressTimers.length) clearTimeout(_checkoutProgressTimers.pop());
}

function setCheckoutProgress(msg) {
  const box = document.getElementById('checkoutProgressBox');
  if (!box) return;
  if (!msg) {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }
  box.style.display = 'flex';
  box.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>${safeSanitize(msg)}</span>`;
}

function showCheckoutError(msg, showReconcile = false) {
  setCheckoutProgress('');
  const box = document.getElementById('checkoutErrorBox');
  if (!box) return;
  if (!msg) {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }
  box.style.display = 'block';
  box.innerHTML = `
    <div class="checkout-error-msg"><i class="ph ph-warning-circle" aria-hidden="true"></i><span>${safeSanitize(msg)}</span></div>
    <div class="checkout-error-actions">
      ${showReconcile
        ? `<button type="button" class="btn-outline checkout-retry-btn" onclick="reconcileAndCompleteCheckout(true)">Verify &amp; Check Payment Status</button>`
        : `<button type="button" class="btn-outline checkout-retry-btn" onclick="placeOrder(true)">Retry Payment</button>`}
    </div>`;
  try { box.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch {}
}

function finalizeConfirmedOrder(placedOrder) {
  clearCheckoutProgressTimers();
  setCheckoutProgress('');
  showCheckoutError('');
  const savedId = placedOrder.id || placedOrder.orderId || '';
  if (savedId) {
    localStorage.setItem('swamy_last_order', String(savedId));
    localStorage.setItem('swamy_last_order_data', JSON.stringify(placedOrder));
    addToLocalOrderHistory(placedOrder);
  }
  localStorage.removeItem('swamy_pending_checkout');
  _checkoutRetryCount = 0;
  cart = [];
  appliedCoupon = null;
  saveCart();
  _checkoutInFlight = false;
  navigate('order-success');
  setTimeout(() => renderOrderSuccess(placedOrder), 100);
}

async function fetchExistingAttemptStatus(idempotencyKey, sessionId = null) {
  const params = new URLSearchParams();
  if (idempotencyKey) params.set('idempotencyKey', idempotencyKey);
  else if (sessionId) params.set('sessionId', sessionId);
  else return null;
  try {
    const res = await apiFetch('/payments/session-status?' + params.toString(), {
      method: 'GET',
      timeoutMs: 25000,
    });
    return res && res.success ? res : null;
  } catch {
    return null;
  }
}

async function reconcileAndCompleteCheckout(interactive = false) {
  let pending = null;
  try { pending = JSON.parse(localStorage.getItem('swamy_pending_checkout') || 'null'); } catch {}
  const idem = pending?.idempotencyKey || localStorage.getItem('swamy_checkout_idem');
  if (!pending?.sessionId && !pending?.razorpayOrderId && !idem) return false;

  if (interactive) {
    showCheckoutError('');
    setCheckoutProgress('Checking your payment status with server...');
  }
  try {
    // 1. Fast DB-only check first (avoids unnecessary Razorpay API calls when already confirmed)
    const fast = await fetchExistingAttemptStatus(idem, pending?.sessionId);
    if (fast?.found && fast.alreadyConfirmed && fast.order) {
      showToast('Payment verified! Completing your order...');
      finalizeConfirmedOrder(fast.order);
      return true;
    }

    // 2. Only call full Razorpay reconciliation when a payment modal was actually opened or interactive verify was requested
    if (!interactive && !pending?.modalOpened) {
      return false;
    }

    const rec = await apiFetch('/payments/reconcile-session', {
      method: 'POST',
      timeoutMs: 30000,
      body: JSON.stringify({
        sessionId: pending?.sessionId || fast?.sessionId,
        razorpayOrderId: pending?.razorpayOrderId || fast?.razorpayOrderId,
        idempotencyKey: idem
      })
    });
    if (rec.success && rec.alreadyConfirmed && rec.order) {
      showToast('Payment verified! Completing your order...');
      finalizeConfirmedOrder(rec.order);
      return true;
    }
    if (interactive) {
      showCheckoutError('No completed payment found yet for this attempt. Your cart is safe — you can retry payment below.', false);
    }
  } catch (err) {
    if (interactive) {
      showCheckoutError(err.message || 'Could not reach payment server to check status. Please try again.', true);
    }
  }
  return false;
}

async function placeOrder(isRetry = false) {
  if (_checkoutInFlight) return;
  showCheckoutError('');
  const addr = {
    firstName: document.getElementById('ch-fname')?.value.trim(),
    lastName:  document.getElementById('ch-lname')?.value.trim(),
    phone:     document.getElementById('ch-phone')?.value.replace(/\D/g, '').slice(-10),
    email:     (document.getElementById('ch-email')?.value || '').trim(),
    line1:     document.getElementById('ch-addr1')?.value.trim(),
    line2:     document.getElementById('ch-addr2')?.value.trim(),
    city:      document.getElementById('ch-city')?.value.trim(),
    pincode:   document.getElementById('ch-pin')?.value.trim(),
    state:     document.getElementById('ch-state')?.value,
  };
  if (!addr.firstName)                              { showToast('Please enter your first name'); document.getElementById('ch-fname')?.focus(); return; }
  if (!addr.phone || !/^\d{10}$/.test(addr.phone))  { showToast('Please enter a valid 10-digit phone'); document.getElementById('ch-phone')?.focus(); return; }
  if (addr.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr.email)) { showToast('Please enter a valid email address'); document.getElementById('ch-email')?.focus(); return; }
  if (!addr.line1)                                  { showToast('Please enter your delivery address'); document.getElementById('ch-addr1')?.focus(); return; }
  if (!addr.city)                                   { showToast('Please enter your city'); document.getElementById('ch-city')?.focus(); return; }
  if (!addr.pincode || !/^\d{6}$/.test(addr.pincode)) { showToast('Please enter a valid 6-digit pincode'); document.getElementById('ch-pin')?.focus(); return; }
  if (document.getElementById('ch-save-addr')?.checked) saveAddressToLocal(addr);
  const { total } = getCartTotals();
  await openRazorpay(total, addr, Boolean(isRetry));
}

async function openRazorpay(amount, addr, isRetry = false) {
  if (_checkoutInFlight) return;
  _checkoutInFlight = true;
  if (isRetry) _checkoutRetryCount += 1;

  const btn = document.getElementById('placeOrderBtn');
  const setBtnLoading = (label) => {
    if (btn) { btn.disabled = true; btn.innerHTML = `<span class="spinner"></span> ${safeSanitize(label)}`; }
  };
  const resetBtn = (labelAmount) => {
    clearCheckoutProgressTimers();
    setCheckoutProgress('');
    _checkoutInFlight = false;
    if (btn) { btn.disabled = false; btn.textContent = 'Pay ₹' + labelAmount; }
  };

  setBtnLoading('Preparing Payment...');
  setCheckoutProgress('Connecting securely to Swamy Bakery checkout...');

  // Live staged progress messages during slow mobile networks or Render cold starts
  clearCheckoutProgressTimers();
  _checkoutProgressTimers.push(setTimeout(() => {
    if (_checkoutInFlight) {
      setBtnLoading('Waking Server...');
      setCheckoutProgress('Server is waking up — please wait a few seconds. Your cart is safe.');
    }
  }, 4000));
  _checkoutProgressTimers.push(setTimeout(() => {
    if (_checkoutInFlight) {
      setBtnLoading('Still Connecting...');
      setCheckoutProgress('Preparing your Razorpay payment session on a slow connection — almost ready...');
    }
  }, 12000));

  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new Error('You appear to be offline. Please reconnect to the internet and tap Retry.');
    }

    const { total } = getCartTotals();
    if (typeof Razorpay === 'undefined') {
      throw new Error('Payment gateway script is still loading. Please wait a moment and tap Retry.');
    }

    // 1. Check any previously opened/interrupted payment session BEFORE creating a new order
    let pending = null;
    try { pending = JSON.parse(localStorage.getItem('swamy_pending_checkout') || 'null'); } catch {}
    if (pending?.modalOpened) {
      if (await reconcileAndCompleteCheckout(false)) return;
    }

    const idempotencyKey = getCheckoutIdempotencyKey();
    let res = null;

    // 2. If this is a retry after a timeout/network error, inspect whether the backend ALREADY created the attempt
    if (isRetry || pending?.timedOutBeforeOpen) {
      const existing = await fetchExistingAttemptStatus(idempotencyKey, pending?.sessionId);
      if (existing?.found) {
        if (existing.alreadyConfirmed && existing.order) {
          finalizeConfirmedOrder(existing.order);
          return;
        }
        if (existing.status === 'processing') {
          if (await reconcileAndCompleteCheckout(false)) return;
          throw new Error('Your previous payment is still being verified. Please tap "Verify & Check Payment Status".');
        }
        if (existing.status === 'created' && Number(existing.amount) === Number(total) && existing.razorpayOrderId) {
          res = {
            success: true,
            idempotentReplay: true,
            sessionId: existing.sessionId,
            razorpayOrderId: existing.razorpayOrderId,
            amount: existing.amount,
            razorpayKeyId: existing.razorpayKeyId,
            razorpayMode: existing.razorpayMode,
          };
        }
      }
    }

    // 3. Create (or idempotently replay) the Razorpay PaymentSession on the backend (38s cold-start-safe timeout)
    if (!res) {
      const { couponEligible } = getCartTotals();
      const orderData = {
        items: cart.map(c => ({ id: c.id, qty: c.qty, weight: c.weight })),
        address: addr,
        deliverySlot: selectedSlot,
        couponCode: (appliedCoupon && couponEligible) ? appliedCoupon.code : null,
        idempotencyKey
      };

      res = await apiFetch('/payments/create-order', {
        method: 'POST',
        timeoutMs: 38000,
        headers: isRetry ? { 'X-Checkout-Retry': 'true' } : {},
        body: JSON.stringify({ orderData })
      });
    }

    if (!res || !res.success || !res.razorpayOrderId) {
      throw new Error(res?.message || 'Failed to create payment order. Please tap Retry.');
    }

    clearCheckoutProgressTimers();
    setCheckoutProgress('Opening Razorpay Checkout...');
    setBtnLoading('Opening Razorpay...');

    localStorage.setItem('swamy_pending_checkout', JSON.stringify({
      sessionId: res.sessionId,
      razorpayOrderId: res.razorpayOrderId,
      idempotencyKey,
      total: res.amount || total,
      modalOpened: true,
      timedOutBeforeOpen: false,
    }));

    const options = {
      key: res.razorpayKeyId || RAZORPAY_KEY,
      amount: Math.round((res.amount || total) * 100),
      currency: 'INR',
      name: 'Swamy Bakery',
      description: 'Fresh Snacks Order',
      order_id: res.razorpayOrderId,
      handler: async (response) => {
        setBtnLoading('Confirming Order...');
        setCheckoutProgress('Payment received! Verifying and confirming your order...');
        showToast('Payment received! Verifying order...');
        try {
          const verifyRes = await apiFetch('/orders', {
            method: 'POST',
            timeoutMs: 38000,
            body: JSON.stringify({
              payment: {
                method: 'online',
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_order_id: response.razorpay_order_id,
                razorpay_signature: response.razorpay_signature
              },
              sessionId: res.sessionId
            })
          });
          if (!verifyRes.success || !verifyRes.order) {
            throw new Error(verifyRes.message || 'Order verification failed');
          }
          finalizeConfirmedOrder(verifyRes.order);
        } catch (vErr) {
          // If network dropped or timed out after payment succeeded, check DB + Razorpay reconciliation automatically
          setCheckoutProgress('Connection interrupted — verifying your completed payment automatically...');
          if (await reconcileAndCompleteCheckout(false)) return;
          showCheckoutError('Payment was received, but we could not confirm the connection yet. Tap below to verify without paying again.', true);
          showToast('Verification paused: ' + vErr.message);
          resetBtn(total);
        }
      },
      prefill: {
        name: `${addr.firstName} ${addr.lastName || ''}`.trim(),
        contact: addr.phone,
        ...(addr.email ? { email: addr.email } : {}),
      },
      theme: { color: '#D9480F' },
      modal: {
        ondismiss: () => {
          // Keep session reference so a captured payment can still reconcile, but clear modalOpened if dismissed cleanly
          try {
            const p = JSON.parse(localStorage.getItem('swamy_pending_checkout') || 'null');
            if (p) { p.modalOpened = false; localStorage.setItem('swamy_pending_checkout', JSON.stringify(p)); }
          } catch {}
          showToast('Payment cancelled. Your cart is safe.');
          resetBtn(total);
        }
      },
    };
    const rzp = new Razorpay(options);
    rzp.on('payment.failed', (resp) => {
      const reason = resp?.error?.description || resp?.error?.reason || 'Payment failed. Please try again.';
      showCheckoutError('Payment failed: ' + reason, false);
      showToast('Payment Failed: ' + reason);
      resetBtn(total);
    });
    setCheckoutProgress('');
    rzp.open();
  } catch (err) {
    if (err.isTimeout || err.isNetworkError) {
      try {
        const cur = JSON.parse(localStorage.getItem('swamy_pending_checkout') || '{}');
        localStorage.setItem('swamy_pending_checkout', JSON.stringify({
          ...cur,
          idempotencyKey: getCheckoutIdempotencyKey(),
          timedOutBeforeOpen: true,
        }));
      } catch {}
    }
    if (err.status === 409 && await reconcileAndCompleteCheckout(false)) return;
    const needsVerifyBtn = Boolean(err.status === 409 || /still being verified/i.test(String(err.message || '')));
    showCheckoutError(err.message || 'Could not initialize payment. Your cart is safe — tap Retry.', needsVerifyBtn);
    showToast('Payment Notice: ' + (err.message || 'Please tap Retry'));
    resetBtn(amount);
  }
}

function clearLocalOrderCache() {
  try {
    localStorage.removeItem('swamy_order_history');
    localStorage.removeItem('swamy_last_order');
    localStorage.removeItem('swamy_last_order_data');
    localStorage.removeItem('swamy_pending_checkout');
    localStorage.removeItem('swamy_checkout_idem');
  } catch {}
}

function pruneLocalOrderById(orderId) {
  if (!orderId) return;
  try {
    const idStr = String(orderId);
    const history = getLocalOrderHistory().filter(o => String(o.id || o.orderId) !== idStr);
    if (history.length > 0) localStorage.setItem('swamy_order_history', JSON.stringify(history));
    else localStorage.removeItem('swamy_order_history');
    if (localStorage.getItem('swamy_last_order') === idStr) localStorage.removeItem('swamy_last_order');
    const lastData = JSON.parse(localStorage.getItem('swamy_last_order_data') || 'null');
    if (lastData && String(lastData.id || lastData.orderId) === idStr) {
      localStorage.removeItem('swamy_last_order_data');
    }
  } catch {}
}

function addToLocalOrderHistory(order) {
  try {
    let history = JSON.parse(localStorage.getItem('swamy_order_history') || '[]');
    const id = order.id || order.orderId || '';
    if (id && !history.find(o => (o.id || o.orderId) === id)) {
      history.unshift(order);
      if (history.length > 50) history = history.slice(0, 50);
      localStorage.setItem('swamy_order_history', JSON.stringify(history));
    }
  } catch {}
}

function getLocalOrderHistory() {
  try { return JSON.parse(localStorage.getItem('swamy_order_history') || '[]'); }
  catch { return []; }
}

// ============================================================
// MY ORDERS
// ============================================================
function renderOrderListSkeletons(listEl, count = 3) {
  if (!listEl) return;
  listEl.innerHTML = Array.from({ length: count }, () => `
    <div class="skeleton-row" aria-hidden="true">
      <div class="skeleton" style="width:54px;height:54px;border-radius:12px;flex-shrink:0"></div>
      <div style="flex:1;display:flex;flex-direction:column;gap:8px">
        <div class="skeleton skeleton-line" style="width:45%"></div>
        <div class="skeleton skeleton-line" style="width:75%"></div>
        <div class="skeleton skeleton-line" style="width:35%"></div>
      </div>
    </div>`).join('');
}

async function renderMyOrders() {
  showOrdersList();
  const listEl = document.getElementById('myOrdersList');
  renderOrderListSkeletons(listEl, 3);
  let orders = [];

  if (authToken) {
    // Authoritative server fetch — never display stale deleted orders from localStorage
    try {
      const data = await apiFetch('/orders/my-orders');
      if (data.success && Array.isArray(data.orders)) {
        orders = data.orders;
        if (orders.length === 0) {
          clearLocalOrderCache();
        } else {
          try {
            localStorage.setItem('swamy_order_history', JSON.stringify(orders.slice(0, 50)));
            const validIds = new Set(orders.map(o => String(o.id || o.orderId)));
            const lastId = localStorage.getItem('swamy_last_order');
            if (lastId && !validIds.has(String(lastId))) {
              localStorage.removeItem('swamy_last_order');
              localStorage.removeItem('swamy_last_order_data');
            }
          } catch {}
          renderOrderListHTML(listEl, orders);
        }
      }
    } catch (err) {
      if (err && err.status === 401) {
        authToken = null;
        authUser = null;
        localStorage.removeItem('swamy_token');
        localStorage.removeItem('swamy_user');
        clearLocalOrderCache();
        updateLoginUI();
      } else {
        renderApiErrorState(listEl, err.message || 'Could not load your orders.', 'renderMyOrders()');
        return;
      }
    }
  } else {
    // Guest session: validate cached guest orders against server and prune any deleted orders
    const cached = getLocalOrderHistory();
    if (cached.length > 0) {
      const verified = [];
      for (const o of cached.slice(0, 10)) {
        const oid = o.id || o.orderId;
        if (!oid) continue;
        let qs = '';
        if (o.address?.phone) qs = '?phone=' + encodeURIComponent(o.address.phone);
        else if (o.address?.email) qs = '?email=' + encodeURIComponent(o.address.email);
        try {
          const data = await apiFetch('/orders/' + encodeURIComponent(oid) + qs);
          if (data.success && data.order) verified.push(data.order);
        } catch (e) {
          if (e && (e.status === 404 || e.status === 403)) {
            pruneLocalOrderById(oid);
          } else {
            verified.push(o);
          }
        }
      }
      orders = verified;
      if (orders.length > 0) {
        try { localStorage.setItem('swamy_order_history', JSON.stringify(orders)); } catch {}
        renderOrderListHTML(listEl, orders);
      } else {
        clearLocalOrderCache();
      }
    }
  }

  if (orders.length === 0) {
    listEl.innerHTML = `<div class="empty-state"><div class="empty-icon"><i class="ph ph-package"></i></div><h3>No orders yet</h3><p>Your placed orders will appear here.</p><button class="btn-primary" onclick="navigate('shop')">Start Shopping →</button></div>`;
  }
}

function renderOrderListHTML(listEl, orders) {
  listEl.innerHTML = orders.map(o => {
    const orderId = o.id || o.orderId || '—';
    const firstItem = (o.items || [])[0];
    const itemNames = (o.items || []).map(i => i.name).join(', ') || 'Items';
    const thumb = firstItem?.image || '';
    const status = o.status || 'confirmed';
    const statusClass = 'status-' + status;
    const statusLabel = {pending:'Pending',confirmed:'Confirmed',preparing:'Preparing',packed:'Packed',out_for_delivery:'Out for Delivery',shipped:'Out for Delivery',delivered:'Delivered',cancelled:'Cancelled'}[status] || status;
    const dateStr = o.createdAt ? new Date(o.createdAt).toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'}) : 'Recent';
    return `
      <div class="order-row" onclick="openOrderDetail('${safeSanitize(orderId)}')">
        <div class="order-row-thumb">
          ${thumb ? `<img src="${resolveMediaUrl(thumb)}" alt="${safeSanitize(itemNames)}" loading="lazy" onerror="handleImgFallback(this)"/>` : '<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:1.5rem"><i class="ph ph-popcorn"></i></div>'}
        </div>
        <div class="order-row-info">
          <div class="order-row-id">Order #${safeSanitize(orderId)}</div>
          <div class="order-row-items">${safeSanitize(itemNames)}</div>
          <div class="order-row-date"><i class="ph ph-calendar"></i> ${dateStr} · ${(o.items||[]).length} item${(o.items||[]).length!==1?'s':''}${o.awbCode ? ` · AWB ${safeSanitize(o.awbCode)}` : ''}</div>
        </div>
        <div class="order-row-right">
          <div class="order-row-total">₹${o.total||0}</div>
          <span class="order-status-pill ${statusClass}">${safeSanitize(statusLabel)}</span>
          <div style="font-size:0.72rem;color:#C43E0C;font-weight:700;margin-top:4px">Track Order →</div>
        </div>
      </div>`;
  }).join('');
}

function showOrdersList() {
  document.getElementById('myOrdersList').style.display = 'block';
  document.getElementById('myOrdersDetail').style.display = 'none';
}

async function openOrderDetail(orderId) {
  document.getElementById('myOrdersList').style.display = 'none';
  const detailWrap = document.getElementById('myOrdersDetail');
  detailWrap.style.display = 'block';
  window.scrollTo(0, 0);
  const contentEl = document.getElementById('myOrdersDetailContent');
  renderOrderListSkeletons(contentEl, 2);
  const history = getLocalOrderHistory();
  const cachedMatch = history.find(o => String(o.id || o.orderId) === String(orderId)) || null;
  let order = null;
  let serverNotFound = false;
  try {
    let qs = '';
    if (!authToken && cachedMatch?.address?.phone) {
      qs = '?phone=' + encodeURIComponent(cachedMatch.address.phone);
    } else if (!authToken && cachedMatch?.address?.email) {
      qs = '?email=' + encodeURIComponent(cachedMatch.address.email);
    }
    const data = await apiFetch('/orders/' + orderId + qs);
    if (data.success) order = data.order;
  } catch (err) {
    if (err && (err.status === 404 || err.status === 403)) {
      serverNotFound = true;
      pruneLocalOrderById(orderId);
    }
  }
  if (!order && !serverNotFound) {
    order = cachedMatch;
    if (!order) {
      try {
        const cached = JSON.parse(localStorage.getItem('swamy_last_order_data') || 'null');
        if (cached && String(cached.id || cached.orderId) === String(orderId)) order = cached;
      } catch {}
    }
  }
  if (!order) { contentEl.innerHTML = `<div class="empty-state"><div class="empty-icon"><i class="ph ph-x-circle"></i></div><h3>Order not found</h3><p>Could not load order #${orderId}</p></div>`; return; }
  contentEl.innerHTML = renderOrderDetailHTML(order);
}

function resolveShipmentStepIndex(o) {
  const sr = String(o.shiprocketStatus || '').toUpperCase();
  if (sr.includes('DELIVERED')) return 4;
  if (sr.includes('OUT FOR DELIVERY')) return 3;
  if (sr.includes('SHIPPED') || sr.includes('IN TRANSIT') || sr.includes('PICKED UP') || sr.includes('DISPATCH')) return 2;

  const st = String(o.status || 'confirmed').toLowerCase();
  if (st === 'delivered') return 4;
  if (st === 'out_for_delivery') return 3;
  if (st === 'shipped' || o.awbCode) return 2;
  if (st === 'preparing' || st === 'packed') return 1;
  return 0;
}

function formatEstimatedDelivery(o) {
  if (o.status === 'delivered') return 'Delivered';
  if (o.status === 'cancelled') return 'Cancelled';
  if (o.estimatedDelivery) {
    const parsed = new Date(o.estimatedDelivery);
    if (!isNaN(parsed.getTime())) {
      return parsed.toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short' });
    }
    return safeSanitize(o.estimatedDelivery);
  }
  return o.awbCode ? 'Tracked via Courier' : 'Updated once shipped';
}

function renderOrderDetailHTML(o) {
  const orderId = o.id || o.orderId || '—';
  const isCancelled = String(o.status || '').toLowerCase() === 'cancelled';
  const steps = [
    { label: 'Order Confirmed',  icon: 'ph-check-circle', detail: 'Order received by Swamy Bakery' },
    { label: 'Processing',       icon: 'ph-chef-hat',     detail: 'Freshly prepared & packed in kitchen' },
    { label: 'Shipped',          icon: 'ph-package',      detail: o.courierName ? `Dispatched via ${safeSanitize(o.courierName)}` : 'Handed over to courier partner' },
    { label: 'Out for Delivery', icon: 'ph-truck',        detail: 'Courier is on the way to you' },
    { label: 'Delivered',        icon: 'ph-house',        detail: 'Delivered to your doorstep' },
  ];
  const currentIdx = resolveShipmentStepIndex(o);
  const est = formatEstimatedDelivery(o);

  return `
    <div style="background:var(--white);border-radius:var(--r-lg);padding:1.25rem;box-shadow:var(--shadow-sm);border:1px solid var(--color-border);margin-bottom:1rem;display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:0.8rem">
      <div><div style="font-size:0.7rem;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--color-cta)">Order ID</div><div style="font-size:1.05rem;font-weight:700;color:var(--brown);font-family:'Playfair Display',serif">#${safeSanitize(orderId)}</div></div>
      <div><div style="font-size:0.7rem;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--color-cta)">Total</div><div style="font-size:1.05rem;font-weight:700;color:var(--brown)">₹${o.total||0}</div></div>
      <div><div style="font-size:0.7rem;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--color-cta)">Payment</div><div style="font-size:0.9rem;font-weight:600;color:var(--brown)">${safeSanitize((o.payment?.method||'online').toUpperCase())}</div></div>
      <div><div style="font-size:0.7rem;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--color-cta)">Delivery Status</div><div style="font-size:0.85rem;font-weight:600;color:var(--brown)">${est}</div></div>
    </div>
    <div style="background:var(--white);border-radius:var(--r-lg);padding:1.35rem;box-shadow:var(--shadow-sm);border:1px solid var(--color-border);margin-bottom:1rem">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:1rem">
        <div style="font-size:0.74rem;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--color-cta)">Shipment Timeline</div>
        ${o.awbCode ? `<span style="font-size:0.75rem;font-weight:600;background:var(--color-surface);padding:3px 10px;border-radius:999px;color:var(--color-primary)">AWB: ${safeSanitize(o.awbCode)}</span>` : ''}
      </div>
      ${isCancelled ? `<div style="padding:1rem;background:rgba(201,42,42,0.1);color:#C92A2A;border-radius:var(--r);font-weight:700;text-align:center">This order has been cancelled.</div>` : `
      <div class="shipment-timeline">
        ${steps.map((st, i) => {
          const stateClass = i < currentIdx ? 'done' : (i === currentIdx ? 'current' : 'pending');
          return `
            <div class="timeline-step ${stateClass}">
              <div class="timeline-track">
                <div class="timeline-dot"><i class="ph ${st.icon}"></i></div>
                <div class="timeline-line"></div>
              </div>
              <div class="timeline-body">
                <div class="timeline-title">${st.label}</div>
                <div class="timeline-meta">${i === currentIdx && o.shiprocketStatus ? safeSanitize(o.shiprocketStatus) : st.detail}</div>
              </div>
            </div>`;
        }).join('')}
      </div>`}
    </div>
    <div class="order-details-grid">
      <div style="background:var(--white);border-radius:var(--r-lg);padding:1.3rem;box-shadow:var(--shadow-sm);border:1px solid var(--color-border)">
        <div style="font-size:0.72rem;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--color-cta);margin-bottom:0.9rem">Items Ordered</div>
        ${(o.items||[]).map(i=>`<div style="display:flex;align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid var(--cream2)"><div style="width:40px;height:40px;border-radius:8px;background:var(--cream2);overflow:hidden;flex-shrink:0">${i.image?`<img src="${i.image}" loading="lazy" style="width:100%;height:100%;object-fit:cover" onerror="this.parentElement.innerHTML='<i class=\\'ph ph-popcorn\\'></i>'"/>`:'<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:1rem"><i class="ph ph-popcorn"></i></div>'}</div><div style="flex:1;min-width:0"><div style="font-size:0.85rem;font-weight:600;color:var(--brown);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${safeSanitize(i.name)}</div><div style="font-size:0.72rem;color:var(--text2)">${safeSanitize(i.weight||'')} × ${i.qty||1}</div></div><div style="font-weight:700;color:var(--brown);font-size:0.85rem;flex-shrink:0">₹${(i.price||0)*(i.qty||1)}</div></div>`).join('')}
        <div style="display:flex;justify-content:space-between;font-size:0.82rem;color:var(--text2);margin-top:0.6rem"><span>Delivery</span><span style="color:${(o.deliveryCharge||0)===0?'var(--color-success)':'inherit'}">${(o.deliveryCharge||0)===0?'FREE':'₹'+(o.deliveryCharge)}</span></div>
        <div style="display:flex;justify-content:space-between;font-weight:700;color:var(--brown);margin-top:4px;padding-top:6px;border-top:1px solid var(--cream2)"><span>Total</span><span>₹${o.total||0}</span></div>
      </div>
      <div style="background:var(--white);border-radius:var(--r-lg);padding:1.3rem;box-shadow:var(--shadow-sm);border:1px solid var(--color-border)">
        <div style="font-size:0.72rem;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--color-cta);margin-bottom:0.9rem">Delivery Address</div>
        ${o.address?`<div style="font-weight:600;color:var(--brown);margin-bottom:6px">${safeSanitize(o.address.firstName||'')} ${safeSanitize(o.address.lastName||'')}</div><div style="font-size:0.85rem;color:var(--text2);line-height:1.8">${safeSanitize(o.address.line1||'')}${o.address.line2?'<br>'+safeSanitize(o.address.line2):''}<br>${safeSanitize(o.address.city||'')}, ${safeSanitize(o.address.state||'')} – ${safeSanitize(o.address.pincode||'')}<br><i class="ph ph-phone"></i> ${safeSanitize(o.address.phone||'')}</div>`:'<p style="color:var(--text2);font-size:0.85rem">Address not available</p>'}
      </div>
    </div>
    <div style="text-align:center;padding-bottom:1.5rem"><button class="btn-primary" onclick="navigate('shop')" style="font-size:0.88rem">Continue Shopping →</button></div>`;
}

// ============================================================
// ORDER SUCCESS
// ============================================================
function renderOrderSuccess(order) {
  const orderId = order.id || order.orderId || '—';
  const idEl = document.getElementById('successOrderId');
  if (idEl) idEl.textContent = 'Order #' + orderId;
  const est = formatEstimatedDelivery(order);
  const statusSteps = ['confirmed','preparing','packed','out_for_delivery','delivered'];
  const stepEmojis  = ['<i class="ph ph-check-circle"></i>','<i class="ph ph-chef-hat"></i>','<i class="ph ph-package"></i>','<i class="ph ph-truck"></i>','<i class="ph ph-house"></i>'];
  const stepLabels  = ['Order Confirmed','Processing','Shipped','Out for Delivery','Delivered'];
  const currentIdx  = resolveShipmentStepIndex(order);
  const body = document.getElementById('orderSuccessBody');
  if (!body) return;
  body.innerHTML = `
    <div style="background:var(--white);border-radius:var(--radius-lg);padding:1.5rem;box-shadow:var(--shadow);margin-bottom:1.2rem">
      <div style="font-size:0.72rem;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;color:var(--orange);margin-bottom:1rem">Order Status</div>
      <div style="display:flex;justify-content:space-between;align-items:flex-end;gap:4px">
        ${statusSteps.map((s,i) => `
          <div style="flex:1;text-align:center">
            <div style="width:36px;height:36px;border-radius:50%;margin:0 auto 6px;display:flex;align-items:center;justify-content:center;font-size:1.1rem;background:${i<=currentIdx?'var(--orange)':'var(--cream2)'};color:${i<=currentIdx?'white':'var(--text2)'}">${i<=currentIdx?stepEmojis[i]:'○'}</div>
            <div style="font-size:0.62rem;color:${i===currentIdx?'var(--orange)':i<currentIdx?'var(--brown)':'var(--text2)'};font-weight:${i<=currentIdx?'600':'400'};line-height:1.3">${stepLabels[i]}</div>
          </div>
          ${i<4?`<div style="flex:0 0 16px;height:2px;background:${i<currentIdx?'var(--orange)':'var(--cream2)'};margin-bottom:22px"></div>`:''}
        `).join('')}
      </div>
    </div>
    <div class="order-details-grid">
      <div style="background:var(--white);border-radius:var(--radius-lg);padding:1.5rem;box-shadow:var(--shadow)">
        <div style="font-size:0.72rem;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;color:var(--orange);margin-bottom:1rem">Items Ordered</div>
        ${(order.items||[]).map(i => `<div style="display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--cream2)"><div style="width:42px;height:42px;border-radius:8px;background:var(--cream2);overflow:hidden;flex-shrink:0">${i.image?`<img src="${i.image}" loading="lazy" style="width:100%;height:100%;object-fit:cover"/>`:'<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:1.3rem"><i class="ph ph-popcorn"></i></div>'}</div><div style="flex:1;min-width:0"><div style="font-size:0.88rem;font-weight:600;color:var(--brown);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${i.name}</div><div style="font-size:0.75rem;color:var(--text2)">${i.weight||''} × ${i.qty}</div></div><div style="font-weight:700;color:var(--brown);font-size:0.9rem;flex-shrink:0">₹${i.price*i.qty}</div></div>`).join('')}
        <div style="display:flex;justify-content:space-between;font-size:0.85rem;color:var(--text2);margin-top:0.6rem"><span>Delivery</span><span style="color:${(order.deliveryCharge||0)===0?'green':'inherit'}">${(order.deliveryCharge||0)===0?'FREE':'₹'+(order.deliveryCharge||0)}</span></div>
        <div style="display:flex;justify-content:space-between;font-size:1rem;font-weight:700;color:var(--brown);margin-top:0.6rem;padding-top:0.6rem;border-top:1px solid var(--cream2)"><span>Total Paid</span><span>₹${order.total||0}</span></div>
      </div>
      <div style="display:flex;flex-direction:column;gap:1.2rem">
        <div style="background:var(--white);border-radius:var(--radius-lg);padding:1.5rem;box-shadow:var(--shadow)">
          <div style="font-size:0.72rem;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;color:var(--orange);margin-bottom:1rem">Delivery Address</div>
          ${order.address ? `<div style="font-size:0.9rem;color:var(--brown);font-weight:600;margin-bottom:4px">${order.address.firstName||''} ${order.address.lastName||''}</div><div style="font-size:0.85rem;color:var(--text2);line-height:1.7;word-break:break-word;">${order.address.line1||''}${order.address.line2?', '+order.address.line2:''}<br>${order.address.city||''}, ${order.address.state||''} – ${order.address.pincode||''}<br><i class="ph ph-phone"></i> ${order.address.phone||''}</div>` : '<p style="color:var(--text2);font-size:0.85rem">Address not available</p>'}
        </div>
        <div style="background:var(--white);border-radius:var(--radius-lg);padding:1.5rem;box-shadow:var(--shadow)">
          <div style="font-size:0.72rem;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;color:var(--orange);margin-bottom:1rem">Order Info</div>
          <div style="font-size:0.85rem;color:var(--text2);line-height:2">
            <div><i class="ph ph-credit-card"></i> Payment: <strong style="color:var(--brown)">${(order.payment?.method||'online').toUpperCase()}</strong></div>
            <div><i class="ph ph-calendar"></i> Est. Delivery: <strong style="color:var(--brown)">${est}</strong></div>
          </div>
        </div>
      </div>
    </div>
    <div style="display:flex;gap:1rem;flex-wrap:wrap;justify-content:center;padding-bottom:2rem">
      <button class="btn-primary" onclick="navigate('myorders')"><i class="ph ph-package"></i> View My Orders</button>
      <button class="btn-outline" onclick="navigate('shop')">Continue Shopping</button>
    </div>`;
}

// ============================================================
// ACCOUNT PAGE
// ============================================================
let _accountSection = null;
let _accountHighlightTimer = null;

const ACCOUNT_SECTION_IDS = {
  profile: 'account-section-profile',
  addresses: 'account-section-addresses',
  notifications: 'notifPrefsPanel',
  support: 'account-section-support',
  privacy: 'privacySecurityPanel',
};

function scrollToAccountSection(sec) {
  const targetId = ACCOUNT_SECTION_IDS[sec];
  if (!targetId) return;
  const runScroll = () => {
    const panel = document.getElementById(targetId);
    if (!panel) return;
    const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    panel.scrollIntoView({
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
      block: 'start',
    });
    if (typeof panel.focus === 'function') {
      try {
        panel.focus({ preventScroll: true });
      } catch {
        panel.focus();
      }
    }
    panel.classList.remove('account-panel-highlight');
    void panel.offsetWidth; // restart CSS highlight animation cleanly on repeated taps
    panel.classList.add('account-panel-highlight');
    if (_accountHighlightTimer) clearTimeout(_accountHighlightTimer);
    _accountHighlightTimer = setTimeout(() => {
      panel.classList.remove('account-panel-highlight');
      _accountHighlightTimer = null;
    }, 1450);
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(runScroll));
  } else {
    setTimeout(runScroll, 0);
  }
}

function openAccountSection(sec) {
  if (!ACCOUNT_SECTION_IDS[sec]) return;
  const changed = _accountSection !== sec;
  _accountSection = sec;
  if (changed) {
    renderAccount();
  }
  scrollToAccountSection(sec);
}

function toggleAccountSection(sec) {
  openAccountSection(sec);
}

function bindAccountMenuEvents(el) {
  if (!el || el.dataset.accountEventsBound === 'true') return;
  el.dataset.accountEventsBound = 'true';
  el.addEventListener('click', (e) => {
    const card = e.target.closest('.account-menu-card');
    if (!card || !el.contains(card)) return;
    const section = card.dataset.accountSection;
    if (section) {
      openAccountSection(section);
      return;
    }
    const route = card.dataset.accountRoute;
    if (route) {
      navigate(route);
      return;
    }
    const action = card.dataset.accountAction;
    if (action === 'install') {
      handleInstallMenuClick();
    } else if (action === 'logout') {
      handleLoginClick();
    } else if (action === 'login') {
      openLogin();
    }
  });
}

function renderAccount() {
  const el = document.getElementById('accountContent');
  if (!el) return;
  bindAccountMenuEvents(el);
  const savedAddrs = getSavedAddresses();
  const initials = authUser?.name
    ? authUser.name.split(' ').map(s => s[0]).join('').slice(0, 2).toUpperCase()
    : 'SB';

  el.innerHTML = `
    <div class="account-card">
      <div class="account-profile-header">
        <div class="account-avatar">${safeSanitize(initials)}</div>
        <div style="flex:1;min-width:0">
          ${authUser ? `
            <div style="font-size:1.1rem;font-weight:700;color:var(--color-primary)">${safeSanitize(authUser.name)}</div>
            <div style="font-size:0.82rem;color:var(--text2);word-break:break-word">${[authUser.email, authUser.phone].filter(Boolean).map(v => safeSanitize(v)).join(' · ')}</div>
          ` : `
            <div style="font-size:1.05rem;font-weight:700;color:var(--color-primary)">Welcome to Swamy Bakery</div>
            <div style="font-size:0.82rem;color:var(--text2)">Sign in to sync orders &amp; faster checkout</div>
          `}
        </div>
        ${!authUser ? `<button type="button" class="btn-primary btn-sm" onclick="openLogin()">Login</button>` : ''}
      </div>
    </div>

    <div class="account-menu-grid">
      <button type="button" class="account-menu-card${_accountSection === 'profile' ? ' active' : ''}" data-account-section="profile" aria-controls="account-section-profile" aria-expanded="${_accountSection === 'profile'}">
        <div class="account-menu-icon"><i class="ph ph-user-circle"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">My Profile</div>
          <div class="account-menu-sub">${authUser ? safeSanitize(authUser.email || authUser.phone || authUser.name || 'Signed in') : 'Sign in or create account'}</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      <button type="button" class="account-menu-card" data-account-route="myorders">
        <div class="account-menu-icon"><i class="ph ph-package"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">My Orders</div>
          <div class="account-menu-sub">Track shipments &amp; order history</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      <button type="button" class="account-menu-card${_accountSection === 'addresses' ? ' active' : ''}" data-account-section="addresses" aria-controls="account-section-addresses" aria-expanded="${_accountSection === 'addresses'}">
        <div class="account-menu-icon"><i class="ph ph-map-pin"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Saved Addresses</div>
          <div class="account-menu-sub">${savedAddrs.length} saved address${savedAddrs.length === 1 ? '' : 'es'}</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      <button type="button" class="account-menu-card" data-account-route="wishlist">
        <div class="account-menu-icon"><i class="ph ph-heart"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Wishlist</div>
          <div class="account-menu-sub">${wishlist.length} saved snack${wishlist.length === 1 ? '' : 's'}</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      <button type="button" class="account-menu-card${_accountSection === 'notifications' ? ' active' : ''}" data-account-section="notifications" aria-controls="notifPrefsPanel" aria-expanded="${_accountSection === 'notifications'}">
        <div class="account-menu-icon"><i class="ph ph-bell-ringing"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Notification Preferences</div>
          <div class="account-menu-sub">Order alerts &amp; app install</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      <button type="button" class="account-menu-card${_accountSection === 'support' ? ' active' : ''}" data-account-section="support" aria-controls="account-section-support" aria-expanded="${_accountSection === 'support'}">
        <div class="account-menu-icon"><i class="ph ph-headset"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Help &amp; Support</div>
          <div class="account-menu-sub">WhatsApp &amp; store contact</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      <button type="button" class="account-menu-card${_accountSection === 'privacy' ? ' active' : ''}" data-account-section="privacy" aria-controls="privacySecurityPanel" aria-expanded="${_accountSection === 'privacy'}">
        <div class="account-menu-icon"><i class="ph ph-shield-check"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Privacy &amp; Security</div>
          <div class="account-menu-sub">Policies, shipping &amp; terms</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      <button type="button" class="account-menu-card" data-account-action="install">
        <div class="account-menu-icon"><img src="/logo.webp" alt="" width="24" height="24" style="border-radius:6px"/></div>
        <div class="account-menu-text">
          <div class="account-menu-title">${isAppInstalled() ? 'App Installed' : 'Install Swamy Bakery App'}</div>
          <div class="account-menu-sub">${isAppInstalled() ? 'Open notification settings' : 'Faster ordering & live alerts'}</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      ${authUser ? `
      <button type="button" class="account-menu-card danger" data-account-action="logout">
        <div class="account-menu-icon"><i class="ph ph-sign-out"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Logout</div>
          <div class="account-menu-sub">Sign out of your account</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>` : `
      <button type="button" class="account-menu-card" data-account-action="login">
        <div class="account-menu-icon"><i class="ph ph-sign-in"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Login / Sign Up</div>
          <div class="account-menu-sub">Access synced orders</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>`}
    </div>

    ${_accountSection === 'profile' ? `
      <div class="account-panel" id="account-section-profile" role="region" aria-label="Profile Details" tabindex="-1">
        <h3 style="font-size:1rem;color:var(--color-primary);margin-bottom:0.6rem">Profile Details</h3>
        ${authUser ? `
          <p style="font-size:0.88rem;color:var(--text2);line-height:1.8">
            <strong>Name:</strong> ${safeSanitize(authUser.name)}<br>
            <strong>Email:</strong> ${safeSanitize(authUser.email || 'Not provided')}<br>
            <strong>Phone:</strong> ${safeSanitize(authUser.phone || 'Not provided')}
          </p>` : `<p style="font-size:0.88rem;color:var(--text2);margin-bottom:0.8rem">You are browsing as a guest.</p><button type="button" class="btn-primary btn-sm" onclick="openLogin()">Login / Sign Up</button>`}
      </div>` : ''}

    ${_accountSection === 'addresses' ? `
      <div class="account-panel" id="account-section-addresses" role="region" aria-label="Saved Addresses" tabindex="-1">
        <h3 style="font-size:1rem;color:var(--color-primary);margin-bottom:0.6rem">Saved Addresses (${savedAddrs.length})</h3>
        ${savedAddrs.length ? savedAddrs.map((a, i) => `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:0.65rem 0;border-bottom:1px solid var(--color-border);font-size:0.85rem">
            <div><strong>${safeSanitize(a.firstName)} ${safeSanitize(a.lastName || '')}</strong><div style="color:var(--text2)">${safeSanitize(a.line1)}, ${safeSanitize(a.city)} – ${safeSanitize(a.pincode)}</div></div>
            <button type="button" class="remove-btn" onclick="removeSavedAddress(${i})">Remove</button>
          </div>`).join('') : '<p style="font-size:0.85rem;color:var(--text2)">No saved addresses yet. Save one during checkout.</p>'}
      </div>` : ''}

    ${_accountSection === 'notifications' ? renderNotificationPreferencesPanel() : ''}

    ${_accountSection === 'support' ? `
      <div class="account-panel" id="account-section-support" role="region" aria-label="Help and Support" tabindex="-1">
        <h3 style="font-size:1rem;color:var(--color-primary);margin-bottom:0.75rem">Help &amp; Support</h3>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <a class="btn-primary btn-sm" href="https://wa.me/919080729355" target="_blank" rel="noopener"><i class="ph ph-whatsapp-logo"></i> WhatsApp (+91 9080729355)</a>
          <button type="button" class="btn-outline btn-sm" onclick="navigate('contact')">Contact Form</button>
        </div>
      </div>` : ''}

    ${_accountSection === 'privacy' ? `
      <div class="account-panel" id="privacySecurityPanel" role="region" aria-label="Privacy and Security" tabindex="-1">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:0.85rem">
          <h3 style="font-size:1rem;color:var(--color-primary);margin:0">Privacy &amp; Security</h3>
          <button type="button" class="btn-primary btn-sm" id="openChangePwBtn" onclick="toggleChangePasswordForm()">
            <i class="ph ph-lock-key"></i> Change Password
          </button>
        </div>

        <div id="changePasswordWrap" style="display:${_showChangePwForm ? 'block' : 'none'};background:var(--color-surface);border:1px solid var(--color-border);border-radius:var(--r);padding:1rem;margin-bottom:1rem">
          ${authUser ? `
            <h4 style="font-size:0.95rem;color:var(--color-primary);margin-bottom:0.75rem">Change Account Password</h4>
            <div id="cpStatusBox" class="loc-status-box" style="display:none;margin-top:0;margin-bottom:0.85rem"></div>
            <form id="changePasswordForm" onsubmit="submitChangePassword(event)" novalidate>
              <div class="form-group">
                <label for="cp-current">Current Password *</label>
                <div class="pw-field-wrap">
                  <input type="password" id="cp-current" placeholder="Enter current password" autocomplete="current-password" required/>
                  <button type="button" class="pw-toggle-btn" aria-label="Show password" onclick="togglePasswordVisibility('cp-current', this)"><i class="ph ph-eye"></i></button>
                </div>
              </div>
              <div class="form-group">
                <label for="cp-new">New Password *</label>
                <div class="pw-field-wrap">
                  <input type="password" id="cp-new" placeholder="Enter new password" autocomplete="new-password" required/>
                  <button type="button" class="pw-toggle-btn" aria-label="Show password" onclick="togglePasswordVisibility('cp-new', this)"><i class="ph ph-eye"></i></button>
                </div>
              </div>
              <div class="form-group">
                <label for="cp-confirm">Confirm New Password *</label>
                <div class="pw-field-wrap">
                  <input type="password" id="cp-confirm" placeholder="Re-enter new password" autocomplete="new-password" required/>
                  <button type="button" class="pw-toggle-btn" aria-label="Show password" onclick="togglePasswordVisibility('cp-confirm', this)"><i class="ph ph-eye"></i></button>
                </div>
              </div>
              <div class="pw-rules-box">
                Must be at least <strong>8 characters</strong> with an <strong>uppercase</strong> letter, a <strong>lowercase</strong> letter, and a <strong>number</strong>. Different from current password.
              </div>
              <button type="submit" class="btn-primary" id="cpSubmitBtn" style="width:100%;justify-content:center">Update Password</button>
            </form>
          ` : `
            <p style="font-size:0.86rem;color:var(--text2);margin-bottom:0.75rem">Please log in to change your account password.</p>
            <button type="button" class="btn-primary btn-sm" onclick="openLogin()">Login to Continue</button>
          `}
        </div>

        <div style="font-size:0.76rem;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:var(--color-muted);margin-bottom:0.55rem">Legal &amp; Store Policies</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn-outline btn-sm" onclick="navigate('privacy')">Privacy Policy</button>
          <button type="button" class="btn-outline btn-sm" onclick="navigate('shipping')">Shipping Policy</button>
          <button type="button" class="btn-outline btn-sm" onclick="navigate('terms')">Terms &amp; Conditions</button>
          <button type="button" class="btn-outline btn-sm" onclick="navigate('refund')">Return &amp; Refund</button>
        </div>
      </div>` : ''}
  `;
}

function removeSavedAddress(idx) {
  const list = getSavedAddresses();
  list.splice(idx, 1);
  localStorage.setItem('swamy_saved_addresses', JSON.stringify(list));
  renderAccount();
}

// ============================================================
// WISHLIST
// ============================================================
function toggleWishlist(event, pid) {
  if (event) event.stopPropagation();
  const key = String(pid);
  const idx = wishlist.indexOf(key);
  const added = idx === -1;
  if (idx > -1) { wishlist.splice(idx,1); showToast('Removed from wishlist'); }
  else { wishlist.push(key); showToast('Added to wishlist <i class="ph ph-heart"></i>'); }
  localStorage.setItem('swamy_wish', JSON.stringify(wishlist));
  updateWishlistBadge();
  document.querySelectorAll(`.product-card[data-product-id="${CSS.escape(key)}"] .wishlist-btn`).forEach(btn => {
    btn.classList.toggle('active', added);
  });
  const pdpBtn = document.getElementById('pdpWishBtn');
  if (pdpBtn && currentProduct && String(getProductId(currentProduct)) === key) {
    pdpBtn.innerHTML = added ? '<i class="ph-fill ph-heart" style="color:var(--color-cta)"></i>' : '<i class="ph ph-heart"></i>';
  }
}

function renderWishlist() {
  const el = document.getElementById('wishlistProducts');
  const emptyEl = document.getElementById('wishlistEmpty');
  const list = allProducts.filter(p => wishlist.includes(String(getProductId(p))));
  if (list.length === 0) { el.innerHTML = ''; emptyEl.style.display = 'block'; }
  else { emptyEl.style.display = 'none'; el.innerHTML = list.map(p => productCard(p)).join(''); }
}

// ============================================================
// ABOUT
// ============================================================
function renderAbout() {
  // Collapse about story grid on mobile
  const grid = document.getElementById('aboutStoryGrid');
  if (grid && window.innerWidth < 640) {
    grid.style.gridTemplateColumns = '1fr';
    grid.style.gap = '1.2rem';
  }
  const values = [
    {icon:'<i class="ph ph-shield-check"></i>',title:'FSSAI Registered', desc:'Licensed under the Food Safety and Standards Authority of India.'},
    {icon:'<i class="ph ph-cookie"></i>',title:'Freshly Prepared Daily', desc:'Made in small batches to ensure authentic taste and freshness.'},
    {icon:'<i class="ph ph-package"></i>',title:'Secure Packaging', desc:'Carefully packed to preserve quality during transit.'},
    {icon:'<i class="ph ph-truck"></i>',title:'Pan India Delivery', desc:'Reliable shipping to customers across India.'},
    {icon:'<i class="ph ph-lock-key"></i>',title:'Secure Payments', desc:'Safe and protected checkout through trusted payment gateways.'},
    {icon:'<i class="ph ph-star"></i>',title:'Quality Assured', desc:'Every order is checked before dispatch to maintain our standards.'},
  ];
  const el = document.getElementById('aboutValues');
  if (el) el.innerHTML = values.map(v =>
    `<div class="value-card"><div class="value-icon">${v.icon}</div><h3>${v.title}</h3><p>${v.desc}</p></div>`).join('');
}

// ============================================================
// CONTACT
// ============================================================
function submitContact() {
  const fname = document.getElementById('cf-fname')?.value.trim();
  const email = document.getElementById('cf-email')?.value.trim();
  const msg   = document.getElementById('cf-msg')?.value.trim();
  if (!fname) { showToast('Please enter your name'); return; }
  if (!email || !email.includes('@')) { showToast('Please enter a valid email'); return; }
  if (!msg)   { showToast('Please write a message'); return; }
  showToast(`Message sent! We'll reply within 24 hours <i class="ph ph-confetti"></i>`);
  ['cf-fname','cf-lname','cf-email','cf-msg'].forEach(id => { const el=document.getElementById(id); if(el) el.value=''; });
}

// ============================================================
// AUTH
// ============================================================
function handleLoginClick() {
  if (authUser) {
    if (confirm(`Logged in as ${authUser.name}. Logout?`)) {
      authToken = null; authUser = null;
      localStorage.removeItem('swamy_token');
      localStorage.removeItem('swamy_user');
      clearLocalOrderCache();
      showToast('Logged out successfully');
      updateLoginUI();
    }
  } else { openLogin(); }
}

let _showChangePwForm = false;
let _fpEmail = '';
let _fpResetToken = '';
let _fpCooldownTimer = null;
let _fpInFlight = false;
let _cpInFlight = false;

function togglePasswordVisibility(inputId, btn) {
  const input = document.getElementById(inputId);
  if (!input) return;
  const showing = input.type === 'text';
  input.type = showing ? 'password' : 'text';
  if (btn) {
    btn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
    btn.innerHTML = showing ? '<i class="ph ph-eye"></i>' : '<i class="ph ph-eye-slash"></i>';
  }
}

function toggleChangePasswordForm() {
  _showChangePwForm = !_showChangePwForm;
  renderAccount();
}

function setFpStatus(msg, type = '') {
  const box = document.getElementById('fpStatusBox');
  if (!box) return;
  if (!msg) { box.style.display = 'none'; return; }
  box.style.display = 'block';
  box.className = 'loc-status-box' + (type ? ' ' + type : '');
  box.textContent = msg;
}

function setCpStatus(msg, type = '') {
  const box = document.getElementById('cpStatusBox');
  if (!box) return;
  if (!msg) { box.style.display = 'none'; return; }
  box.style.display = 'block';
  box.className = 'loc-status-box' + (type ? ' ' + type : '');
  box.textContent = msg;
}

function openForgotPasswordView() {
  document.getElementById('authTabsBar').style.display = 'none';
  document.getElementById('loginForm').style.display = 'none';
  document.getElementById('signupForm').style.display = 'none';
  document.getElementById('forgotPasswordFlow').style.display = 'block';
  document.getElementById('fpStepEmail').style.display = 'block';
  document.getElementById('fpStepOtp').style.display = 'none';
  document.getElementById('fpStepReset').style.display = 'none';
  document.getElementById('modalTitle').textContent = 'Reset Password';
  document.getElementById('modalSub').textContent = 'Enter your registered email to receive a 6-digit code';
  const loginEmail = document.getElementById('li-email')?.value.trim();
  if (loginEmail && document.getElementById('fp-email')) {
    document.getElementById('fp-email').value = loginEmail;
  }
  setFpStatus('', '');
}

function backToLoginView() {
  clearInterval(_fpCooldownTimer);
  _fpResetToken = '';
  document.getElementById('forgotPasswordFlow').style.display = 'none';
  document.getElementById('authTabsBar').style.display = 'flex';
  document.getElementById('loginForm').style.display = 'block';
  document.getElementById('signupForm').style.display = 'none';
  document.getElementById('modalTitle').textContent = 'Welcome Back!';
  document.getElementById('modalSub').textContent = 'Sign in to access your orders';
  document.querySelectorAll('.auth-tab').forEach((t, i) => t.classList.toggle('active', i === 0));
  setFpStatus('', '');
}

function startOtpCooldown(seconds = 60) {
  clearInterval(_fpCooldownTimer);
  let remaining = Math.max(1, Number(seconds) || 60);
  const btn = document.getElementById('fpResendBtn');
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = `Resend Code (${remaining}s)`;
  _fpCooldownTimer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(_fpCooldownTimer);
      btn.disabled = false;
      btn.textContent = 'Resend Code';
    } else {
      btn.textContent = `Resend Code (${remaining}s)`;
    }
  }, 1000);
}

async function requestPasswordResetOtp(isResend = false) {
  if (_fpInFlight) return;
  const email = (isResend ? _fpEmail : document.getElementById('fp-email')?.value.trim()) || '';
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    setFpStatus('Please enter a valid email address.', 'error');
    return;
  }
  _fpInFlight = true;
  const btn = document.getElementById(isResend ? 'fpResendBtn' : 'fpSendBtn');
  const origText = btn?.textContent || '';
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Sending...'; }
  setFpStatus('', '');

  try {
    const res = await apiFetch('/users/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
    _fpEmail = email;
    document.getElementById('fpStepEmail').style.display = 'none';
    document.getElementById('fpStepOtp').style.display = 'block';
    document.getElementById('modalSub').textContent = `Enter the 6-digit code sent to ${email} (valid for 5 minutes)`;
    setFpStatus(res.message || 'If an account exists with this email, a verification code will be sent.', 'success');
    startOtpCooldown(res.cooldownSeconds || 60);
  } catch (err) {
    setFpStatus(err.message || 'Could not send verification code.', 'error');
    if (err.data?.retryAfterSeconds) {
      startOtpCooldown(err.data.retryAfterSeconds);
    } else if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  } finally {
    _fpInFlight = false;
    if (!isResend && btn) { btn.disabled = false; btn.textContent = origText; }
  }
}

async function verifyPasswordResetOtp() {
  if (_fpInFlight) return;
  const otp = document.getElementById('fp-otp')?.value.replace(/\D/g, '').trim() || '';
  if (!/^\d{6}$/.test(otp)) {
    setFpStatus('Please enter the 6-digit verification code.', 'error');
    return;
  }
  _fpInFlight = true;
  const btn = document.getElementById('fpVerifyBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Verifying...'; }
  setFpStatus('', '');

  try {
    const res = await apiFetch('/users/verify-reset-otp', {
      method: 'POST',
      body: JSON.stringify({ email: _fpEmail, otp }),
    });
    _fpResetToken = res.resetToken;
    document.getElementById('fpStepOtp').style.display = 'none';
    document.getElementById('fpStepReset').style.display = 'block';
    document.getElementById('modalSub').textContent = 'Create a strong new password for your account';
    setFpStatus('Code verified! Enter your new password below.', 'success');
  } catch (err) {
    setFpStatus(err.message || 'Invalid or expired verification code.', 'error');
  } finally {
    _fpInFlight = false;
    if (btn) { btn.disabled = false; btn.textContent = 'Verify Code'; }
  }
}

async function submitResetPassword() {
  if (_fpInFlight) return;
  const newPassword = document.getElementById('fp-newpass')?.value || '';
  const confirmPassword = document.getElementById('fp-confirmpass')?.value || '';
  if (newPassword.length < 8 || !/[A-Z]/.test(newPassword) || !/[a-z]/.test(newPassword) || !/\d/.test(newPassword)) {
    setFpStatus('Password must be 8+ characters with uppercase, lowercase, and a number.', 'error');
    return;
  }
  if (newPassword !== confirmPassword) {
    setFpStatus('New password and confirmation do not match.', 'error');
    return;
  }
  _fpInFlight = true;
  const btn = document.getElementById('fpResetBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Resetting...'; }
  setFpStatus('', '');

  try {
    const res = await apiFetch('/users/reset-password', {
      method: 'POST',
      body: JSON.stringify({ email: _fpEmail, resetToken: _fpResetToken, newPassword, confirmPassword }),
    });
    showToast(res.message || 'Password reset successfully! Please log in.');
    backToLoginView();
    if (document.getElementById('li-email')) document.getElementById('li-email').value = _fpEmail;
    if (document.getElementById('li-pass')) document.getElementById('li-pass').value = '';
  } catch (err) {
    setFpStatus(err.message || 'Could not reset password.', 'error');
  } finally {
    _fpInFlight = false;
    if (btn) { btn.disabled = false; btn.textContent = 'Reset Password'; }
  }
}

async function submitChangePassword(e) {
  e.preventDefault();
  if (_cpInFlight) return;
  const currentPassword = document.getElementById('cp-current')?.value || '';
  const newPassword     = document.getElementById('cp-new')?.value || '';
  const confirmPassword = document.getElementById('cp-confirm')?.value || '';

  if (!currentPassword) { setCpStatus('Please enter your current password.', 'error'); return; }
  if (newPassword.length < 8 || !/[A-Z]/.test(newPassword) || !/[a-z]/.test(newPassword) || !/\d/.test(newPassword)) {
    setCpStatus('New password must be 8+ characters with uppercase, lowercase, and a number.', 'error');
    return;
  }
  if (newPassword !== confirmPassword) {
    setCpStatus('New password and confirmation do not match.', 'error');
    return;
  }
  if (newPassword === currentPassword) {
    setCpStatus('New password must be different from your current password.', 'error');
    return;
  }

  _cpInFlight = true;
  const btn = document.getElementById('cpSubmitBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Updating...'; }
  setCpStatus('', '');

  try {
    const res = await apiFetch('/users/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword, confirmPassword }),
    });
    // Existing sessions are invalidated on the backend — sign out locally and prompt re-login
    authToken = null;
    authUser = null;
    _showChangePwForm = false;
    localStorage.removeItem('swamy_token');
    localStorage.removeItem('swamy_user');
    clearLocalOrderCache();
    updateLoginUI();
    renderAccount();
    showToast(res.message || 'Password updated! Please log in with your new password.');
    openLogin();
  } catch (err) {
    setCpStatus(err.message || 'Could not update password.', 'error');
  } finally {
    _cpInFlight = false;
    if (btn) { btn.disabled = false; btn.textContent = 'Update Password'; }
  }
}

function openLogin()  { backToLoginView(); document.getElementById('loginModal').classList.add('open'); }
function closeLogin() { document.getElementById('loginModal').classList.remove('open'); }
function closeLoginRequired() { document.getElementById('loginRequiredModal').classList.remove('open'); }

function updateLoginUI() {
  const btn = document.getElementById('loginBtn');
  if (btn) btn.title = authUser ? `Hi, ${authUser.name} (click to logout)` : 'Login / My Account';
}

document.getElementById('loginModal').addEventListener('click', e => {
  if (e.target === document.getElementById('loginModal')) closeLogin();
});
document.getElementById('loginRequiredModal').addEventListener('click', e => {
  if (e.target === document.getElementById('loginRequiredModal')) closeLoginRequired();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    closeLogin();
    closeLoginRequired();
    closeMobileMenu();
    closeLocationModal();
    closeSmartSearchDropdown();
    if (typeof dismissInstallSheet === 'function') dismissInstallSheet(false);
    if (typeof dismissNotifyOnboard === 'function') dismissNotifyOnboard();
  }
});

function switchAuth(type, el) {
  document.querySelectorAll('.auth-tab').forEach(t => t.classList.remove('active'));
  el.classList.add('active');
  document.getElementById('loginForm').style.display  = type === 'login'  ? 'block' : 'none';
  document.getElementById('signupForm').style.display = type === 'signup' ? 'block' : 'none';
}

async function submitLogin() {
  const email = document.getElementById('li-email')?.value.trim();
  const pass  = document.getElementById('li-pass')?.value;
  if (!email || !pass) { showToast('Please fill in all fields'); return; }
  const btn = document.getElementById('loginSubmitBtn');
  btn.innerHTML = '<span class="spinner"></span> Logging in...'; btn.disabled = true;
  try {
    const data = await apiFetch('/users/login', { method: 'POST', body: JSON.stringify({ email, password: pass }) });
    if (data.success) {
      authToken = data.token; authUser = data.user;
      localStorage.setItem('swamy_token', authToken);
      localStorage.setItem('swamy_user', JSON.stringify(authUser));
      closeLogin();
      showToast(`Welcome back, ${data.user.name}! <i class="ph ph-hand-waving"></i>`);
      updateLoginUI();
      syncAccountAddresses();
      if (cart.length > 0 && document.getElementById('page-checkout').classList.contains('active')) {
        renderCheckout();
      } else if (cart.length > 0) {
        navigate('checkout');
      }
    } else { showToast(data.message || 'Login failed'); }
  } catch (err) { showToast(err.message || 'Could not connect to server'); }
  finally { btn.textContent = 'Login'; btn.disabled = false; }
}

async function submitSignup() {
  const fname = document.getElementById('su-fname')?.value.trim();
  const lname = document.getElementById('su-lname')?.value.trim();
  const phone = document.getElementById('su-phone')?.value.trim();
  const email = document.getElementById('su-email')?.value.trim();
  const pass  = document.getElementById('su-pass')?.value;
  if (!fname || !email || !phone || !pass) { showToast('Please fill in all fields'); return; }
  if (pass.length < 6) { showToast('Password must be at least 6 characters'); return; }
  const btn = document.getElementById('signupSubmitBtn');
  btn.innerHTML = '<span class="spinner"></span> Creating Account...'; btn.disabled = true;
  try {
    const data = await apiFetch('/users/register', { method: 'POST', body: JSON.stringify({ name: fname+' '+lname, email, phone, password: pass }) });
    if (data.success) {
      authToken = data.token; authUser = data.user;
      localStorage.setItem('swamy_token', authToken);
      localStorage.setItem('swamy_user', JSON.stringify(authUser));
      closeLogin(); showToast(`Welcome to Swamy Bakery, ${data.user.name}! <i class="ph ph-confetti"></i>`); updateLoginUI();
    } else { showToast(data.message || 'Signup failed'); }
  } catch (err) { showToast(err.message || 'Could not connect to server'); }
  finally { btn.textContent = 'Create Account'; btn.disabled = false; }
}

// ============================================================
// TOAST + SCROLL
// ============================================================
function showToast(msg) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.innerHTML = typeof DOMPurify !== 'undefined' ? DOMPurify.sanitize(msg) : msg;
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), 2800);
}

window.addEventListener('scroll', () => {
  document.getElementById('mainNav').classList.toggle('scrolled', window.scrollY > 20);
});

let _drawerOpen = false;
let _drawerScrollY = 0;

function _handleDrawerKeydown(e) {
  if (!_drawerOpen || e.key !== 'Tab') return;
  const drawer = document.getElementById('mobileMenu');
  if (!drawer) return;
  const focusables = [...drawer.querySelectorAll('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])')];
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

function openMobileMenu() {
  if (_drawerOpen) return;
  const drawer = document.getElementById('mobileMenu');
  const backdrop = document.getElementById('mobileDrawerBackdrop');
  const btn = document.getElementById('hamburgerBtn');
  if (!drawer) return;

  _drawerOpen = true;
  _drawerScrollY = window.scrollY || window.pageYOffset || 0;
  document.body.style.position = 'fixed';
  document.body.style.top = `-${_drawerScrollY}px`;
  document.body.style.left = '0';
  document.body.style.right = '0';
  document.body.style.overflow = 'hidden';

  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  if (backdrop) backdrop.classList.add('open');
  if (btn) {
    btn.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
    btn.setAttribute('aria-label', 'Close menu');
  }
  document.addEventListener('keydown', _handleDrawerKeydown);
  setTimeout(() => document.getElementById('drawerCloseBtn')?.focus(), 50);
}

function closeMobileMenu(opts = {}) {
  if (!_drawerOpen) return;
  const { skipScrollRestore = false, restoreFocus = true } = opts;
  const drawer = document.getElementById('mobileMenu');
  const backdrop = document.getElementById('mobileDrawerBackdrop');
  const btn = document.getElementById('hamburgerBtn');

  _drawerOpen = false;
  if (drawer) {
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
  }
  if (backdrop) backdrop.classList.remove('open');
  if (btn) {
    btn.classList.remove('open');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-label', 'Open menu');
  }
  document.removeEventListener('keydown', _handleDrawerKeydown);

  document.body.style.position = '';
  document.body.style.top = '';
  document.body.style.left = '';
  document.body.style.right = '';
  document.body.style.overflow = '';
  if (!skipScrollRestore) {
    window.scrollTo(0, _drawerScrollY);
  }
  if (restoreFocus && btn) btn.focus();
}

function toggleMobileMenu() {
  if (_drawerOpen) closeMobileMenu();
  else openMobileMenu();
}

// ============================================================
// INIT
// ============================================================
(function fixStalLastOrder() {
  try {
    const raw = localStorage.getItem('swamy_last_order');
    if (raw && raw.startsWith('{')) {
      const parsed = JSON.parse(raw);
      const id = parsed.orderId || parsed.id || '';
      if (id) localStorage.setItem('swamy_last_order', String(id));
      else    localStorage.removeItem('swamy_last_order');
    }
  } catch { localStorage.removeItem('swamy_last_order'); }
})();

const VALID_ROUTES = ['home', 'shop', 'cart', 'checkout', 'wishlist', 'about', 'myorders', 'account', 'contact', 'privacy', 'shipping', 'terms', 'refund', 'order-success'];
const PATHNAME_TO_ROUTE = {
  '/shop': 'shop',
  '/about': 'about',
  '/contact': 'contact',
  '/shipping-policy': 'shipping',
  '/privacy-policy': 'privacy',
  '/terms': 'terms',
  '/return-policy': 'refund',
};

function applyHashRoute(hashStr, isBoot = false) {
  const cleanPath = String(window.location.pathname || '/').replace(/\/+$/, '') || '/';

  // Check clean SEO product path (e.g. /product/banana-chips)
  const prodMatch = cleanPath.match(/^\/product\/([^/?#]+)$/i);
  if (prodMatch && prodMatch[1] && (!hashStr || isBoot)) {
    const slugOrId = decodeURIComponent(prodMatch[1]);
    openProduct(slugOrId, { fromPopstate: true });
    return;
  }

  // Check clean SEO category path first (e.g. /category/kumari-special)
  const catMatch = cleanPath.match(/^\/category\/([^/?#]+)$/i);
  if (catMatch && catMatch[1] && (!hashStr || isBoot)) {
    const slug = decodeURIComponent(catMatch[1]);
    openCategoryPage(slug, { replace: isBoot, fromPopstate: !isBoot });
    return;
  }

  let hash = String(hashStr || '').replace(/^#/, '');
  if (!hash && isBoot) {
    if (PATHNAME_TO_ROUTE[cleanPath]) hash = PATHNAME_TO_ROUTE[cleanPath];
  }
  if (!hash || hash === 'home') {
    if (isBoot) history.replaceState({ page: 'home' }, '', '/#home');
    else if (_currentPage !== 'home') navigate('home', { fromPopstate: true });
    updateSeoForPage('home');
    return;
  }
  if (hash.startsWith('product-')) {
    const pid = hash.slice('product-'.length);
    if (pid) openProduct(pid, { fromPopstate: !isBoot });
    return;
  }
  if (VALID_ROUTES.includes(hash)) {
    if (isBoot) history.replaceState({ page: 'home' }, '', '/#home');
    navigate(hash, { fromPopstate: !isBoot });
  }
}

window.addEventListener('hashchange', () => {
  applyHashRoute(location.hash, false);
});

// ── Boot: show home page and seed the history stack ──────────
document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
const _homePage = document.getElementById('page-home');
if (_homePage) _homePage.classList.add('active');
// ============================================================
// HERO CAROUSEL
// ============================================================
let heroSlideIndex = 0;
let heroInterval = null;

function initHeroCarousel() {
  const slides = document.querySelectorAll('.hero-slide');
  if (!slides.length) return;
  showHeroSlide(0);
  startHeroCarousel();

  // Swipe & keyboard support (bound once)
  let startX = 0;
  const carousel = document.getElementById('heroCarousel');
  if (carousel && carousel.dataset.carouselBound !== 'true') {
    carousel.dataset.carouselBound = 'true';
    carousel.addEventListener('touchstart', e => startX = e.changedTouches[0].screenX, {passive: true});
    carousel.addEventListener('touchend', e => {
      let endX = e.changedTouches[0].screenX;
      if (startX - endX > 50) moveSlide(1); // Swipe left
      if (endX - startX > 50) moveSlide(-1); // Swipe right
      startHeroCarousel(); // Reset timer on interaction
    }, {passive: true});
    carousel.addEventListener('keydown', e => {
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        moveSlide(1);
        startHeroCarousel();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        moveSlide(-1);
        startHeroCarousel();
      }
    });
  }
}

function startHeroCarousel() {
  clearInterval(heroInterval);
  heroInterval = setInterval(() => moveSlide(1), 4500);
}

function moveSlide(step) {
  const slides = document.querySelectorAll('.hero-slide');
  heroSlideIndex = (heroSlideIndex + step + slides.length) % slides.length;
  showHeroSlide(heroSlideIndex);
}

function currentSlide(n) {
  heroSlideIndex = n;
  showHeroSlide(heroSlideIndex);
  startHeroCarousel();
}

function showHeroSlide(n) {
  const slides = document.querySelectorAll('.hero-slide');
  const dots = document.querySelectorAll('#heroDots .dot');
  if (!slides.length) return;
  
  const heroSlidesContainer = document.getElementById('heroSlides');
  if (heroSlidesContainer) {
    heroSlidesContainer.style.transform = `translateX(-${n * 25}%)`;
  }
  
  slides.forEach((s, idx) => {
    s.classList.remove('active');
    s.setAttribute('aria-hidden', idx === n ? 'false' : 'true');
  });
  dots.forEach((d, idx) => {
    d.classList.remove('active');
    d.setAttribute('aria-selected', idx === n ? 'true' : 'false');
  });
  slides[n].classList.add('active');
  if (dots[n]) dots[n].classList.add('active');
}

// ============================================================
// BOOTSTRAP
// ============================================================
initHome();
updateCartBadge();
updateWishlistBadge();
updateLoginUI();

// ============================================================
// SMART PWA INSTALL & GRANULAR WEB PUSH NOTIFICATIONS
// ============================================================
let _deferredInstallPrompt = null;
let _swRegistration = null;
let _pushSubscribed = false;
let _pushEndpoint = null;
let _engagementCount = 0;
let _installSheetShownThisSession = false;
let _installPromptInFlight = false;
let _appInstalledHandledThisSession = false;

const INSTALL_DISMISS_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const DEFAULT_NOTIF_PREFS = {
  transactional: {
    orderConfirmed: true,
    orderShipped:   true,
    outForDelivery: true,
    orderDelivered: true,
  },
  promotional: {
    newOffers:         false,
    festivalDiscounts: false,
    newProducts:       false,
    specialCoupons:    false,
  },
};

function getNotificationPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem('swamy_notif_prefs') || 'null');
    if (raw && raw.transactional && raw.promotional) {
      return {
        transactional: { ...DEFAULT_NOTIF_PREFS.transactional, ...raw.transactional },
        promotional:   { ...DEFAULT_NOTIF_PREFS.promotional,   ...raw.promotional },
      };
    }
  } catch {}
  return {
    transactional: { ...DEFAULT_NOTIF_PREFS.transactional },
    promotional:   { ...DEFAULT_NOTIF_PREFS.promotional },
  };
}

function saveNotificationPrefsLocal(prefs) {
  localStorage.setItem('swamy_notif_prefs', JSON.stringify(prefs));
}

function isRunningStandalone() {
  try {
    return Boolean(
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
      window.navigator.standalone === true
    );
  } catch {
    return Boolean(window.navigator && window.navigator.standalone === true);
  }
}

function isIosSafari() {
  const ua = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) && !window.MSStream;
  return isIOS && !isRunningStandalone();
}

function isAppInstalled() {
  return isRunningStandalone() || localStorage.getItem('swamy_pwa_installed') === '1';
}

function isInstallDismissedRecently() {
  const ts = Number(localStorage.getItem('swamy_pwa_dismissed_at') || 0);
  if (!ts) return false;
  return (Date.now() - ts) < INSTALL_DISMISS_MS;
}

function shouldShowInstallPromoBanner() {
  return !isAppInstalled() && !isInstallDismissedRecently();
}

function renderInstallBannerGuide(mode) {
  const guide = document.getElementById('installPromoGuide');
  if (!guide) return;
  if (mode === 'ios') {
    guide.innerHTML = `<i class="ph ph-export" aria-hidden="true"></i><span><strong>iPhone / iPad Safari:</strong> Tap <strong>Share</strong> &rarr; <strong>Add to Home Screen</strong> &rarr; <strong>Add</strong>.</span>`;
    guide.style.display = 'flex';
  } else if (mode === 'manual') {
    guide.innerHTML = `<i class="ph ph-info" aria-hidden="true"></i><span>Open your browser menu (<strong>&#8942;</strong>) and choose <strong>Install app</strong> or <strong>Add to Home screen</strong>.</span>`;
    guide.style.display = 'flex';
  } else {
    guide.style.display = 'none';
    guide.innerHTML = '';
  }
}

function updateInstallUI() {
  const installed = isAppInstalled();
  const showBanner = shouldShowInstallPromoBanner();

  const promoBanner = document.getElementById('installPromoBanner');
  const locBar = document.getElementById('deliveryLocationBar');
  if (promoBanner && locBar) {
    if (showBanner) {
      promoBanner.style.display = 'flex';
      locBar.style.display = 'none';
      if (isIosSafari()) {
        renderInstallBannerGuide('ios');
      } else if (_deferredInstallPrompt) {
        renderInstallBannerGuide(null);
      }
    } else {
      promoBanner.style.display = 'none';
      locBar.style.display = '';
      renderInstallBannerGuide(null);
      if (typeof updateLocationHeaderUI === 'function') {
        updateLocationHeaderUI();
      }
    }
  }

  const deskBtn = document.getElementById('desktopInstallBtn');
  const deskLbl = document.getElementById('desktopInstallLabel');
  if (deskBtn && deskLbl) {
    deskBtn.classList.toggle('installed', installed);
    deskLbl.textContent = installed ? 'App Installed' : 'Install App';
    deskBtn.title = installed ? 'App Installed — Open Notification Settings' : 'Install Swamy Bakery App';
  }
  const mobLbl = document.getElementById('mobileMenuInstallLabel');
  if (mobLbl) {
    mobLbl.textContent = installed ? 'App Installed · Notifications' : 'Install Swamy Bakery App';
  }
}

function dismissInstallPromoBanner() {
  localStorage.setItem('swamy_pwa_dismissed_at', String(Date.now()));
  renderInstallBannerGuide(null);
  updateInstallUI();
}

function markAppInstalledAndRefreshUI() {
  localStorage.setItem('swamy_pwa_installed', '1');
  localStorage.removeItem('swamy_pwa_dismissed_at');
  _deferredInstallPrompt = null;
  dismissInstallSheet(false);
  updateInstallUI();
  if (_currentPage === 'account') renderAccount();
  if (!_appInstalledHandledThisSession) {
    _appInstalledHandledThisSession = true;
    showToast('Swamy Bakery app installed!');
    setTimeout(() => openNotifyOnboard(), 450);
  }
}

function handleInstallMenuClick() {
  if (isAppInstalled()) {
    if (_currentPage === 'account') {
      openAccountSection('notifications');
    } else {
      _accountSection = 'notifications';
      navigate('account');
      scrollToAccountSection('notifications');
    }
    return;
  }
  openInstallSheet();
}

function openInstallSheet() {
  if (isAppInstalled()) return;
  const modal = document.getElementById('installSheetModal');
  if (!modal) return;
  const iosGuide = document.getElementById('installSheetIosGuide');
  const fallbackNote = document.getElementById('installSheetFallbackNote');
  const cta = document.getElementById('installSheetCta');

  if (isIosSafari()) {
    if (iosGuide) iosGuide.style.display = 'block';
    if (fallbackNote) fallbackNote.style.display = 'none';
    if (cta) cta.style.display = 'none';
  } else if (_deferredInstallPrompt) {
    if (iosGuide) iosGuide.style.display = 'none';
    if (fallbackNote) fallbackNote.style.display = 'none';
    if (cta) cta.style.display = 'inline-flex';
  } else {
    if (iosGuide) iosGuide.style.display = 'none';
    if (fallbackNote) fallbackNote.style.display = 'block';
    if (cta) cta.style.display = 'none';
  }
  modal.classList.add('open');
}

function dismissInstallSheet(recordCooldown = true) {
  const modal = document.getElementById('installSheetModal');
  if (modal) modal.classList.remove('open');
  if (recordCooldown) {
    localStorage.setItem('swamy_pwa_dismissed_at', String(Date.now()));
    updateInstallUI();
  }
}

async function triggerPwaInstall(source = 'banner') {
  if (isAppInstalled()) {
    updateInstallUI();
    return;
  }
  if (_installPromptInFlight) return;

  if (_deferredInstallPrompt) {
    _installPromptInFlight = true;
    const bannerBtn = document.getElementById('installPromoBtn');
    const bannerLbl = document.getElementById('installPromoBtnLabel');
    if (bannerBtn) bannerBtn.disabled = true;
    if (bannerLbl) bannerLbl.textContent = 'Installing...';
    try {
      const promptEvt = _deferredInstallPrompt;
      _deferredInstallPrompt = null;
      promptEvt.prompt();
      const choice = await promptEvt.userChoice;
      if (choice && choice.outcome === 'accepted') {
        markAppInstalledAndRefreshUI();
      } else {
        localStorage.setItem('swamy_pwa_dismissed_at', String(Date.now()));
        dismissInstallSheet(false);
        updateInstallUI();
      }
    } catch {
      updateInstallUI();
    } finally {
      _installPromptInFlight = false;
      if (bannerBtn) bannerBtn.disabled = false;
      if (bannerLbl) bannerLbl.textContent = 'Install App';
    }
    return;
  }

  // Browser does not support beforeinstallprompt (never show fake install success)
  if (isIosSafari()) {
    if (source === 'banner') {
      renderInstallBannerGuide('ios');
    } else {
      openInstallSheet();
    }
    return;
  }

  if (source === 'banner') {
    renderInstallBannerGuide('manual');
  } else {
    openInstallSheet();
  }
}

async function triggerInstallFromSheet() {
  return triggerPwaInstall('sheet');
}

function trackInstallEngagement(page) {
  // Homepage already renders a non-intrusive inline Install App banner;
  // do not interrupt shopping with automatic modal popups.
  if (page) _engagementCount += 1;
}

function openNotifyOnboard() {
  const modal = document.getElementById('notifyOnboardModal');
  if (!modal) return;
  const deniedBox = document.getElementById('notifyOnboardDeniedBox');
  const cta = document.getElementById('notifyOnboardCta');
  const isDenied = ('Notification' in window) && Notification.permission === 'denied';
  if (deniedBox) deniedBox.style.display = isDenied ? 'block' : 'none';
  if (cta) cta.style.display = isDenied ? 'none' : 'inline-flex';
  modal.classList.add('open');
}

function dismissNotifyOnboard() {
  const modal = document.getElementById('notifyOnboardModal');
  if (modal) modal.classList.remove('open');
}

async function enableNotificationsFromOnboard() {
  const promoChecked = Boolean(document.getElementById('onboardPromoChk')?.checked);
  const prefs = getNotificationPrefs();
  if (promoChecked) {
    prefs.promotional.newOffers = true;
    prefs.promotional.festivalDiscounts = true;
  }
  saveNotificationPrefsLocal(prefs);
  const ok = await enablePushNotifications(null, prefs);
  if (ok) dismissNotifyOnboard();
}

document.getElementById('installSheetModal')?.addEventListener('click', e => {
  if (e.target === document.getElementById('installSheetModal')) dismissInstallSheet(true);
});
document.getElementById('notifyOnboardModal')?.addEventListener('click', e => {
  if (e.target === document.getElementById('notifyOnboardModal')) dismissNotifyOnboard();
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', async () => {
    try {
      _swRegistration = await navigator.serviceWorker.register('/sw.js');
      const existingSub = await _swRegistration.pushManager?.getSubscription();
      if (existingSub) {
        _pushSubscribed = true;
        _pushEndpoint = existingSub.endpoint;
      }
      loadNotificationPreferences();
    } catch (e) {
      console.warn('SW registration failed:', e);
    }
  });
}

window.addEventListener('beforeinstallprompt', (e) => {
  if (isRunningStandalone()) return;
  // Browser firing beforeinstallprompt proves the PWA is not currently installed
  localStorage.removeItem('swamy_pwa_installed');
  e.preventDefault();
  _deferredInstallPrompt = e;
  updateInstallUI();
});

window.addEventListener('appinstalled', () => {
  markAppInstalledAndRefreshUI();
});

try {
  const standaloneMql = window.matchMedia && window.matchMedia('(display-mode: standalone)');
  if (standaloneMql && typeof standaloneMql.addEventListener === 'function') {
    standaloneMql.addEventListener('change', () => updateInstallUI());
  }
} catch {}

async function loadNotificationPreferences() {
  try {
    const qs = (!authToken && _pushEndpoint) ? `?endpoint=${encodeURIComponent(_pushEndpoint)}` : '';
    if (!authToken && !_pushEndpoint) return;
    const res = await apiFetch('/push/preferences' + qs);
    if (res.success && res.preferences) {
      saveNotificationPrefsLocal(res.preferences);
      if (_currentPage === 'account' && _accountSection === 'notifications') renderAccount();
    }
  } catch {}
}

async function toggleNotificationPref(group, key, checked) {
  const prefs = getNotificationPrefs();
  if (!prefs[group]) return;
  prefs[group][key] = Boolean(checked);
  saveNotificationPrefsLocal(prefs);
  try {
    await apiFetch('/push/preferences', {
      method: 'PUT',
      body: JSON.stringify({ preferences: prefs, endpoint: _pushEndpoint }),
    });
    showToast('Notification preferences saved');
  } catch {
    showToast('Saved locally on this device');
  }
}

function renderNotificationPreferencesPanel() {
  const prefs = getNotificationPrefs();
  const perm = ('Notification' in window) ? Notification.permission : 'unsupported';
  const isDenied = perm === 'denied';
  const isGranted = perm === 'granted' && _pushSubscribed;

  return `
    <div class="account-panel" id="notifPrefsPanel" role="region" aria-label="Notification Preferences" tabindex="-1">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:0.9rem">
        <div>
          <h3 style="font-size:1rem;color:var(--color-primary);margin-bottom:2px">Notification Preferences</h3>
          <div style="font-size:0.78rem;color:var(--text2)">
            Status: <strong>${isGranted ? 'Active on this device' : (isDenied ? 'Blocked in browser settings' : (isIosSafari() ? 'Add to Home Screen for iOS Push' : 'Not yet enabled'))}</strong>
          </div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${isGranted
            ? `<button type="button" class="btn-outline btn-sm" onclick="unsubscribePushNotifications()">Disable Push</button>`
            : (!isDenied ? `<button type="button" class="btn-primary btn-sm" onclick="enablePushNotifications()">Enable Notifications</button>` : '')}
        </div>
      </div>

      ${isDenied ? `
        <div class="loc-status-box error" style="margin-top:0;margin-bottom:0.9rem">
          Notifications are currently blocked by your browser. To re-enable them, open <strong>Browser Settings → Site Settings → Notifications</strong> for Swamy Bakery and choose <strong>Allow</strong>.
        </div>` : ''}

      <div class="notif-group">
        <div class="notif-group-title">Transactional Notifications (Order Updates)</div>
        ${[
          ['orderConfirmed', 'Order Confirmed'],
          ['orderShipped',   'Order Shipped'],
          ['outForDelivery', 'Out for Delivery'],
          ['orderDelivered', 'Order Delivered'],
        ].map(([key, label]) => `
          <label class="notif-toggle-row">
            <span>${label}</span>
            <span class="notif-switch">
              <input type="checkbox" ${prefs.transactional[key] ? 'checked' : ''} onchange="toggleNotificationPref('transactional','${key}',this.checked)"/>
              <span class="notif-slider"></span>
            </span>
          </label>`).join('')}
      </div>

      <div class="notif-group">
        <div class="notif-group-title">Promotional Notifications (Optional)</div>
        ${[
          ['newOffers',         'New Offers'],
          ['festivalDiscounts', 'Festival Discounts'],
          ['newProducts',       'New Products'],
          ['specialCoupons',    'Special Coupons'],
        ].map(([key, label]) => `
          <label class="notif-toggle-row">
            <span>${label}</span>
            <span class="notif-switch">
              <input type="checkbox" ${prefs.promotional[key] ? 'checked' : ''} onchange="toggleNotificationPref('promotional','${key}',this.checked)"/>
              <span class="notif-slider"></span>
            </span>
          </label>`).join('')}
      </div>
    </div>`;
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) out[i] = raw.charCodeAt(i);
  return out;
}

async function enablePushNotifications(orderId = null, customPrefs = null) {
  if (isIosSafari()) {
    showToast('On iPhone, tap Share → "Add to Home Screen" first (iOS 16.4+) to enable push notifications.');
    return false;
  }
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    showToast('Push notifications are not supported in this browser.');
    return false;
  }
  if (Notification.permission === 'denied') {
    showToast('Notifications are blocked. Enable them in your browser site settings.');
    if (_currentPage === 'account') renderAccount();
    return false;
  }
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      showToast('Notification permission was not granted.');
      if (_currentPage === 'account') renderAccount();
      return false;
    }
    const reg = _swRegistration || await navigator.serviceWorker.ready;
    const keyRes = await apiFetch('/push/vapid-public-key');
    if (!keyRes.success || !keyRes.publicKey) {
      showToast('Push notifications are not configured on server.');
      return false;
    }
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(keyRes.publicKey),
      });
    }
    const prefs = customPrefs || getNotificationPrefs();
    const promoOptIn = Object.values(prefs.promotional).some(Boolean);
    const orderOptIn = Object.values(prefs.transactional).some(Boolean);
    await apiFetch('/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({ subscription: sub.toJSON(), preferences: prefs, promoOptIn, orderOptIn, orderId }),
    });
    _pushSubscribed = true;
    _pushEndpoint = sub.endpoint;
    if (_currentPage === 'account') renderAccount();
    showToast('Notifications enabled!');
    return true;
  } catch (err) {
    showToast('Could not enable notifications: ' + err.message);
    return false;
  }
}

async function unsubscribePushNotifications() {
  try {
    const reg = _swRegistration || await navigator.serviceWorker?.ready;
    const sub = await reg?.pushManager?.getSubscription();
    const endpoint = sub?.endpoint || _pushEndpoint;
    if (sub) await sub.unsubscribe();
    if (endpoint) {
      await apiFetch('/push/unsubscribe', {
        method: 'POST',
        body: JSON.stringify({ endpoint }),
      }).catch(() => {});
    }
    _pushSubscribed = false;
    _pushEndpoint = null;
    if (_currentPage === 'account') renderAccount();
    showToast('Push notifications disabled for this device.');
  } catch (err) {
    showToast('Could not disable notifications: ' + err.message);
  }
}

// Initial updateInstallUI() is invoked after location state initializes at bottom of file.


// ============================================================
// SMART DELIVERY LOCATION, INTERACTIVE MAP & ADDRESS SYNC
// ============================================================
let _accountAddresses = [];
let _locationMap = null;
let _locationMarker = null;
let _mapSelectedCoords = { lat: 8.0883, lng: 77.5385 };
let _mapLastAddress = null;
let _pinCheckTimer = null;
let _checkoutPinTimer = null;
let _lastServiceability = {};

function getSelectedDeliveryAddress() {
  try {
    return JSON.parse(localStorage.getItem('swamy_selected_address') || 'null');
  } catch { return null; }
}

function setSelectedDeliveryAddress(addr) {
  if (!addr) {
    localStorage.removeItem('swamy_selected_address');
  } else {
    localStorage.setItem('swamy_selected_address', JSON.stringify(addr));
  }
  updateLocationHeaderUI();
  if (addr?.pincode && /^\d{6}$/.test(String(addr.pincode))) {
    checkHeaderServiceability(String(addr.pincode));
  }
}

function getAllSavedAddresses() {
  if (authToken && _accountAddresses.length) return _accountAddresses;
  return getSavedAddresses();
}

async function syncAccountAddresses() {
  if (!authToken) {
    _accountAddresses = [];
    return;
  }
  try {
    const res = await apiFetch('/users/addresses');
    if (res.success && Array.isArray(res.addresses)) {
      _accountAddresses = res.addresses;
      if (!getSelectedDeliveryAddress() && _accountAddresses.length) {
        const def = _accountAddresses.find(a => a.isDefault) || _accountAddresses[0];
        if (def) setSelectedDeliveryAddress(def);
      }
      renderSavedAddressesInModal();
    }
  } catch {}
}

function formatShortAddress(addr) {
  if (!addr) return 'Where should we deliver?';
  const parts = [addr.area || addr.street || addr.line1, addr.city, addr.pincode].filter(Boolean);
  return parts.join(', ') || 'Selected Location';
}

function updateLocationHeaderUI() {
  const lbl = document.getElementById('selectedLocationLabel');
  const pill = document.getElementById('locationServicePill');
  const sel = getSelectedDeliveryAddress();
  if (lbl) lbl.textContent = formatShortAddress(sel);
  if (!pill) return;
  if (!sel || !sel.pincode) {
    pill.style.display = 'none';
    return;
  }
  const cached = _lastServiceability[sel.pincode];
  if (!cached) {
    pill.style.display = 'none';
    return;
  }
  pill.style.display = 'inline-block';
  if (cached.deliveryAvailable === true) {
    pill.className = 'loc-service-pill';
    pill.textContent = cached.estimatedDays ? `Delivery · ${cached.estimatedDays}d` : 'Delivery Available';
  } else if (cached.deliveryAvailable === false) {
    pill.className = 'loc-service-pill unavail';
    pill.textContent = 'Unavailable';
  } else {
    pill.className = 'loc-service-pill warn';
    pill.textContent = 'Check pincode';
  }
}

async function fetchPincodeServiceability(pincode) {
  const clean = String(pincode || '').replace(/\D/g, '');
  if (!/^\d{6}$/.test(clean)) return { success: false, deliveryAvailable: null, message: 'Enter a valid 6-digit pincode' };
  try {
    const res = await apiFetch(`/shiprocket/serviceability?pincode=${encodeURIComponent(clean)}&weight=0.5`, { timeoutMs: 9000 });
    _lastServiceability[clean] = res;
    return res;
  } catch (err) {
    return { success: false, deliveryAvailable: null, message: err.message || 'Could not verify courier serviceability right now.' };
  }
}

async function checkHeaderServiceability(pincode) {
  await fetchPincodeServiceability(pincode);
  updateLocationHeaderUI();
}

function renderServiceStatusBox(el, res, pincode) {
  if (!el) return;
  el.style.display = 'block';
  if (res.deliveryAvailable === true) {
    el.className = 'loc-pin-service-status ok';
    const eta = res.estimatedDays ? ` · Est. ${safeSanitize(res.estimatedDays)} days` : '';
    const courier = res.courierName ? ` via ${safeSanitize(res.courierName)}` : '';
    el.innerHTML = `<i class="ph-fill ph-check-circle"></i> Delivery available to ${safeSanitize(pincode)}${courier}${eta}`;
  } else if (res.deliveryAvailable === false) {
    el.className = 'loc-pin-service-status bad';
    el.innerHTML = `<i class="ph-fill ph-x-circle"></i> Sorry, courier delivery is currently unavailable for pincode ${safeSanitize(pincode)}.`;
  } else {
    el.className = 'loc-pin-service-status loading';
    el.innerHTML = `<i class="ph ph-warning-circle"></i> ${safeSanitize(res.message || 'Delivery availability could not be verified right now.')}`;
  }
}

function handleModalPincodeInput(val) {
  clearTimeout(_pinCheckTimer);
  const el = document.getElementById('locPinServiceStatus');
  const clean = String(val || '').replace(/\D/g, '');
  if (clean.length < 6) {
    if (el) el.style.display = 'none';
    return;
  }
  if (el) {
    el.style.display = 'block';
    el.className = 'loc-pin-service-status loading';
    el.textContent = 'Checking delivery availability from Kanyakumari (629802)...';
  }
  _pinCheckTimer = setTimeout(async () => {
    const res = await fetchPincodeServiceability(clean);
    renderServiceStatusBox(el, res, clean);
  }, 400);
}

function checkCheckoutPincodeServiceability(val) {
  clearTimeout(_checkoutPinTimer);
  const el = document.getElementById('checkoutPinServiceStatus');
  const clean = String(val || '').replace(/\D/g, '');
  if (clean.length < 6) {
    if (el) el.style.display = 'none';
    return;
  }
  if (el) {
    el.style.display = 'block';
    el.className = 'loc-pin-service-status loading';
    el.textContent = 'Checking Shiprocket courier availability...';
  }
  _checkoutPinTimer = setTimeout(async () => {
    const res = await fetchPincodeServiceability(clean);
    renderServiceStatusBox(el, res, clean);
  }, 400);
}

function openLocationModal(initialTab = 'gps') {
  const modal = document.getElementById('locationModal');
  if (!modal) return;
  modal.classList.add('open');
  syncAccountAddresses();
  renderSavedAddressesInModal();
  prefillLocationForm(getSelectedDeliveryAddress());
  switchLocationTab(initialTab);
}

function closeLocationModal() {
  const modal = document.getElementById('locationModal');
  if (modal) modal.classList.remove('open');
}

document.getElementById('locationModal')?.addEventListener('click', e => {
  if (e.target === document.getElementById('locationModal')) closeLocationModal();
});

function switchLocationTab(tab) {
  ['gps', 'map', 'manual'].forEach(t => {
    document.getElementById('locTabBtn-' + t)?.classList.toggle('active', t === tab);
    document.getElementById('locPane-' + t)?.classList.toggle('active', t === tab);
  });
  if (tab === 'map') {
    setTimeout(() => initLocationMap(), 120);
  }
}

function setGpsStatus(msg, type = '') {
  const box = document.getElementById('gpsStatusBox');
  if (!box) return;
  if (!msg) { box.style.display = 'none'; return; }
  box.style.display = 'block';
  box.className = 'loc-status-box' + (type ? ' ' + type : '');
  box.innerHTML = msg;
}

function setLocFormNotice(msg, type = '') {
  const box = document.getElementById('locFormNotice');
  if (!box) return;
  if (!msg) { box.style.display = 'none'; return; }
  box.style.display = 'block';
  box.className = 'loc-status-box' + (type ? ' ' + type : '');
  box.innerHTML = msg;
}

function prefillLocationForm(addr) {
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
  if (!addr) {
    setVal('loc-edit-id', '');
    setVal('loc-name', authUser?.name || '');
    setVal('loc-phone', authUser?.phone || '');
    return;
  }
  setVal('loc-edit-id', addr._id || '');
  setVal('loc-name', addr.name || [addr.firstName, addr.lastName].filter(Boolean).join(' ') || authUser?.name || '');
  setVal('loc-phone', addr.phone || authUser?.phone || '');
  setVal('loc-house', addr.house || '');
  setVal('loc-street', addr.street || addr.line1 || '');
  setVal('loc-area', addr.area || '');
  setVal('loc-landmark', addr.landmark || '');
  setVal('loc-city', addr.city || '');
  setVal('loc-pincode', addr.pincode || '');
  setVal('loc-lat', addr.lat ?? '');
  setVal('loc-lng', addr.lng ?? '');
  const stateSel = document.getElementById('loc-state');
  if (stateSel && addr.state) {
    const match = [...stateSel.options].find(o => o.value.toLowerCase() === String(addr.state).toLowerCase());
    stateSel.value = match ? match.value : 'Other';
  }
  if (addr.pincode && /^\d{6}$/.test(String(addr.pincode))) {
    handleModalPincodeInput(addr.pincode);
  }
}

async function detectCurrentLocation() {
  if (!('geolocation' in navigator)) {
    setGpsStatus('Your browser does not support GPS location detection. Please enter your address manually.', 'error');
    return;
  }
  const btn = document.getElementById('detectGpsBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Detecting Location...'; }
  setGpsStatus('Requesting GPS permission and locating you...', '');

  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      const { latitude, longitude, accuracy } = pos.coords;
      try {
        const res = await apiFetch(`/location/reverse?lat=${encodeURIComponent(latitude)}&lng=${encodeURIComponent(longitude)}`, { timeoutMs: 9000 });
        if (!res.success || !res.address) throw new Error(res.message || 'Could not resolve address');
        const detected = res.address;
        prefillLocationForm({
          ...detected,
          name: authUser?.name || '',
          phone: authUser?.phone || '',
          lat: latitude,
          lng: longitude,
        });
        const accNote = accuracy > 500
          ? ` (GPS accuracy ~${Math.round(accuracy)}m — please double-check your street & pincode)`
          : '';
        setLocFormNotice(`<strong>Location detected!</strong>${accNote} Please verify or add your house/flat number &amp; landmark before confirming.`, 'success');
        setGpsStatus('', '');
        switchLocationTab('manual');
      } catch (err) {
        setGpsStatus(`${safeSanitize(err.message || 'Could not look up address.')} You can pin your spot on the map or enter manually.`, 'error');
      } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="ph ph-crosshair"></i> Use My Current Location'; }
      }
    },
    (err) => {
      if (btn) { btn.disabled = false; btn.innerHTML = '<i class="ph ph-crosshair"></i> Use My Current Location'; }
      const reasons = {
        1: 'Location permission was denied. You can select your location on the map or enter your address manually.',
        2: 'Location information is currently unavailable. Please enter your address manually.',
        3: 'GPS detection timed out. Please try again or enter your address manually.',
      };
      setGpsStatus(reasons[err.code] || 'Could not detect location. Please enter your address manually.', 'error');
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 }
  );
}

function initLocationMap() {
  const container = document.getElementById('locationMapCanvas');
  if (!container) return;
  if (typeof L === 'undefined') {
    const prev = document.getElementById('mapAddressPreview');
    if (prev) prev.textContent = 'Interactive map library is still loading. Please try again or enter your address manually.';
    return;
  }
  const sel = getSelectedDeliveryAddress();
  if (sel?.lat && sel?.lng) {
    _mapSelectedCoords = { lat: Number(sel.lat), lng: Number(sel.lng) };
  }
  if (!_locationMap) {
    _locationMap = L.map('locationMapCanvas', { zoomControl: true }).setView([_mapSelectedCoords.lat, _mapSelectedCoords.lng], 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(_locationMap);

    _locationMarker = L.marker([_mapSelectedCoords.lat, _mapSelectedCoords.lng], { draggable: true }).addTo(_locationMap);
    _locationMarker.on('dragend', () => {
      const ll = _locationMarker.getLatLng();
      updateMapPin(ll.lat, ll.lng);
    });
    _locationMap.on('click', (e) => {
      updateMapPin(e.latlng.lat, e.latlng.lng);
    });
  } else {
    _locationMap.invalidateSize();
  }
}

let _mapRevTimer = null;
function updateMapPin(lat, lng) {
  _mapSelectedCoords = { lat, lng };
  if (_locationMarker) _locationMarker.setLatLng([lat, lng]);
  const prev = document.getElementById('mapAddressPreview');
  if (prev) prev.textContent = 'Looking up address for selected pin...';
  clearTimeout(_mapRevTimer);
  _mapRevTimer = setTimeout(async () => {
    try {
      const res = await apiFetch(`/location/reverse?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`, { timeoutMs: 9000 });
      if (res.success && res.address) {
        _mapLastAddress = { ...res.address, lat, lng };
        if (prev) prev.innerHTML = `<strong>Selected:</strong> ${safeSanitize(res.address.displayName)}`;
      }
    } catch {
      _mapLastAddress = { lat, lng };
      if (prev) prev.textContent = `Pin set (${lat.toFixed(4)}, ${lng.toFixed(4)}). Tap Confirm to enter postal details.`;
    }
  }, 350);
}

async function searchMapLocation() {
  const input = document.getElementById('mapSearchInput');
  const resultsEl = document.getElementById('mapSearchResults');
  const q = (input?.value || '').trim();
  if (q.length < 3) { showToast('Enter at least 3 characters to search'); return; }
  if (resultsEl) { resultsEl.style.display = 'block'; resultsEl.innerHTML = '<div style="padding:8px 10px;font-size:0.8rem;color:var(--text2)">Searching...</div>'; }
  try {
    const res = await apiFetch(`/location/search?q=${encodeURIComponent(q)}`, { timeoutMs: 9000 });
    const list = res.results || [];
    if (!list.length) {
      if (resultsEl) resultsEl.innerHTML = '<div style="padding:8px 10px;font-size:0.8rem;color:var(--text2)">No matching places found in India.</div>';
      return;
    }
    window._mapSearchCache = list;
    if (resultsEl) {
      resultsEl.innerHTML = list.map((item, i) =>
        `<button type="button" class="map-search-result-btn" onclick="selectMapSearchResult(${i})">${safeSanitize(item.displayName)}</button>`
      ).join('');
    }
  } catch (err) {
    if (resultsEl) resultsEl.innerHTML = `<div style="padding:8px 10px;font-size:0.8rem;color:#C92A2A">${safeSanitize(err.message || 'Search unavailable')}</div>`;
  }
}

function selectMapSearchResult(idx) {
  const item = (window._mapSearchCache || [])[idx];
  if (!item || !item.lat || !item.lng) return;
  const resultsEl = document.getElementById('mapSearchResults');
  if (resultsEl) resultsEl.style.display = 'none';
  _mapLastAddress = item;
  _mapSelectedCoords = { lat: item.lat, lng: item.lng };
  if (_locationMap) _locationMap.setView([item.lat, item.lng], 15);
  if (_locationMarker) _locationMarker.setLatLng([item.lat, item.lng]);
  const prev = document.getElementById('mapAddressPreview');
  if (prev) prev.innerHTML = `<strong>Selected:</strong> ${safeSanitize(item.displayName)}`;
}

async function confirmMapLocation() {
  const btn = document.getElementById('confirmMapBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Resolving Address...'; }
  try {
    let resolved = _mapLastAddress;
    if (!resolved || !resolved.city) {
      const res = await apiFetch(`/location/reverse?lat=${encodeURIComponent(_mapSelectedCoords.lat)}&lng=${encodeURIComponent(_mapSelectedCoords.lng)}`, { timeoutMs: 9000 });
      if (res.success && res.address) resolved = { ...res.address, ..._mapSelectedCoords };
    }
    prefillLocationForm({ ...(resolved || _mapSelectedCoords), name: authUser?.name || '', phone: authUser?.phone || '' });
    setLocFormNotice('<strong>Map location selected!</strong> Please confirm or add your house/flat number &amp; landmark.', 'success');
    switchLocationTab('manual');
  } catch {
    prefillLocationForm({ ..._mapSelectedCoords, name: authUser?.name || '', phone: authUser?.phone || '' });
    setLocFormNotice('Please complete your delivery address details below.', '');
    switchLocationTab('manual');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Confirm Map Location →'; }
  }
}

function renderSavedAddressesInModal() {
  const list = getAllSavedAddresses();
  const html = list.length ? `
    <div style="font-size:0.74rem;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:var(--color-muted);margin-bottom:6px">Saved Addresses (${list.length})</div>
    ${list.map((a, i) => `
      <div class="saved-addr-item ${a.isDefault ? 'default' : ''}">
        <div style="min-width:0;flex:1">
          <div style="font-weight:700;font-size:0.86rem;color:var(--color-primary)">
            ${safeSanitize(a.name || a.firstName || 'Saved Address')}
            ${a.isDefault ? '<span style="font-size:0.65rem;background:rgba(201,150,43,0.2);color:#8A6108;padding:1px 6px;border-radius:999px;margin-left:4px">Default</span>' : ''}
          </div>
          <div style="font-size:0.78rem;color:var(--text2);margin-top:2px">
            ${safeSanitize([a.house, a.street || a.line1, a.area, a.city, a.pincode].filter(Boolean).join(', '))}
          </div>
          <div class="saved-addr-actions">
            <button type="button" class="primary" onclick="selectSavedModalAddress(${i})">Deliver Here</button>
            <button type="button" onclick="editSavedModalAddress(${i})">Edit</button>
            ${!a.isDefault && a._id ? `<button type="button" onclick="setDefaultSavedAddress('${a._id}')">Set Default</button>` : ''}
            <button type="button" class="danger" onclick="deleteSavedModalAddress(${i})">Delete</button>
          </div>
        </div>
      </div>`).join('')}` : '';

  const el1 = document.getElementById('savedAddressesModalList');
  if (el1) el1.innerHTML = html;
  const el2 = document.getElementById('gpsSavedQuickList');
  if (el2) el2.innerHTML = html;
}

function selectSavedModalAddress(idx) {
  const addr = getAllSavedAddresses()[idx];
  if (!addr) return;
  setSelectedDeliveryAddress(addr);
  closeLocationModal();
  if (_currentPage === 'checkout') renderCheckout();
  showToast('Delivery location updated!');
}

function editSavedModalAddress(idx) {
  const addr = getAllSavedAddresses()[idx];
  if (!addr) return;
  prefillLocationForm(addr);
  setLocFormNotice('Editing saved address. Click Confirm & Deliver Here to save changes.', '');
  switchLocationTab('manual');
}

async function setDefaultSavedAddress(addressId) {
  if (!authToken || !addressId) return;
  try {
    const res = await apiFetch(`/users/addresses/${encodeURIComponent(addressId)}/default`, { method: 'PATCH' });
    if (res.success) {
      _accountAddresses = res.addresses || [];
      renderSavedAddressesInModal();
      showToast('Default address updated!');
    }
  } catch (err) {
    showToast(err.message || 'Could not update default address');
  }
}

async function deleteSavedModalAddress(idx) {
  const list = getAllSavedAddresses();
  const target = list[idx];
  if (!target) return;
  if (authToken && target._id) {
    try {
      const res = await apiFetch(`/users/addresses/${encodeURIComponent(target._id)}`, { method: 'DELETE' });
      if (res.success) {
        _accountAddresses = res.addresses || [];
        renderSavedAddressesInModal();
        showToast('Address deleted');
      }
    } catch (err) {
      showToast(err.message || 'Could not delete address');
    }
  } else {
    removeSavedAddress(idx);
    renderSavedAddressesInModal();
  }
}

async function submitLocationAddress(e) {
  e.preventDefault();
  setLocFormNotice('', '');
  const editId   = document.getElementById('loc-edit-id')?.value.trim();
  const name     = document.getElementById('loc-name')?.value.trim();
  const phone    = document.getElementById('loc-phone')?.value.replace(/\D/g, '').slice(-10);
  const house    = document.getElementById('loc-house')?.value.trim();
  const street   = document.getElementById('loc-street')?.value.trim();
  const area     = document.getElementById('loc-area')?.value.trim();
  const landmark = document.getElementById('loc-landmark')?.value.trim();
  const city     = document.getElementById('loc-city')?.value.trim();
  const pincode  = document.getElementById('loc-pincode')?.value.replace(/\D/g, '');
  const state    = document.getElementById('loc-state')?.value;
  const lat      = document.getElementById('loc-lat')?.value;
  const lng      = document.getElementById('loc-lng')?.value;
  const shouldSave = Boolean(document.getElementById('loc-save-chk')?.checked);
  const isDefault  = Boolean(document.getElementById('loc-default-chk')?.checked);

  if (!name) return setLocFormNotice('Please enter your full name.', 'error');
  if (!/^\d{10}$/.test(phone)) return setLocFormNotice('Please enter a valid 10-digit Indian mobile number.', 'error');
  if (!house && !street) return setLocFormNotice('Please enter your house/flat number and street.', 'error');
  if (!city) return setLocFormNotice('Please enter your city.', 'error');
  if (!/^\d{6}$/.test(pincode)) return setLocFormNotice('Please enter a valid 6-digit Indian pincode.', 'error');

  const payload = {
    name,
    firstName: name.split(' ')[0],
    lastName: name.split(' ').slice(1).join(' '),
    phone,
    email: authUser?.email || '',
    house,
    street: street || house,
    line1: [house, street].filter(Boolean).join(', '),
    area,
    landmark,
    line2: [area, landmark].filter(Boolean).join(', '),
    city,
    state,
    pincode,
    lat: lat ? Number(lat) : null,
    lng: lng ? Number(lng) : null,
    isDefault,
  };

  const btn = document.getElementById('saveLocSubmitBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Saving...'; }
  try {
    if (shouldSave && authToken) {
      const url = editId ? `/users/addresses/${encodeURIComponent(editId)}` : '/users/addresses';
      const method = editId ? 'PUT' : 'POST';
      const res = await apiFetch(url, { method, body: JSON.stringify(payload) });
      if (res.success && res.addresses) {
        _accountAddresses = res.addresses;
      }
    } else if (shouldSave) {
      saveAddressToLocal(payload);
    }
    setSelectedDeliveryAddress(payload);
    closeLocationModal();
    if (_currentPage === 'checkout') renderCheckout();
    if (_currentPage === 'account') renderAccount();
    showToast(`Delivering to ${city} (${pincode})`);
  } catch (err) {
    setLocFormNotice(err.message || 'Could not save address. Please check your details.', 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Confirm & Deliver Here'; }
  }
}

// ============================================================
// SMART SEARCH (Debounced Suggestions, Recent & Popular)
// ============================================================
let _smartSearchTimer = null;

function getRecentSearches() {
  try { return JSON.parse(localStorage.getItem('swamy_recent_searches') || '[]'); }
  catch { return []; }
}

function saveRecentSearch(q) {
  const clean = String(q || '').trim();
  if (clean.length < 2) return;
  let list = getRecentSearches().filter(x => x.toLowerCase() !== clean.toLowerCase());
  list.unshift(clean);
  localStorage.setItem('swamy_recent_searches', JSON.stringify(list.slice(0, 5)));
}

function renderPopularSearchChips() {
  const row = document.getElementById('popularSearchRow');
  if (!row) return;
  const chips = [
    ...CATEGORIES.slice(0, 3).map(c => c.name),
    ...allProducts.slice(0, 4).map(p => p.name),
  ];
  const unique = [...new Set(chips.filter(Boolean))].slice(0, 6);
  if (!unique.length) {
    row.style.display = 'none';
    return;
  }
  row.style.display = 'flex';
  row.innerHTML = `<span class="pop-chip-label">Popular:</span>` + unique.map(term =>
    `<button type="button" class="pop-chip" onclick="applyPopularSearch('${safeSanitize(term).replace(/'/g, "\\'")}')">${safeSanitize(term)}</button>`
  ).join('');
}

function applyPopularSearch(term) {
  const input = document.getElementById('homeSearchInput');
  if (input) input.value = term;
  saveRecentSearch(term);
  closeSmartSearchDropdown();
  _pendingSearchQuery = term;
  navigate('shop');
}

function clearSmartSearch() {
  const input = document.getElementById('homeSearchInput');
  const clearBtn = document.getElementById('homeSearchClear');
  if (input) { input.value = ''; input.focus(); }
  if (clearBtn) clearBtn.style.display = 'none';
  renderSmartSearchDropdown('');
}

function openSmartSearchDropdown() {
  const q = document.getElementById('homeSearchInput')?.value || '';
  renderSmartSearchDropdown(q);
}

function closeSmartSearchDropdown() {
  document.getElementById('smartSearchDropdown')?.classList.remove('open');
}

function handleSmartSearchInput(val) {
  const clearBtn = document.getElementById('homeSearchClear');
  if (clearBtn) clearBtn.style.display = val.trim() ? 'flex' : 'none';
  clearTimeout(_smartSearchTimer);
  const dd = document.getElementById('smartSearchDropdown');
  if (dd && val.trim() && !allProducts.length) {
    dd.classList.add('open');
    dd.innerHTML = '<div class="skeleton-body"><div class="skeleton skeleton-line" style="width:70%"></div><div class="skeleton skeleton-line" style="width:50%"></div></div>';
  }
  _smartSearchTimer = setTimeout(() => renderSmartSearchDropdown(val), 180);
}

function renderSmartSearchDropdown(rawQuery) {
  const dd = document.getElementById('smartSearchDropdown');
  if (!dd) return;
  const q = String(rawQuery || '').trim().toLowerCase();

  if (!q) {
    const recents = getRecentSearches();
    const popCats = CATEGORIES.slice(0, 5).map(c => c.name);
    if (!recents.length && !popCats.length) {
      dd.classList.remove('open');
      return;
    }
    dd.classList.add('open');
    dd.innerHTML = `
      ${recents.length ? `<div class="ssd-heading">Recent Searches</div><div class="ssd-chips">${recents.map(r => `<button type="button" class="ssd-chip" onclick="applyPopularSearch('${safeSanitize(r).replace(/'/g, "\\'")}')"><i class="ph ph-clock-counter-clockwise"></i> ${safeSanitize(r)}</button>`).join('')}</div>` : ''}
      ${popCats.length ? `<div class="ssd-heading">Browse Categories</div><div class="ssd-chips">${popCats.map(c => `<button type="button" class="ssd-chip" onclick="closeSmartSearchDropdown();filterByCategory('${safeSanitize(c).replace(/'/g, "\\'")}')">${safeSanitize(c)}</button>`).join('')}</div>` : ''}`;
    return;
  }

  const matchedCats = CATEGORIES.filter(c =>
    (c.name || '').toLowerCase().includes(q) ||
    (c.displayHeading || '').toLowerCase().includes(q)
  ).slice(0, 3);
  const matchedProds = dedupeProductsById(allProducts.filter(p =>
    (p.name || '').toLowerCase().includes(q) ||
    getProductCategoryNames(p).some(cn => cn.toLowerCase().includes(q)) ||
    (p.description || '').toLowerCase().includes(q)
  )).slice(0, 5);

  dd.classList.add('open');
  if (!matchedCats.length && !matchedProds.length) {
    dd.innerHTML = `<div style="padding:1rem;text-align:center;color:var(--text2);font-size:0.86rem"><i class="ph ph-magnifying-glass" style="font-size:1.3rem;display:block;margin-bottom:4px;color:var(--color-muted)"></i>No snacks found matching "<strong>${safeSanitize(rawQuery)}</strong>". Try "mixture" or "chips".</div>`;
    return;
  }

  dd.innerHTML = `
    ${matchedCats.length ? `<div class="ssd-heading">Categories</div><div class="ssd-chips">${matchedCats.map(c => `<button type="button" class="ssd-chip" onclick="closeSmartSearchDropdown();filterByCategory('${safeSanitize(c.name).replace(/'/g, "\\'")}')">${safeSanitize(c.name)}</button>`).join('')}</div>` : ''}
    ${matchedProds.length ? `<div class="ssd-heading">Products</div>${matchedProds.map(p => {
      const pid = getProductId(p);
      const price250 = getPriceByWeight(getProductPricePerKg(p), 250);
      return `<button type="button" class="ssd-item" onclick="saveRecentSearch('${safeSanitize(rawQuery).replace(/'/g, "\\'")}');closeSmartSearchDropdown();openProduct('${pid}')">
        ${p.image ? `<img src="${resolveMediaUrl(p.image)}" alt="${productImgAlt(p)}" class="ssd-thumb" loading="lazy" onerror="handleImgFallback(this)"/>` : `<div class="ssd-thumb" style="display:flex;align-items:center;justify-content:center"><i class="ph ph-popcorn"></i></div>`}
        <div class="ssd-info">
          <div class="ssd-name">${safeSanitize(p.name)}</div>
          <div class="ssd-meta">${safeSanitize(p.category || 'Snacks')} · 250g</div>
        </div>
        <div class="ssd-price">₹${price250}</div>
      </button>`;
    }).join('')}` : ''}`;
}

document.addEventListener('click', (e) => {
  const wrap = document.getElementById('smartSearchWrap');
  if (wrap && !wrap.contains(e.target)) closeSmartSearchDropdown();
});

// Boot PWA install banner, location UI & saved account addresses (NEVER auto-requests GPS)
updateLocationHeaderUI();
updateInstallUI();
if (authToken) syncAccountAddresses();
const _initSelAddr = getSelectedDeliveryAddress();
if (_initSelAddr?.pincode && /^\d{6}$/.test(String(_initSelAddr.pincode))) {
  checkHeaderServiceability(_initSelAddr.pincode);
}

// Apply initial hash route ONLY after all modules & constants are initialized
applyHashRoute(window.location.hash, true);
