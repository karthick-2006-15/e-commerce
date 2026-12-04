// ============================================================
// API CONFIG
// ============================================================
const API_BASE = window.location.origin + '/api';
let RAZORPAY_KEY = '';
apiFetch('/config').then(data => { if(data.success && data.razorpayKeyId) RAZORPAY_KEY = data.razorpayKeyId.trim(); }).catch(()=>{});

const FALLBACK_CATEGORIES = [
  { name:'Murukku',  image:'https://images.unsplash.com/photo-1631452180519-c014fe946bc7?w=400&q=80', count:18 },
  { name:'Mixture',  image:'https://images.unsplash.com/photo-1601050690597-df0568f70950?w=400&q=80', count:12 },
  { name:'Sweets',   image:'https://images.unsplash.com/photo-1558618666-fcd25c85cd64?w=400&q=80',    count:22 },
  { name:'Namkeen',  image:'https://images.unsplash.com/photo-1618160702438-9b02ab6515c9?w=400&q=80', count:15 },
  { name:'Chips',    image:'https://images.unsplash.com/photo-1566478989037-eec170784d0b?w=400&q=80', count:10 },
  { name:'Ladoo',    image:'assets/hero-sweets.webp', count:8  },
];
let CATEGORIES = [...FALLBACK_CATEGORIES];



const REVIEWS = [
  { stars: "★★★★★", text: "The Banana Chips are incredibly fresh and crispy! Just the right amount of salt, cooked in pure coconut oil. Tastes just like home.", initials: "PK", name: "Priya K.", location: "Chennai" },
  { stars: "★★★★★", text: "I've ordered their signature mixture several times. The quality is consistently excellent, and the packaging ensures nothing gets crushed during delivery.", initials: "RA", name: "Rahul A.", location: "Bangalore" },
  { stars: "★★★★★", text: "The Mysore Pak melts in your mouth! You can really taste the pure ghee. Swamy Bakery is now my go-to place for all festive sweets.", initials: "SM", name: "Sneha M.", location: "Coimbatore" },
  { stars: "★★★★☆", text: "Very prompt delivery and great customer service. The combo gift packs are perfect for Diwali gifting. Highly recommended!", initials: "VT", name: "Varun T.", location: "Madurai" }
];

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

function handleImgFallback(img, iconClass = 'ph-popcorn') {
  img.style.display = 'none';
  const parent = img.parentElement;
  if (parent && !parent.querySelector('.img-fallback')) {
    const fb = document.createElement('div');
    fb.className = 'img-fallback';
    fb.style.cssText = 'display:flex;align-items:center;justify-content:center;width:100%;height:100%;font-size:2rem;color:var(--brown)';
    fb.innerHTML = `<i class="ph ${iconClass}"></i>`;
    parent.appendChild(fb);
  }
}

// ============================================================
// API HELPER
// ============================================================
async function apiFetch(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (authToken) headers['Authorization'] = 'Bearer ' + authToken;
  const res = await fetch(API_BASE + path, { ...options, headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || `HTTP ${res.status}`);
  }
  return res.json();
}

// ============================================================
// NAVIGATION  (SPA history-aware)
// ============================================================
let _currentPage = 'home';

function navigate(page, opts = {}) {
  // Push a history entry so swipe-back stays inside the app
  if (!opts.fromPopstate) {
    history.pushState({ page }, '', '#' + page);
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
    document.title = 'Swamy Bakery — Freshly Baked Happiness, Delivered';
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
  _pendingSearchQuery = q;
  navigate('shop');
}

// ── Swipe-back / hardware back-button handler ───────────────
let _lastBackPress = 0;

window.addEventListener('popstate', function(e) {
  const state = e.state;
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
    history.pushState({ page: 'home' }, '', '#home');
    navigate('home', { fromPopstate: true });
    showToast('Press back again to exit');
  }
});

// ============================================================
// HOME
// ============================================================
function renderHomeCategories() {
  const catEl = document.getElementById('homeCategories');
  if (!catEl) return;
  catEl.innerHTML = CATEGORIES.map(c =>
    `<div class="category-card" onclick="filterByCategory('${safeSanitize(c.name)}')">
      ${c.image
        ? `<img src="${c.image}" alt="${safeSanitize(c.name)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"/>
           <div style="display:none;width:100%;height:100%;align-items:center;justify-content:center;font-size:3rem;background:var(--cream2);color:var(--brown)"><i class="ph ph-package"></i></div>`
        : `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:3.5rem;background:var(--cream2);color:var(--brown)"><i class="ph ph-package"></i></div>`
      }
      <div class="category-overlay">
        <div class="cat-name">${safeSanitize(c.name)}</div>
        <div class="cat-count">${c.count} item${c.count !== 1 ? 's' : ''}</div>
        <div class="cat-arrow">›</div>
      </div>
    </div>`).join('');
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
  try {
    const res = await fetch(`${API_BASE}/categories`);
    const data = await res.json();
    if (data.categories && data.categories.length) {
      CATEGORIES = data.categories.map(c => ({
        name: c.name, image: c.image || '', emoji: c.emoji || '<i class="ph ph-package"></i>',
        count: allProducts.filter(p => (p.category || '').toLowerCase() === (c.name || '').toLowerCase()).length || 0
      }));
    }
  } catch {}

  renderHomeCategories();

  const revEl = document.getElementById('homeReviews');
  if (revEl) {
    if (REVIEWS.length > 0) {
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
      revEl.innerHTML = `<div style="grid-column: 1 / -1; text-align: center; padding: 2rem; color: var(--text2); background: var(--white); border-radius: var(--r-lg);">Customer reviews will be updated soon!</div>`;
    }
  }

  // Fetch live products from MongoDB
  try {
    const data = await apiFetch('/products');
    if (data.success && data.products && data.products.length) {
      allProducts = data.products;
      CATEGORIES = CATEGORIES.map(c => ({
        ...c,
        count: allProducts.filter(p => (p.category || '').toLowerCase() === (c.name || '').toLowerCase()).length
      }));
      renderHomeCategories();
      renderProductGrid('featuredProducts', data.products.slice(0, 8));

      const offers = data.products.filter(p => p.oldPrice && p.oldPrice > p.price);
      renderProductGrid('specialOffersProducts', (offers.length ? offers : data.products).slice(0, 4));

      const popular = [...data.products].sort((a, b) => (b.reviews || 0) - (a.reviews || 0) || (b.rating || 0) - (a.rating || 0));
      renderProductGrid('popularSnacksProducts', popular.slice(0, 4));

      const newest = [...data.products].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
      renderProductGrid('newArrivalsProducts', newest.slice(0, 4));

      renderRecentlyViewed();
    }
  } catch (err) {
    console.error('Backend fetch failed/timeout', err);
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

// Track selected weight per product card
const cardSelectedWeight = {};

function selectCardWeight(pid, grams, btn) {
  cardSelectedWeight[String(pid)] = grams;
  const card = document.getElementById('card-' + pid);
  if (card) {
    card.querySelectorAll('.weight-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  }
  const p = findProduct(pid);
  if (!p) return;
  const pricePerKg = getProductPricePerKg(p);
  const newPrice = getPriceByWeight(pricePerKg, grams);
  const priceEl = document.getElementById('card-price-' + pid);
  if (priceEl) priceEl.textContent = '₹' + newPrice;
  if (p.oldPrice) {
    const oldPriceEl = document.getElementById('card-oldprice-' + pid);
    if (oldPriceEl) {
      const oldPrice = getPriceByWeight(p.oldPrice, grams);
      oldPriceEl.textContent = '₹' + oldPrice;
      const offEl = document.getElementById('card-off-' + pid);
      if (offEl) { offEl.textContent = Math.round((1 - newPrice / oldPrice) * 100) + '% OFF'; }
      const savEl = document.getElementById('card-savings-' + pid);
      if (savEl) {
        const diff = Math.round(oldPrice - newPrice);
        savEl.textContent = diff > 0 ? 'Save ₹' + diff : '';
        savEl.style.display = diff > 0 ? 'inline-block' : 'none';
      }
    }
  }
}

function addToCartWithWeight(pid, qty = 1) {
  const grams = cardSelectedWeight[String(pid)] || WEIGHT_OPTIONS[0].grams;
  addToCart(pid, qty, grams);
}

function productCard(p) {
  const pid = getProductId(p);
  const wishlisted = wishlist.includes(String(pid));
  const pricePerKg = getProductPricePerKg(p);
  const defaultGrams = WEIGHT_OPTIONS[0].grams; // 250g
  const displayPrice = getPriceByWeight(pricePerKg, defaultGrams);
  const displayOldPrice = p.oldPrice && p.oldPrice > pricePerKg ? getPriceByWeight(p.oldPrice, defaultGrams) : 0;
  const off = displayOldPrice > displayPrice ? Math.round((1 - displayPrice / displayOldPrice) * 100) : 0;
  const savings = off > 0 ? Math.round(displayOldPrice - displayPrice) : 0;

  const hasReviews = Number(p.reviews || 0) > 0 && Number(p.rating || 0) > 0;
  const ratingVal = hasReviews ? Number(p.rating).toFixed(1) : null;
  const stars = hasReviews ? ('★'.repeat(Math.floor(p.rating)) + (p.rating % 1 >= 0.5 ? '½' : '')) : '';

  const outOfStock = p.stock !== undefined && p.stock <= 0;
  const lowStock = !outOfStock && p.stock !== undefined && p.stock <= 10;
  const stockClass = outOfStock ? 'out' : (lowStock ? 'low' : '');
  const stockLabel = outOfStock ? 'Out of Stock' : (lowStock ? `Only ${p.stock} left` : 'In Stock');

  const topBadge = p.badge ? safeSanitize(p.badge) : (off > 0 ? `${off}% OFF` : '');

  return `
  <div class="product-card" id="card-${pid}">
    <div class="product-card-img" onclick="openProduct('${pid}')">
      ${topBadge ? `<div class="product-badge">${topBadge}</div>` : ''}
      ${p.image
        ? `<img src="${p.image}" alt="${safeSanitize(p.name)}" width="400" height="400" loading="lazy" onerror="handleImgFallback(this)" style="object-fit:cover;width:100%;height:100%;"/>`
        : `<div class="img-fallback"><i class="ph ph-popcorn"></i></div>`}
      <div class="product-card-img-overlay"></div>
      <button class="wishlist-btn ${wishlisted ? 'active' : ''}" aria-label="Toggle Wishlist" onclick="toggleWishlist(event,'${pid}')">
        <svg viewBox="0 0 24 24"><path d="M20.84 4.61a5.5 5.5 0 00-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 00-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 000-7.78z"/></svg>
      </button>
    </div>
    <div class="product-card-body">
      <div class="product-rating">
        ${hasReviews
          ? `<span class="stars">${stars}</span><span class="rating-count">${ratingVal} (${p.reviews})</span>`
          : `<span class="product-new-badge"><i class="ph ph-sparkle"></i> New Product</span>`}
      </div>
      <div class="product-top-meta">
        <span class="product-category">${safeSanitize(p.category || 'Snacks')}</span>
        <span class="product-stock-tag ${stockClass}">${stockLabel}</span>
      </div>
      <div class="product-name" onclick="openProduct('${pid}')">${safeSanitize(p.name)}</div>
      <div class="weight-selector">
        ${WEIGHT_OPTIONS.map(w =>
          '<button class="weight-btn ' + (w.grams === defaultGrams ? 'active' : '') + '"'
          + ' onclick="event.stopPropagation();selectCardWeight(\''+ pid +'\','+ w.grams +',this)"'
          + ' data-grams="' + w.grams + '">' + w.label + '</button>'
        ).join('')}
      </div>
      <div class="product-footer">
        <div class="product-price-wrap">
          <div class="product-price-line">
            <span class="product-price" id="card-price-${pid}">₹${displayPrice}</span>
            ${displayOldPrice > displayPrice ? `<span class="product-price-old" id="card-oldprice-${pid}">₹${displayOldPrice}</span>` : ''}
            ${off > 0 ? `<span class="product-discount-pill" id="card-off-${pid}">${off}% OFF</span>` : ''}
          </div>
          ${savings > 0 ? `<div class="product-savings" id="card-savings-${pid}">Save ₹${savings}</div>` : ''}
        </div>
        <button class="add-cart-btn" ${outOfStock ? 'disabled' : ''} onclick="event.stopPropagation();addToCartWithWeight('${pid}')">${outOfStock ? 'Sold Out' : '+ Add'}</button>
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
// SHOP
// ============================================================
let _pendingCategoryFilter = null;

async function renderShop() {
  try {
    const res = await fetch(`${API_BASE}/categories`);
    const data = await res.json();
    if (data.categories && data.categories.length) {
      CATEGORIES = data.categories.map(c => ({ name: c.name, image: c.image || '', emoji: c.emoji || '<i class="ph ph-package"></i>', count: 0 }));
    }
  } catch {}

  const chipsEl = document.getElementById('shopCategoryChips');
  if (chipsEl) {
    const activeCat = _pendingCategoryFilter || 'All';
    const catNames = ['All', ...CATEGORIES.map(c => c.name)];
    chipsEl.innerHTML = catNames.map(name =>
      `<button class="chip ${activeCat.toLowerCase() === name.toLowerCase() ? 'active' : ''}" onclick="setCategoryFilter('${safeSanitize(name)}', this)">${safeSanitize(name)}</button>`
    ).join('');
  }

  const catFiltersEl = document.getElementById('categoryFilters');
  if (catFiltersEl) {
    catFiltersEl.innerHTML = CATEGORIES.map(c =>
      `<div class="filter-option">
        <input type="checkbox" id="cat_${c.name}" ${(!_pendingCategoryFilter || _pendingCategoryFilter === c.name) ? 'checked' : ''} onchange="applyFilters()"/>
        <label for="cat_${c.name}">${c.name}</label>
      </div>`).join('');
  }

  try {
    const data = await apiFetch('/products');
    if (data.success && data.products) {
      allProducts = data.products;
      if (_pendingCategoryFilter) {
        const target = _pendingCategoryFilter.toLowerCase();
        shopProductsFiltered = allProducts.filter(p => (p.category || '').toLowerCase() === target && p.price <= maxPrice);
        _pendingCategoryFilter = null;
      } else if (_pendingSearchQuery !== null) {
        const q = _pendingSearchQuery.toLowerCase();
        const shopSearch = document.querySelector('#page-shop input[type="search"], #page-shop input[placeholder*="Search"]');
        if (shopSearch) shopSearch.value = _pendingSearchQuery;
        shopProductsFiltered = q
          ? allProducts.filter(p => p.name.toLowerCase().includes(q) || (p.category || '').toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q))
          : [...data.products];
        _pendingSearchQuery = null;
      } else {
        shopProductsFiltered = [...data.products];
      }
      renderShopGrid();
    }
  } catch (err) {
    console.error('Backend fetch failed in shop', err);
  }
}

function renderShopGrid() {
  renderProductGrid('shopProducts', shopProductsFiltered);
  const countEl = document.getElementById('shopCount');
  if (countEl) countEl.textContent = `Showing ${shopProductsFiltered.length} snack${shopProductsFiltered.length !== 1 ? 's' : ''}`;
}

function applyFilters() {
  const checkedCats = [...document.querySelectorAll('[id^="cat_"]:checked')].map(el => el.id.replace('cat_','').toLowerCase());
  shopProductsFiltered = allProducts.filter(p => checkedCats.includes((p.category || '').toLowerCase()) && p.price <= maxPrice);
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
  // Update UI active state
  document.querySelectorAll('#shopCategoryChips .chip').forEach(el => el.classList.remove('active'));
  if (btnElement) btnElement.classList.add('active');

  if (cat === 'All') {
    shopProductsFiltered = allProducts.filter(p => p.price <= maxPrice);
  } else {
    const target = cat.toLowerCase();
    shopProductsFiltered = allProducts.filter(p => (p.category || '').toLowerCase() === target && p.price <= maxPrice);
  }
  renderShopGrid();
}
function searchProducts(query) {
  const q = (query || '').toLowerCase().trim();
  if (!q) {
    shopProductsFiltered = [...allProducts];
  } else {
    shopProductsFiltered = allProducts.filter(p =>
      p.name.toLowerCase().includes(q) ||
      (p.category || '').toLowerCase().includes(q) ||
      (p.description || '').toLowerCase().includes(q)
    );
  }
  renderShopGrid();
}

function filterByCategory(cat) {
  _pendingCategoryFilter = cat;
  navigate('shop');
}

// ============================================================
// PRODUCT DETAIL
// ============================================================
async function openProduct(pid, opts = {}) {
  currentQty = 1;
  currentDetailWeight = 250;
  let p = allProducts.find(x => String(x._id || x.id) === String(pid));
  if (!p) {
    try {
      const data = await apiFetch('/products/' + pid);
      if (data.success) p = data.product;
    } catch {}
  }
  if (!p) return;
  currentProduct = p;
  
  // Track recently viewed
  let recent = JSON.parse(localStorage.getItem('swamy_recent') || '[]');
  recent = recent.filter(id => id !== String(pid));
  recent.unshift(String(pid));
  if(recent.length > 8) recent.pop();
  localStorage.setItem('swamy_recent', JSON.stringify(recent));

  if (!opts.fromPopstate) {
    history.pushState({ page: 'product', pid: String(pid) }, '', '#product-' + pid);
  }
  _currentPage = 'product';
  document.querySelectorAll('.page').forEach(pg => pg.classList.remove('active'));
  const el = document.getElementById('page-product');
  if (el) el.classList.add('active');
  window.scrollTo(0, 0);
  updateCartBadge();

  // Populate Breadcrumbs
  document.getElementById('pdpBreadcrumbs').innerHTML =
    `<a onclick="navigate('home')">Home</a> <span style="margin:0 5px">/</span> <a onclick="navigate('shop')">Shop</a> <span style="margin:0 5px">/</span> ${p.name}`;

  // Image
  const mainImg = document.getElementById('pdpMainImg');
  if (mainImg) {
    const fallbackEl = mainImg.parentElement.querySelector('.pdp-img-fallback');
    if (fallbackEl) fallbackEl.remove();
    if (p.image) {
      mainImg.style.display = 'block';
      mainImg.src = p.image;
      mainImg.onerror = function() {
        this.style.display = 'none';
        if (!this.parentElement.querySelector('.pdp-img-fallback')) {
          const fb = document.createElement('div');
          fb.className = 'pdp-img-fallback';
          fb.style.cssText = 'display:flex;align-items:center;justify-content:center;height:100%;font-size:4rem;color:var(--text2)';
          fb.innerHTML = '<i class="ph ph-popcorn"></i>';
          this.parentElement.appendChild(fb);
        }
      };
    } else {
      mainImg.style.display = 'none';
      const fb = document.createElement('div');
      fb.className = 'pdp-img-fallback';
      fb.style.cssText = 'display:flex;align-items:center;justify-content:center;height:100%;font-size:4rem;color:var(--text2)';
      fb.innerHTML = '<i class="ph ph-popcorn"></i>';
      mainImg.parentElement.appendChild(fb);
    }
  }

  // Info
  document.getElementById('pdpName').textContent = p.name;

  const hasReviews = Number(p.reviews || 0) > 0 && Number(p.rating || 0) > 0;
  if (hasReviews) {
    const ratingVal = Number(p.rating).toFixed(1);
    document.getElementById('pdpRating').innerHTML = '<span style="color:var(--color-accent)">' + '★'.repeat(Math.floor(p.rating)) + (p.rating % 1 >= 0.5 ? '½' : '') + '</span> ' + ratingVal;
    document.getElementById('pdpReviewCount').textContent = `(${p.reviews} Review${p.reviews === 1 ? '' : 's'})`;
  } else {
    document.getElementById('pdpRating').innerHTML = '<span class="product-new-badge"><i class="ph ph-sparkle"></i> New Product</span>';
    document.getElementById('pdpReviewCount').textContent = 'No reviews yet';
  }

  document.getElementById('pdpDesc').textContent = p.description || 'Freshly made in our kitchen, packed with care and delivered to your door.';

  // Pricing & Weights
  renderPdpPricing();
  
  const wOpts = document.getElementById('pdpWeightOptions');
  wOpts.innerHTML = WEIGHT_OPTIONS.map(w => 
    `<button class="weight-btn ${w.grams === 250 ? 'active' : ''}" onclick="selectPdpWeight(${w.grams}, this)">${w.label}</button>`
  ).join('');

  // Qty
  document.getElementById('pdpQtyDisplay').textContent = '1';

  // Stock badge from MongoDB product.stock
  const stockBadge = document.getElementById('pdpStockBadge');
  const outOfStock = p.stock !== undefined && p.stock <= 0;
  if (stockBadge) {
    stockBadge.className = 'pdp-stock-badge' + (outOfStock ? ' out' : (p.stock !== undefined && p.stock <= 10 ? ' low' : ''));
    stockBadge.textContent = outOfStock ? 'Out of Stock' : (p.stock !== undefined && p.stock <= 10 ? `Only ${p.stock} left` : 'In Stock');
  }

  // Ingredients & Allergen Info from MongoDB
  const ingTab = document.getElementById('pdpTabIngredients');
  if (ingTab) {
    const ingText = p.ingredients ? safeSanitize(p.ingredients) : 'Prepared fresh with traditional ingredients (contact store for specific batch details).';
    ingTab.innerHTML = `
      <p><strong>Ingredients:</strong> ${ingText}</p>
      <p><strong>Allergen Info:</strong> Prepared in a kitchen that handles nuts, dairy (ghee/milk), and wheat/gram flour.</p>
      <p><strong>Storage:</strong> Store in a cool, dry, airtight container.</p>`;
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
  wishBtn.innerHTML = wishlist.includes(String(pid)) ? '<i class="ph-fill ph-heart" style="color:var(--orange)"></i>' : '<i class="ph ph-heart"></i>';
  wishBtn.onclick = (e) => toggleWishlist(e, String(pid));

  // Reviews Tab
  const reviewsList = document.getElementById('pdpReviewsList');
  if (hasReviews && REVIEWS && REVIEWS.length) {
    reviewsList.innerHTML = `<div class="review-card" style="margin-bottom:1rem">
      <div class="review-stars" style="color:var(--color-accent);margin-bottom:0.4rem">${'★'.repeat(Math.round(p.rating || 5))}</div>
      <p class="review-text" style="font-size:0.9rem;margin-bottom:0.4rem">Rated ${Number(p.rating).toFixed(1)}/5 across ${p.reviews} verified customer order${p.reviews === 1 ? '' : 's'}.</p>
    </div>`;
  } else {
    reviewsList.innerHTML = '<div style="padding:1rem;background:var(--color-surface);border-radius:var(--r);color:var(--text2);font-size:0.9rem">No customer reviews yet for this product. Be the first to review after your order!</div>';
  }

  // Frequently Bought Together (complementary items from other categories)
  const fbtSec = document.getElementById('pdpFbtSection');
  const fbt = allProducts.filter(x => String(x._id || x.id) !== String(pid) && x.category !== p.category).slice(0, 4);
  if (fbtSec) {
    if (fbt.length) {
      fbtSec.style.display = 'block';
      renderProductGrid('pdpFrequentlyBought', fbt);
    } else {
      fbtSec.style.display = 'none';
    }
  }

  // Related Products
  const related = allProducts.filter(x => x.category === p.category && String(x._id||x.id) !== String(pid)).slice(0, 4);
  renderProductGrid('pdpRelatedProducts', related);
  
  // Inject SEO JSON-LD
  injectProductSchema(p);
}

function updatePdpQty(delta) {
  currentQty = Math.max(1, Math.min(10, currentQty + delta));
  const el = document.getElementById('pdpQtyDisplay');
  if (el) el.textContent = currentQty;
  renderPdpPricing();
}

function selectPdpWeight(grams, btn) {
  currentDetailWeight = grams;
  document.querySelectorAll('#pdpWeightOptions .weight-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  renderPdpPricing();
}

function renderPdpPricing() {
  if(!currentProduct) return;
  const pricePerKg = getProductPricePerKg(currentProduct);
  const newPrice = getPriceByWeight(pricePerKg, currentDetailWeight);
  document.getElementById('pdpPrice').textContent = `₹${newPrice}`;
  const stickyPriceEl = document.getElementById('pdpStickyPrice');
  if (stickyPriceEl) stickyPriceEl.textContent = `₹${newPrice * currentQty}`;
  const stickyMetaEl = document.getElementById('pdpStickyMeta');
  if (stickyMetaEl) {
    const wLabel = currentDetailWeight >= 1000 ? (currentDetailWeight / 1000) + 'kg' : currentDetailWeight + 'g';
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

// SEO JSON-LD Injection
function injectProductSchema(p) {
  let script = document.getElementById('schema-product');
  if(!script) {
    script = document.createElement('script');
    script.type = 'application/ld+json';
    script.id = 'schema-product';
    document.head.appendChild(script);
  }
  const price = getProductPricePerKg(p);
  const schema = {
    "@context": "https://schema.org/",
    "@type": "Product",
    "name": p.name,
    "image": p.image || window.location.origin + "/assets/placeholder.jpg",
    "description": p.description || "Freshly made snacks",
    "brand": { "@type": "Brand", "name": "Swamy Bakery" },
    "offers": {
      "@type": "Offer",
      "url": window.location.href,
      "priceCurrency": "INR",
      "price": price,
      "availability": "https://schema.org/InStock"
    }
  };
  script.textContent = JSON.stringify(schema);
  document.title = `${p.name} | Swamy Bakery`;
}

// ============================================================
// CART
// ============================================================
function findProduct(pid) {
  return allProducts.find(p => String(p._id||p.id) === String(pid));
}

function addToCart(pid, qty = 1, weightGrams = 250) {
  const p = findProduct(pid);
  if (p && p.stock !== undefined && p.stock <= 0) {
    showToast('Sorry, this item is currently out of stock');
    return;
  }
  const pricePerKg = p ? getProductPricePerKg(p) : 0;
  const computedPrice = getPriceByWeight(pricePerKg, weightGrams);
  const key = String(pid) + '_' + weightGrams;
  const maxAllowed = p && p.stock !== undefined ? Math.min(10, p.stock) : 10;
  const existing = cart.find(c => c.key === key);
  if (existing) existing.qty = Math.min(maxAllowed, existing.qty + qty);
  else cart.push({ key, id: String(pid), weight: weightGrams, price: computedPrice, qty: Math.min(maxAllowed, qty) });
  saveCart();
  showToast('Added to cart! <i class="ph ph-shopping-cart"></i>');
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

function updateCartBadge() {
  const total = cart.reduce((s,c) => s + c.qty, 0);
  const el = document.getElementById('cartBadge');
  if (el) el.textContent = total;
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
  const delivery = subtotal >= 499 ? 0 : 49;
  const discount = appliedCoupon ? appliedCoupon.discount : 0;
  const totalSavings = productSavings + discount + (delivery === 0 && subtotal > 0 ? 49 : 0);
  const total    = Math.max(0, subtotal - discount) + delivery;
  return { subtotal, delivery, discount, productSavings, totalSavings, total };
}

function renderCart() {
  const el = document.getElementById('cartLayout');
  if (!el) return;
  if (cart.length === 0) {
    el.innerHTML = `<div style="grid-column:1/-1"><div class="empty-state"><div class="empty-icon"><i class="ph ph-shopping-cart"></i></div><h3>Your cart is empty</h3><p>Add some freshly made snacks!</p><button class="btn-primary" onclick="navigate('shop')">Browse Snacks →</button></div></div>`;
    return;
  }
  const { subtotal, delivery, discount, productSavings, totalSavings, total } = getCartTotals();
  const freePct = Math.min(100, Math.round((subtotal / 499) * 100));
  el.innerHTML = `
    <div class="cart-items">
      <div class="free-delivery-bar">
        ${delivery === 0
          ? `<span><i class="ph-fill ph-check-circle" style="color:var(--color-success)"></i> You unlocked <strong>FREE Delivery</strong> (saved ₹49)!</span>`
          : `<span>Add <strong>₹${499 - subtotal}</strong> more to unlock <strong>FREE Delivery</strong></span>`}
        <div class="free-delivery-track"><div class="free-delivery-fill" style="width:${freePct}%"></div></div>
      </div>
      <h3 style="font-size:1rem;font-weight:700;color:var(--brown);margin-bottom:1rem;padding-bottom:0.7rem;border-bottom:1px solid var(--cream2)">${cart.length} Item${cart.length>1?'s':''}</h3>
      ${cart.map(c => {
        const p = findProduct(c.id);
        if (!p) return '';
        return `<div class="cart-item">
          <div class="cart-item-img" onclick="openProduct('${p._id || p.id}')" style="cursor:pointer">
            ${p.image ? `<img src="${p.image}" alt="${safeSanitize(p.name)}" loading="lazy" onerror="handleImgFallback(this)"/>` : '<div style="display:flex;align-items:center;justify-content:center;font-size:2rem;width:100%;height:100%"><i class="ph ph-popcorn"></i></div>'}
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
    <div class="cart-sticky-checkout">
      <div>
        <div style="font-size:0.72rem;color:var(--text2)">${totalSavings > 0 ? `Saving ₹${totalSavings} · ` : ''}Total Payable</div>
        <div style="font-size:1.15rem;font-weight:700;color:var(--color-primary)">₹${total}</div>
      </div>
      <button class="btn-primary" style="flex:1;padding:12px 18px" onclick="navigate('checkout')">Checkout →</button>
    </div>`;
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
    appliedCoupon = { code: data.code, discount: data.discount };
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
      ann.innerHTML = `<span><i class="ph ph-sparkle"></i> Use code <strong>${safeSanitize(c.code)}</strong> for ${label} · Free Delivery Above ₹499</span>`;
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
  const addr = getSavedAddresses()[idx];
  if (!addr) return;
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
  setVal('ch-fname', addr.firstName);
  setVal('ch-lname', addr.lastName);
  setVal('ch-phone', addr.phone);
  setVal('ch-email', addr.email);
  setVal('ch-addr1', addr.line1);
  setVal('ch-addr2', addr.line2);
  setVal('ch-city', addr.city);
  setVal('ch-pin', addr.pincode);
  setVal('ch-state', addr.state);
  showToast('Saved address filled!');
}

function renderCheckout() {
  if (cart.length === 0) { navigate('shop'); return; }
  const { subtotal, delivery, discount, total } = getCartTotals();
  const savedAddrs = getSavedAddresses();
  document.getElementById('checkoutLayout').innerHTML = `
    <div>
      <div class="form-card">
        <h3>Delivery Address</h3>
        ${savedAddrs.length ? `
          <div style="margin-bottom:1rem">
            <label style="font-size:0.78rem;font-weight:700;color:var(--text2);display:block;margin-bottom:6px">Saved Addresses</label>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              ${savedAddrs.map((a, i) => `<button type="button" class="btn-outline btn-sm" onclick="applySavedAddress(${i})">${safeSanitize(a.firstName)} · ${safeSanitize(a.pincode)}</button>`).join('')}
            </div>
          </div>` : ''}
        <div class="form-row">
          <div class="form-group"><label>First Name *</label><input type="text" id="ch-fname" placeholder="Ramu" value="${safeSanitize(authUser?.name?.split(' ')[0]||'')}"/></div>
          <div class="form-group"><label>Last Name</label><input type="text" id="ch-lname" placeholder="Swamy" value="${safeSanitize(authUser?.name?.split(' ').slice(1).join(' ')||'')}"/></div>
        </div>
        <div class="form-group"><label>Phone *</label><input type="tel" id="ch-phone" placeholder="9876543210" maxlength="10" value="${safeSanitize(authUser?.phone||'')}"/></div>
        <div class="form-group"><label>Email *</label><input type="email" id="ch-email" placeholder="you@email.com" value="${safeSanitize(authUser?.email||'')}"/></div>
        <div class="form-group"><label>Address Line 1 *</label><input type="text" id="ch-addr1" placeholder="House/Flat no., Street name"/></div>
        <div class="form-group"><label>Address Line 2</label><input type="text" id="ch-addr2" placeholder="Area, Landmark (optional)"/></div>
        <div class="form-row">
          <div class="form-group"><label>City</label><input type="text" id="ch-city" value="Chennai"/></div>
          <div class="form-group"><label>Pincode *</label><input type="text" id="ch-pin" placeholder="600001" maxlength="6" inputmode="numeric"/></div>
        </div>
        <div class="form-group"><label>State</label>
          <select id="ch-state"><option>Tamil Nadu</option><option>Karnataka</option><option>Andhra Pradesh</option><option>Kerala</option></select>
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:0.85rem;color:var(--text2);cursor:pointer">
          <input type="checkbox" id="ch-save-addr" checked style="accent-color:var(--color-cta)"/> Save address for faster checkout
        </label>
      </div>

      <div class="form-card">
        <h3>Payment Method</h3>
        <div class="payment-options">
          <label class="payment-option selected" onclick="selectPayMethod('online', this)">
            <input type="radio" name="pay" value="online" checked/>
            <div class="payment-icon"><i class="ph ph-credit-card"></i></div>
            <div><div class="payment-label">UPI / Online Payment</div><div class="payment-sub">GPay, PhonePe, Card — via Razorpay</div></div>
          </label>
          <label class="payment-option" onclick="selectPayMethod('cod', this)">
            <input type="radio" name="pay" value="cod"/>
            <div class="payment-icon"><i class="ph ph-money"></i></div>
            <div><div class="payment-label">Cash on Delivery (COD)</div><div class="payment-sub">Pay when your snacks arrive</div></div>
          </label>
        </div>
      </div>
    </div>
    <div class="cart-summary" style="position:sticky;top:80px">
      <h3 style="font-size:1rem;font-weight:700;color:var(--brown);margin-bottom:1.2rem;padding-bottom:0.8rem;border-bottom:1px solid var(--cream2)">Order Summary</h3>
      ${cart.map(c => {
        const p = findProduct(c.id);
        if (!p) return '';
        return `<div style="display:flex;gap:10px;align-items:center;margin-bottom:0.8rem">
          <div style="width:40px;height:40px;border-radius:8px;overflow:hidden;flex-shrink:0;background:var(--cream2)">
            ${p.image ? `<img src="${p.image}" alt="${p.name}" loading="lazy" style="width:100%;height:100%;object-fit:cover"/>` : '<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:1.2rem"><i class="ph ph-popcorn"></i></div>'}
          </div>
          <div style="flex:1;min-width:0"><div style="font-size:0.88rem;font-weight:600;color:var(--brown);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${p.name}</div><div style="font-size:0.75rem;color:var(--text2)">${c.weight >= 1000 ? (c.weight/1000)+'kg' : (c.weight||250)+'g'} × ${c.qty}</div></div>
          <div style="font-weight:600;color:var(--brown);font-size:0.9rem;flex-shrink:0">₹${(c.price||p.price)*c.qty}</div>
        </div>`;
      }).join('')}
      <div style="border-top:1px solid var(--cream2);padding-top:0.8rem;margin-top:0.5rem">
        <div class="summary-row"><span>Subtotal</span><span>₹${subtotal}</span></div>
        ${discount > 0 ? `<div class="summary-row" style="color:green;font-weight:600"><span>Discount (${appliedCoupon.code})</span><span>−₹${discount}</span></div>` : ''}
        <div class="summary-row"><span>Delivery</span><span>${delivery===0?'<span style="color:green;font-weight:600">FREE</span>':'₹'+delivery}</span></div>
        <div class="summary-row total"><span>Total to Pay</span><span>₹${total}</span></div>
      </div>
      <button class="btn-primary" id="placeOrderBtn" style="width:100%;justify-content:center;margin-top:1.2rem;height:50px" onclick="placeOrder()">Pay ₹${total}</button>
      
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
}

function selectSlot(el, slot) {
  document.querySelectorAll('.slot-option').forEach(s => s.classList.remove('selected'));
  el.classList.add('selected');
  selectedSlot = slot;
}

let _selectedPayMethod = 'online';
function selectPayMethod(method, el) {
  _selectedPayMethod = method;
  document.querySelectorAll('.payment-option').forEach(o => o.classList.remove('selected'));
  if (el) el.classList.add('selected');
}

async function placeOrder() {
  const addr = {
    firstName: document.getElementById('ch-fname')?.value.trim(),
    lastName:  document.getElementById('ch-lname')?.value.trim(),
    phone:     document.getElementById('ch-phone')?.value.trim(),
    email:     document.getElementById('ch-email')?.value.trim(),
    line1:     document.getElementById('ch-addr1')?.value.trim(),
    line2:     document.getElementById('ch-addr2')?.value.trim(),
    city:      document.getElementById('ch-city')?.value.trim(),
    pincode:   document.getElementById('ch-pin')?.value.trim(),
    state:     document.getElementById('ch-state')?.value,
  };
  if (!addr.firstName)                          { showToast('Please enter your first name'); return; }
  if (!addr.phone || !/^\d{10}$/.test(addr.phone)) { showToast('Please enter a valid 10-digit phone'); return; }
  if (!addr.email || !addr.email.includes('@')) { showToast('Please enter a valid email'); return; }
  if (!addr.line1)                              { showToast('Please enter your delivery address'); return; }
  if (!addr.pincode || !/^\d{6}$/.test(addr.pincode)) { showToast('Please enter a valid 6-digit pincode'); return; }
  if (document.getElementById('ch-save-addr')?.checked) saveAddressToLocal(addr);
  const { total } = getCartTotals();
  if (_selectedPayMethod === 'cod') {
    await submitOrder(addr, 'cod');
    return;
  }
  openRazorpay(total, addr);
}

async function openRazorpay(amount, addr) {
  const btn = document.getElementById('placeOrderBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Processing...'; }

  try {
    const { total } = getCartTotals();
    const orderData = {
      items: cart.map(c => ({ id: c.id, qty: c.qty, weight: c.weight })),
      address: addr,
      deliverySlot: selectedSlot,
      couponCode: appliedCoupon ? appliedCoupon.code : null,
      idempotencyKey: getCheckoutIdempotencyKey()
    };

    const res = await apiFetch('/payments/create-order', {
      method: 'POST',
      body: JSON.stringify({ orderData })
    });
    
    if (!res.success) {
      throw new Error(res.message || 'Failed to create payment order');
    }

    const options = {
      key: res.razorpayKeyId || RAZORPAY_KEY,
      amount: (res.amount || total) * 100,
      currency: 'INR',
      name: 'Swamy Bakery',
      description: 'Snacks Order',
      order_id: res.razorpayOrderId,
      handler: async (response) => {
        showToast('Payment successful! Verifying...');
        try {
          const verifyRes = await apiFetch('/orders', {
            method: 'POST',
            body: JSON.stringify({
              payment: {
                method: 'online',
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_order_id: response.razorpay_order_id,
                razorpay_signature: response.razorpay_signature
              },
              mongoOrderId: res.mongoOrderId
            })
          });
          const placedOrder = verifyRes.order || { orderId: res.mongoOrderId, status: 'confirmed', address: addr, total };
          const savedId = placedOrder.id || placedOrder.orderId || res.mongoOrderId;
          if (savedId) {
            localStorage.setItem('swamy_last_order', String(savedId));
            localStorage.setItem('swamy_last_order_data', JSON.stringify(placedOrder));
            addToLocalOrderHistory(placedOrder);
          }
          cart = []; appliedCoupon = null; saveCart();
          navigate('order-success');
          setTimeout(() => renderOrderSuccess(placedOrder), 100);
        } catch (vErr) {
          showToast('Verification error: ' + vErr.message);
          if (btn) { btn.disabled = false; btn.textContent = 'Pay ₹' + total; }
        }
      },
      prefill: { name: addr.firstName + ' ' + addr.lastName, email: addr.email, contact: addr.phone },
      theme: { color: '#D9480F' },
      modal: { 
        ondismiss: () => {
          showToast('Payment cancelled. Order saved as Pending.');
          if (btn) { btn.disabled = false; btn.textContent = 'Pay ₹' + total; }
        } 
      },
    };
    const rzp = new Razorpay(options);
    rzp.on('payment.failed', (resp) => {
      const reason = resp?.error?.description || resp?.error?.reason || 'Payment failed. Please try again.';
      showToast('Payment Failed: ' + reason);
      if (btn) { btn.disabled = false; btn.textContent = 'Pay ₹' + total; }
    });
    rzp.open();
  } catch (err) {
    showToast('Payment Error: ' + err.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Pay ₹' + amount; }
  }
}

async function submitOrder(addr, paymentMethod, paymentData = null) {
  const btn = document.getElementById('placeOrderBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Placing Order...'; }
  const { subtotal, delivery, total } = getCartTotals();
  
  let paymentPayload = { method: paymentMethod };
  if (paymentMethod === 'online' && paymentData) {
    paymentPayload = { ...paymentPayload, ...paymentData };
  }

  const orderData = {
    items: cart.map(c => {
      const p = findProduct(c.id);
      return { id: c.id, name: p?.name||'', price: c.price||p?.price||0, qty: c.qty, image: p?.image||'', weight: c.weight >= 1000 ? (c.weight/1000)+'kg' : (c.weight||250)+'g' };
    }),
    address: addr,
    payment: paymentPayload,
    deliverySlot: selectedSlot,
    subtotal, deliveryCharge: delivery, total,
  };
  try {
    const data = await apiFetch('/orders', { method: 'POST', body: JSON.stringify(orderData) });
    if (data.success) {
      const placedOrder = data.order || { ...orderData, id: data.orderId, status: 'confirmed' };
      const savedId = placedOrder.id || placedOrder.orderId || data.orderId || '';
      if (savedId) {
        localStorage.setItem('swamy_last_order', String(savedId));
        localStorage.setItem('swamy_last_order_data', JSON.stringify(placedOrder));
        addToLocalOrderHistory(placedOrder);
      }
      cart = []; saveCart();
      navigate('order-success');
      setTimeout(() => renderOrderSuccess(placedOrder), 100);
    } else {
      showToast('Order failed: ' + (data.message || 'Please try again'));
      if (btn) { btn.disabled = false; btn.textContent = 'Place Order →'; }
    }
  } catch {
    showToast('Cannot connect to server. Please check your connection.');
    if (btn) { btn.disabled = false; btn.textContent = 'Place Order →'; }
  }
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
async function renderMyOrders() {
  showOrdersList();
  const listEl = document.getElementById('myOrdersList');
  listEl.innerHTML = `<div class="empty-state"><div class="spinner" style="border-top-color:var(--orange);border-color:var(--cream2);width:28px;height:28px;margin:0 auto 1rem"></div><p style="color:var(--text2)">Loading your orders...</p></div>`;
  // Render local orders immediately
  let orders = getLocalOrderHistory();
  if (orders.length > 0) {
    renderOrderListHTML(listEl, orders);
  }

  if (authToken) {
    try {
      const data = await apiFetch('/orders/my-orders');
      if (data.success && data.orders) {
        orders = data.orders;
        renderOrderListHTML(listEl, orders);
      }
    } catch (err) {
      console.warn('Backend fetch failed for orders, using local history');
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
          ${thumb ? `<img src="${thumb}" alt="Order" loading="lazy" onerror="handleImgFallback(this)"/>` : '<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:1.5rem"><i class="ph ph-popcorn"></i></div>'}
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
  contentEl.innerHTML = `<div style="text-align:center;padding:3rem"><div class="spinner" style="border-top-color:var(--orange);border-color:var(--cream2);width:28px;height:28px;margin:0 auto 1rem"></div><p style="color:var(--text2)">Loading order details...</p></div>`;
  const history = getLocalOrderHistory();
  const cachedMatch = history.find(o => String(o.id || o.orderId) === String(orderId)) || null;
  let order = null;
  try {
    let qs = '';
    if (!authToken && cachedMatch?.address?.phone) {
      qs = '?phone=' + encodeURIComponent(cachedMatch.address.phone);
    } else if (!authToken && cachedMatch?.address?.email) {
      qs = '?email=' + encodeURIComponent(cachedMatch.address.email);
    }
    const data = await apiFetch('/orders/' + orderId + qs);
    if (data.success) order = data.order;
  } catch {}
  if (!order) {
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
      <div><div style="font-size:0.7rem;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--color-cta)">Payment</div><div style="font-size:0.9rem;font-weight:600;color:var(--brown)">${safeSanitize((o.payment?.method||'cod').toUpperCase())}</div></div>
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
            <div><i class="ph ph-credit-card"></i> Payment: <strong style="color:var(--brown)">${(order.payment?.method||'cod').toUpperCase()}</strong></div>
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
function toggleAccountSection(sec) {
  _accountSection = _accountSection === sec ? null : sec;
  renderAccount();
}

function renderAccount() {
  const el = document.getElementById('accountContent');
  if (!el) return;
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
            <div style="font-size:0.82rem;color:var(--text2);word-break:break-word">${safeSanitize(authUser.email)}${authUser.phone ? ' · ' + safeSanitize(authUser.phone) : ''}</div>
          ` : `
            <div style="font-size:1.05rem;font-weight:700;color:var(--color-primary)">Welcome to Swamy Bakery</div>
            <div style="font-size:0.82rem;color:var(--text2)">Sign in to sync orders &amp; faster checkout</div>
          `}
        </div>
        ${!authUser ? `<button class="btn-primary btn-sm" onclick="openLogin()">Login</button>` : ''}
      </div>
    </div>

    <div class="account-menu-grid">
      <button type="button" class="account-menu-card" onclick="toggleAccountSection('profile')">
        <div class="account-menu-icon"><i class="ph ph-user-circle"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">My Profile</div>
          <div class="account-menu-sub">${authUser ? safeSanitize(authUser.email) : 'Sign in or create account'}</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      <button type="button" class="account-menu-card" onclick="navigate('myorders')">
        <div class="account-menu-icon"><i class="ph ph-package"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">My Orders</div>
          <div class="account-menu-sub">Track shipments &amp; order history</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      <button type="button" class="account-menu-card" onclick="toggleAccountSection('addresses')">
        <div class="account-menu-icon"><i class="ph ph-map-pin"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Saved Addresses</div>
          <div class="account-menu-sub">${savedAddrs.length} saved address${savedAddrs.length === 1 ? '' : 'es'}</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      <button type="button" class="account-menu-card" onclick="navigate('wishlist')">
        <div class="account-menu-icon"><i class="ph ph-heart"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Wishlist</div>
          <div class="account-menu-sub">${wishlist.length} saved snack${wishlist.length === 1 ? '' : 's'}</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      <button type="button" class="account-menu-card" onclick="toggleAccountSection('notifications')">
        <div class="account-menu-icon"><i class="ph ph-bell-ringing"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Notification Preferences</div>
          <div class="account-menu-sub">Order alerts &amp; app install</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      <button type="button" class="account-menu-card" onclick="toggleAccountSection('support')">
        <div class="account-menu-icon"><i class="ph ph-headset"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Help &amp; Support</div>
          <div class="account-menu-sub">WhatsApp &amp; store contact</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      <button type="button" class="account-menu-card" onclick="toggleAccountSection('privacy')">
        <div class="account-menu-icon"><i class="ph ph-shield-check"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Privacy &amp; Security</div>
          <div class="account-menu-sub">Policies, shipping &amp; terms</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>

      ${authUser ? `
      <button type="button" class="account-menu-card danger" onclick="handleLoginClick()">
        <div class="account-menu-icon"><i class="ph ph-sign-out"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Logout</div>
          <div class="account-menu-sub">Sign out of your account</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>` : `
      <button type="button" class="account-menu-card" onclick="openLogin()">
        <div class="account-menu-icon"><i class="ph ph-sign-in"></i></div>
        <div class="account-menu-text">
          <div class="account-menu-title">Login / Sign Up</div>
          <div class="account-menu-sub">Access synced orders</div>
        </div>
        <i class="ph ph-caret-right account-menu-chevron"></i>
      </button>`}
    </div>

    ${_accountSection === 'profile' ? `
      <div class="account-panel">
        <h3 style="font-size:1rem;color:var(--color-primary);margin-bottom:0.6rem">Profile Details</h3>
        ${authUser ? `
          <p style="font-size:0.88rem;color:var(--text2);line-height:1.8">
            <strong>Name:</strong> ${safeSanitize(authUser.name)}<br>
            <strong>Email:</strong> ${safeSanitize(authUser.email)}<br>
            <strong>Phone:</strong> ${safeSanitize(authUser.phone || 'Not provided')}
          </p>` : `<p style="font-size:0.88rem;color:var(--text2);margin-bottom:0.8rem">You are browsing as a guest.</p><button class="btn-primary btn-sm" onclick="openLogin()">Login / Sign Up</button>`}
      </div>` : ''}

    ${_accountSection === 'addresses' ? `
      <div class="account-panel">
        <h3 style="font-size:1rem;color:var(--color-primary);margin-bottom:0.6rem">Saved Addresses (${savedAddrs.length})</h3>
        ${savedAddrs.length ? savedAddrs.map((a, i) => `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:0.65rem 0;border-bottom:1px solid var(--color-border);font-size:0.85rem">
            <div><strong>${safeSanitize(a.firstName)} ${safeSanitize(a.lastName || '')}</strong><div style="color:var(--text2)">${safeSanitize(a.line1)}, ${safeSanitize(a.city)} – ${safeSanitize(a.pincode)}</div></div>
            <button type="button" class="remove-btn" onclick="removeSavedAddress(${i})">Remove</button>
          </div>`).join('') : '<p style="font-size:0.85rem;color:var(--text2)">No saved addresses yet. Save one during checkout.</p>'}
      </div>` : ''}

    ${_accountSection === 'notifications' ? `
      <div class="account-panel">
        <h3 style="font-size:1rem;color:var(--color-primary);margin-bottom:0.75rem">Notification Preferences &amp; App</h3>
        <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
          <button type="button" class="btn-primary btn-sm" onclick="enablePushNotifications()">Enable Order &amp; Offer Alerts</button>
          <button type="button" class="btn-outline btn-sm" onclick="promptPwaInstall()">Install App</button>
        </div>
      </div>` : ''}

    ${_accountSection === 'support' ? `
      <div class="account-panel">
        <h3 style="font-size:1rem;color:var(--color-primary);margin-bottom:0.75rem">Help &amp; Support</h3>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <a class="btn-primary btn-sm" href="https://wa.me/919080729355" target="_blank" rel="noopener"><i class="ph ph-whatsapp-logo"></i> WhatsApp (+91 9080729355)</a>
          <button type="button" class="btn-outline btn-sm" onclick="navigate('contact')">Contact Form</button>
        </div>
      </div>` : ''}

    ${_accountSection === 'privacy' ? `
      <div class="account-panel">
        <h3 style="font-size:1rem;color:var(--color-primary);margin-bottom:0.75rem">Policies &amp; Security</h3>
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
  const cardBtn = document.querySelector(`#card-${pid} .wishlist-btn`);
  if (cardBtn) cardBtn.classList.toggle('active', added);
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
      showToast('Logged out successfully');
      updateLoginUI();
    }
  } else { openLogin(); }
}

function openLogin()  { document.getElementById('loginModal').classList.add('open'); }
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

function toggleMobileMenu() { document.getElementById('mobileMenu').classList.toggle('open'); }
function closeMobileMenu()  { document.getElementById('mobileMenu').classList.remove('open'); }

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

// ── Boot: show home page and seed the history stack ──────────
// Ensure home page is visible on load
document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
const _homePage = document.getElementById('page-home');
if (_homePage) _homePage.classList.add('active');

// Handle deep-link via hash on load (e.g. after Netlify redirect)
(function _handleInitHash() {
  const hash = location.hash.replace('#', '');
  if (hash && hash !== 'home') {
    const page = hash.split('-')[0]; // 'product-5' → 'product'
    const pid  = hash.includes('-') ? hash.split('-')[1] : null;
    history.replaceState({ page: 'home' }, '', '#home');
    if (pid) {
      history.pushState({ page: page, pid }, '', '#' + hash);
      openProduct(pid, { fromPopstate: false });
    } else if (page) {
      navigate(page);
    }
  } else {
    history.replaceState({ page: 'home' }, '', '#home');
  }
})();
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

  // Swipe support
  let startX = 0;
  const carousel = document.getElementById('heroCarousel');
  if (carousel) {
    carousel.addEventListener('touchstart', e => startX = e.changedTouches[0].screenX, {passive: true});
    carousel.addEventListener('touchend', e => {
      let endX = e.changedTouches[0].screenX;
      if (startX - endX > 50) moveSlide(1); // Swipe left
      if (endX - startX > 50) moveSlide(-1); // Swipe right
      startHeroCarousel(); // Reset timer on interaction
    }, {passive: true});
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
}

function showHeroSlide(n) {
  const slides = document.querySelectorAll('.hero-slide');
  const dots = document.querySelectorAll('#heroDots .dot');
  if (!slides.length) return;
  
  const heroSlidesContainer = document.getElementById('heroSlides');
  if (heroSlidesContainer) {
    heroSlidesContainer.style.transform = `translateX(-${n * 25}%)`;
  }
  
  slides.forEach(s => s.classList.remove('active'));
  dots.forEach(d => d.classList.remove('active'));
  slides[n].classList.add('active');
  if(dots[n]) dots[n].classList.add('active');
}

// ============================================================
// BOOTSTRAP
// ============================================================
initHome();
updateCartBadge();
updateWishlistBadge();
updateLoginUI();

const initialHash = window.location.hash.replace('#', '');
if (initialHash && ['shop', 'cart', 'checkout', 'wishlist', 'about', 'myorders', 'account', 'contact', 'privacy', 'shipping', 'terms'].includes(initialHash)) {
  navigate(initialHash);
}

// ============================================================
// PWA INSTALL & WEB PUSH NOTIFICATIONS
// ============================================================
let _deferredInstallPrompt = null;
let _swRegistration = null;

function isIosSafari() {
  const ua = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) && !window.MSStream;
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  return isIOS && !isStandalone;
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', async () => {
    try {
      _swRegistration = await navigator.serviceWorker.register('/sw.js');
      const existingSub = await _swRegistration.pushManager?.getSubscription();
      const btn = document.getElementById('pushOptInBtn');
      if (existingSub && btn) {
        btn.textContent = 'Notifications Enabled';
      }
    } catch (e) {
      console.warn('SW registration failed:', e);
    }
  });
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  _deferredInstallPrompt = e;
  const installBtn = document.getElementById('pwaInstallBtn');
  if (installBtn) installBtn.style.display = 'inline-block';
});

window.addEventListener('load', () => {
  if (isIosSafari()) {
    const txt = document.getElementById('pwaStatusText');
    if (txt) {
      txt.textContent = 'iPhone: Tap Share → "Add to Home Screen" (iOS 16.4+ required for Web Push notifications).';
    }
  }
});

async function promptPwaInstall() {
  if (_deferredInstallPrompt) {
    _deferredInstallPrompt.prompt();
    const { outcome } = await _deferredInstallPrompt.userChoice;
    if (outcome === 'accepted') {
      showToast('Swamy Bakery app installed!');
      const installBtn = document.getElementById('pwaInstallBtn');
      if (installBtn) installBtn.style.display = 'none';
    }
    _deferredInstallPrompt = null;
  } else if (isIosSafari()) {
    showToast('Tap Share → "Add to Home Screen" to install on iPhone.');
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) out[i] = raw.charCodeAt(i);
  return out;
}

async function enablePushNotifications(orderId = null) {
  if (isIosSafari()) {
    showToast('On iPhone, add this app to Home Screen first (iOS 16.4+) to enable push notifications.');
    return;
  }
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    showToast('Push notifications are not supported in this browser.');
    return;
  }
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      showToast('Notification permission was not granted.');
      return;
    }
    const reg = _swRegistration || await navigator.serviceWorker.ready;
    const keyRes = await fetch(`${API_BASE}/push/vapid-public-key`).then(r => r.json());
    if (!keyRes.success || !keyRes.publicKey) {
      showToast('Push notifications are not configured on server.');
      return;
    }
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(keyRes.publicKey),
      });
    }
    const promoOptIn = Boolean(document.getElementById('promoOptInChk')?.checked);
    await apiFetch('/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({ subscription: sub.toJSON(), promoOptIn, orderOptIn: true, orderId }),
    });
    const btn = document.getElementById('pushOptInBtn');
    if (btn) btn.textContent = 'Notifications Enabled';
    showToast(promoOptIn ? 'Order & promo notifications enabled!' : 'Order notifications enabled!');
  } catch (err) {
    showToast('Could not enable notifications: ' + err.message);
  }
}

