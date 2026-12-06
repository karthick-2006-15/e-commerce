// ============================================================
// CONFIG
// ============================================================
function resolveAdminApiBase() {
  if (window.__SWAMY_API_BASE__) return String(window.__SWAMY_API_BASE__).replace(/\/+$/, '');
  if (window.location.protocol === 'file:') return 'http://localhost:5000/api';
  const isLocalHost = ['localhost', '127.0.0.1'].includes(window.location.hostname);
  if (isLocalHost && window.location.port && window.location.port !== '5000') {
    return 'http://localhost:5000/api';
  }
  return window.location.origin + '/api';
}
const API_BASE = resolveAdminApiBase();
const ALLOWED_IMAGE_MIME = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
function resolveAdminMediaUrl(url) {
  if (!url) return '';
  const s = String(url).trim();
  if (/^https?:\/\//i.test(s) || s.startsWith('data:')) return s;
  if (s.startsWith('/api/')) {
    const apiOrigin = API_BASE.replace(/\/api\/?$/, '');
    return apiOrigin ? `${apiOrigin}${s}` : s;
  }
  return s;
}

// ============================================================
// STATE
// ============================================================
let isLoggedIn   = false;
let adminToken   = localStorage.getItem('admin_token') || null;
let allProducts  = [];
let allOrders    = [];
let allCustomers = [];
let allCoupons   = [];
let allCategories = [];
let editingProductId = null;
let currentOrderId   = null;
let productFilter    = 'All';

function escHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, ch => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[ch]));
}

// ============================================================
// AUTH HEADER HELPER — always use this for protected requests
// ============================================================
function authHeaders(extra = {}) {
  return {
    'Content-Type': 'application/json',
    ...(adminToken ? { 'Authorization': `Bearer ${adminToken}` } : {}),
    ...extra
  };
}

// ============================================================
// INIT & SESSION MANAGEMENT (Preserves Unsaved Form Work on Expiry)
// ============================================================
let _reauthPreservingWork = false;
let _savingProduct = false;

function isAdminJwtExpired(token) {
  if (!token || typeof token !== 'string') return true;
  const parts = token.split('.');
  if (parts.length !== 3) return true;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(b64));
    if (!payload.exp) return false;
    return (payload.exp * 1000) <= (Date.now() + 15000);
  } catch {
    return true;
  }
}

function isAnyAdminModalOpen() {
  return Boolean(document.querySelector('.modal-overlay.open'));
}

function setLoginNotice(message) {
  const el = document.getElementById('loginSessionNotice');
  if (!el) return;
  if (message) {
    el.textContent = message;
    el.style.display = 'block';
  } else {
    el.textContent = '';
    el.style.display = 'none';
  }
}

function showLoginScreen({ overlay = false, notice = '' } = {}) {
  const ls = document.getElementById('loginScreen');
  if (!ls) return;
  if (!overlay) {
    document.body.classList.add('admin-logged-out');
  }
  setLoginNotice(notice);
  if (overlay) {
    ls.style.position = 'fixed';
    ls.style.inset = '0';
    ls.style.zIndex = '2500';
    ls.style.minHeight = '100vh';
    ls.style.background = 'rgba(15, 23, 42, 0.72)';
    ls.style.backdropFilter = 'blur(6px)';
    ls.style.padding = '1rem';
  } else {
    ls.style.position = '';
    ls.style.inset = '';
    ls.style.zIndex = '';
    ls.style.minHeight = 'calc(100vh - 60px)';
    ls.style.background = '';
    ls.style.backdropFilter = '';
    ls.style.padding = '';
  }
  ls.style.display = 'flex';
}

function handleAdminSessionExpired(reason, { preserveWork = false } = {}) {
  localStorage.removeItem('admin_token');
  adminToken = null;
  isLoggedIn = false;
  const keepOpen = preserveWork || isAnyAdminModalOpen();
  _reauthPreservingWork = keepOpen;
  const msg = keepOpen
    ? `${reason || 'Your admin session has expired.'} Please sign in again — your entered form details and selected image are preserved.`
    : `${reason || 'Your admin session has expired.'} Please log in again.`;
  toast(keepOpen ? 'Session expired. Sign in to save — your form data is safe.' : 'Session expired. Please log in again.', 'red');
  showLoginScreen({ overlay: keepOpen, notice: msg });
}

async function verifyStoredAdminSession() {
  if (!adminToken || isAdminJwtExpired(adminToken)) {
    if (adminToken) {
      localStorage.removeItem('admin_token');
      adminToken = null;
      showLoginScreen({ overlay: false, notice: 'Your previous admin session expired. Please sign in again.' });
    }
    return false;
  }
  try {
    const res = await fetch(`${API_BASE}/admin/session`, { headers: authHeaders() });
    if (res.status === 401 || res.status === 403) {
      localStorage.removeItem('admin_token');
      adminToken = null;
      showLoginScreen({ overlay: false, notice: 'Your admin session is no longer valid. Please sign in again.' });
      return false;
    }
    return true;
  } catch {
    // Allow dashboard render on transient network blip; API actions will enforce auth cleanly
    return true;
  }
}

window.onload = async () => {
  updateClock();
  setInterval(updateClock, 1000);
  if (adminToken) {
    const valid = await verifyStoredAdminSession();
    if (valid) showDashboard();
  }
};

function updateClock() {
  const el = document.getElementById('timeDisplay');
  if (el) el.textContent = new Date().toLocaleString('en-IN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' });
}

// ============================================================
// <i class="ph ph-check-circle"></i> FIX: LOGIN — always hits the API to get a real JWT token
// ============================================================
async function adminLogin() {
  const email = document.getElementById('loginEmail').value.trim();
  const pass  = document.getElementById('loginPass').value;
  const errEl = document.getElementById('loginError');
  errEl.textContent = '';

  if (!email || !pass) {
    errEl.textContent = 'Please enter email and password';
    errEl.style.color = 'var(--red)';
    return;
  }

  const btn = document.querySelector('#loginScreen .btn-primary');
  btn.textContent = 'Logging in...';
  btn.disabled = true;

  try {
    const res = await fetch(`${API_BASE}/users/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: pass })
    });

    const data = await res.json();

    if (data.token) {
      if (data.user?.role !== 'admin') {
        errEl.textContent = 'Access denied. Admin privileges required.';
        errEl.style.color = 'var(--red)';
        return;
      }
      adminToken = data.token;
      localStorage.setItem('admin_token', adminToken);
      document.getElementById('loginPass').value = '';
      setLoginNotice('');

      if (data.user?.name) {
        document.getElementById('adminName').textContent = data.user.name;
      }

      if (_reauthPreservingWork) {
        _reauthPreservingWork = false;
        document.body.classList.remove('admin-logged-out');
        document.getElementById('loginScreen').style.display = 'none';
        const bnav = document.getElementById('adminBottomNav');
        if (bnav) bnav.classList.add('logged-in');
        isLoggedIn = true;
        toast('Session restored! Click Save Product to finish saving.', 'green');
      } else {
        showDashboard();
        toast('Welcome back, Admin! <i class="ph ph-confetti"></i>', 'green');
      }
    } else {
      errEl.textContent = data.message || 'Invalid credentials';
      errEl.style.color = 'var(--red)';
    }
  } catch (e) {
    errEl.textContent = 'Cannot connect to server. Please try again.';
    errEl.style.color = 'var(--red)';
  } finally {
    btn.textContent = 'Login to Dashboard';
    btn.disabled = false;
  }
}

let _currentAdminPanel = 'dashboard';

function showDashboard() {
  document.body.classList.remove('admin-logged-out');
  document.getElementById('loginScreen').style.display  = 'none';
  const bnav = document.getElementById('adminBottomNav');
  if (bnav) bnav.classList.add('logged-in');
  isLoggedIn = true;
  const hashPanel = String(window.location.hash || '').replace(/^#/, '');
  const validPanels = ['dashboard','orders','products','customers','more','reconciliation','categories','coupons','campaigns','security','settings'];
  const startPanel = validPanels.includes(hashPanel) ? hashPanel : 'dashboard';
  showPanel(startPanel);
  loadAdminPushState();
}

function logout() {
  localStorage.removeItem('admin_token');
  adminToken = null;
  const bnav = document.getElementById('adminBottomNav');
  if (bnav) bnav.classList.remove('logged-in');
  location.reload();
}

// ============================================================
// NAVIGATION
// ============================================================
function showPanel(name, el) {
  _currentAdminPanel = name;
  document.querySelectorAll('.panel').forEach(p => { p.classList.remove('active'); p.style.display = 'none'; });
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  const panel = document.getElementById('panel-' + name);
  if (panel) { panel.style.display = 'block'; panel.classList.add('active'); }
  if (el) el.classList.add('active');
  // Sync mobile bottom nav active tab
  const primaryTabs = ['dashboard', 'orders', 'products', 'customers'];
  const activeTab = primaryTabs.includes(name) ? name : 'more';
  document.querySelectorAll('.abn-item').forEach(b => b.classList.remove('active'));
  const abnEl = document.getElementById('abn-' + activeTab);
  if (abnEl) abnEl.classList.add('active');
  // Close mobile sidebar drawer if open
  document.getElementById('sidebar')?.classList.remove('open');
  // Keep URL hash synced for push notification deep links
  if (window.location.hash !== '#' + name) {
    history.replaceState(null, '', '#' + name);
  }
  document.getElementById('pageTitle').textContent = {
    dashboard:'Dashboard', products:'Products', orders:'Orders',
    customers:'Customers', more:'More', reconciliation:'Payment Reconciliation Monitor',
    categories:'Categories', coupons:'Coupons', campaigns:'Push Campaigns', security:'Security Monitor', settings:'Settings & Alerts'
  }[name] || name;
  if (name === 'dashboard')      loadDashboard();
  if (name === 'products')       loadProducts();
  if (name === 'orders')         loadOrders();
  if (name === 'customers')      loadCustomers();
  if (name === 'reconciliation') loadReconciliation();
  if (name === 'categories')     loadCategories();
  if (name === 'coupons')        loadCoupons();
  if (name === 'campaigns')      loadCampaignStats();
  if (name === 'security')       loadSecurityEvents();
  if (name === 'settings')       { loadSettings(); loadAdminPushState(); }
}

function refreshCurrentPanel() {
  if (!isLoggedIn) return;
  showPanel(_currentAdminPanel);
  toast('Refreshed live data', 'green');
}

function toggleSidebar() { document.getElementById('sidebar').classList.toggle('open'); }

// ============================================================
// DASHBOARD (100% Live MongoDB Data via /api/admin/dashboard-stats)
// ============================================================
async function loadDashboard() {
  const recTbody = document.getElementById('recentOrdersTable');
  if (recTbody) {
    recTbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:1rem;color:var(--text2)">Loading live metrics...</td></tr>';
  }

  try {
    const res = await fetch(`${API_BASE}/admin/dashboard-stats`, { headers: authHeaders() });
    if (res.status === 401 || res.status === 403) {
      handleAdminSessionExpired('Session expired or unauthorized.', { preserveWork: isAnyAdminModalOpen() });
      return;
    }
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || 'Could not load dashboard metrics');

    const st = data.stats;
    const sc = st.statusCounts || {};
    document.getElementById('stat-today-revenue').textContent = '₹' + Number(st.todayRevenue || 0).toLocaleString('en-IN');
    document.getElementById('stat-revenue-sub').textContent   = 'Total: ₹' + Number(st.totalRevenue || 0).toLocaleString('en-IN');
    document.getElementById('stat-today-orders').textContent  = st.todayPaidOrders ?? 0;
    document.getElementById('stat-orders-sub').textContent    = `Total paid: ${st.totalPaidOrders ?? 0}`;
    document.getElementById('stat-weekly-rev').textContent    = '₹' + Number(st.weeklySales?.revenue || 0).toLocaleString('en-IN');
    document.getElementById('stat-weekly-ord').textContent    = `${st.weeklySales?.orders ?? 0} paid orders`;
    document.getElementById('stat-monthly-rev').textContent   = '₹' + Number(st.monthlySales?.revenue || 0).toLocaleString('en-IN');
    document.getElementById('stat-monthly-ord').textContent   = `${st.monthlySales?.orders ?? 0} paid orders`;

    document.getElementById('kpi-pending').textContent    = sc.pending ?? 0;
    document.getElementById('kpi-processing').textContent = sc.processing ?? 0;
    document.getElementById('kpi-shipped').textContent    = sc.shipped ?? 0;
    document.getElementById('kpi-delivered').textContent  = sc.delivered ?? 0;
    document.getElementById('kpi-cancelled').textContent  = sc.cancelled ?? 0;
    document.getElementById('kpi-lowstock').textContent   = (st.lowStockProducts || []).length;

    const days = st.weeklySales?.days || [];
    const maxV = Math.max(...days.map(d => d.orders), 1);
    document.getElementById('weeklyChart').innerHTML = days.map(d =>
      `<div class="mini-bar" style="height:${Math.max((d.orders / maxV) * 100, 6)}%"><div class="tooltip">${d.orders} ord · ₹${d.revenue}</div></div>`
    ).join('');
    document.getElementById('weeklyChartLabels').innerHTML = days.map(d =>
      `<span style="font-size:0.65rem;color:var(--text3)">${escHtml(d.label)}</span>`
    ).join('');

    const lowList = st.lowStockProducts || [];
    document.getElementById('lowStockList').innerHTML = lowList.length
      ? lowList.map(p => `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--border)">
            <span style="color:var(--text);font-weight:600">${escHtml(p.name)}</span>
            <span class="badge ${p.stock <= 0 ? 'badge-red' : 'badge-orange'}">${p.stock} left</span>
          </div>`).join('')
      : '<p style="color:var(--green);font-size:0.84rem">All active products are well-stocked (>5 units).</p>';

    const recent = st.recentOrders || [];
    allOrders = recent.length ? recent : allOrders;
    if (recTbody) {
      recTbody.innerHTML = recent.length
        ? recent.map(o => `
            <tr style="cursor:pointer" onclick="viewOrder('${escHtml(o.orderId)}')">
              <td class="td-name">${escHtml(o.orderId)}</td>
              <td>${escHtml((o.address?.firstName || 'Customer') + ' ' + (o.address?.lastName || ''))}</td>
              <td style="font-weight:700;color:var(--orange)">₹${Number(o.total || 0).toLocaleString('en-IN')}</td>
              <td>${statusBadge(o.status)}</td>
              <td>${formatDate(o.createdAt)}</td>
            </tr>`).join('')
        : '<tr><td colspan="5"><div class="empty"><div class="icon"><i class="ph ph-package"></i></div><p>No confirmed paid orders yet</p></div></td></tr>';
    }
  } catch (e) {
    console.error('Dashboard load error:', e);
    if (recTbody) {
      recTbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:1rem;color:var(--red)">Could not load live dashboard metrics.</td></tr>';
    }
  }
}

// ============================================================
// PRODUCTS
// ============================================================
function getProductCategoryNames(p) {
  if (Array.isArray(p.categoryNames) && p.categoryNames.length) {
    return [...new Set(p.categoryNames.filter(Boolean))];
  }
  if (Array.isArray(p.categories) && p.categories.length && allCategories.length) {
    const names = p.categories
      .map(cid => allCategories.find(c => String(c._id) === String(cid))?.name)
      .filter(Boolean);
    if (names.length) return [...new Set(names)];
  }
  return p.category ? [p.category] : [];
}

function getProductCategoryIds(p) {
  const ids = new Set();
  if (Array.isArray(p.categories)) {
    p.categories.forEach(cid => { if (cid) ids.add(String(cid)); });
  }
  if (ids.size === 0 && allCategories.length) {
    const names = getProductCategoryNames(p).map(n => n.toLowerCase());
    allCategories.forEach(c => {
      if (names.includes(String(c.name || '').toLowerCase())) ids.add(String(c._id));
    });
  }
  return [...ids];
}

function productMatchesCategoryName(p, catName) {
  const target = String(catName || '').trim().toLowerCase();
  if (!target) return true;
  return getProductCategoryNames(p).some(n => String(n).toLowerCase() === target);
}

let selectedProductCategoryIds = [];
let categoryPickerSearchQuery = '';

async function ensureCategoriesLoaded(force = false) {
  if (force || allCategories.length === 0) {
    try {
      const res = await fetch(`${API_BASE}/categories`);
      const data = await res.json();
      allCategories = data.categories || [];
    } catch {
      toast('Could not load categories', 'red');
    }
  }
  return allCategories;
}

async function loadProducts() {
  try {
    const [prodRes] = await Promise.all([
      fetch(`${API_BASE}/products`),
      ensureCategoriesLoaded(true),
    ]);
    if (!prodRes.ok) throw new Error('Failed to load products');
    const data = await prodRes.json();
    allProducts = data.products || [];
  } catch (e) {
    allProducts = [];
    toast('Could not load products from database', 'red');
  }
  buildProductCatFilter();
  renderProducts(allProducts);
}

function buildProductCatFilter() {
  const catNames = new Set();
  allCategories.forEach(c => { if (c.name) catNames.add(c.name); });
  allProducts.forEach(p => getProductCategoryNames(p).forEach(n => catNames.add(n)));
  const cats = ['All', ...catNames];
  document.getElementById('productCatFilter').innerHTML = cats.map(c =>
    `<div class="cat-pill ${c==='All'?'active':''}" onclick="filterProductsByCat('${escHtml(c).replace(/'/g, "\\'")}',this)">${escHtml(c)}</div>`).join('');
}

function filterProductsByCat(cat, el) {
  productFilter = cat;
  document.querySelectorAll('.cat-pill').forEach(p => p.classList.remove('active'));
  el.classList.add('active');
  const list = cat === 'All' ? allProducts : allProducts.filter(p => productMatchesCategoryName(p, cat));
  renderProducts(list);
}

function renderProducts(list) {
  document.getElementById('productCount').textContent = list.length;
  document.getElementById('productsTable').innerHTML = list.length ? list.map(p => {
    const catNames = getProductCategoryNames(p);
    const catBadges = catNames.length
      ? `<div class="product-cat-badges">${catNames.map(cn => `<span class="badge ${cn.toLowerCase() === 'kumari special' ? 'badge-orange' : 'badge-blue'}">${escHtml(cn)}</span>`).join('')}</div>`
      : '<span class="badge badge-gray">Unassigned</span>';
    return `
    <tr>
      <td><div class="product-cell"><div class="product-thumb">${p.image ? `<img src="${escHtml(resolveAdminMediaUrl(p.image))}" alt="${escHtml(p.imageAlt || p.name)}" onerror="this.parentNode.innerHTML='${(p.emoji||'<i class="ph ph-cake"></i>').replace(/'/g,"\\'")}'"/>` : (p.emoji||'<i class="ph ph-cake"></i>')}</div><div class="td-name">${escHtml(p.name)}${!p.image ? ' <span class="badge badge-orange" style="font-size:0.65rem;margin-left:4px">No photo</span>' : ''}</div></div></td>
      <td>${catBadges}</td>
      <td style="color:var(--orange);font-weight:700">₹${p.price}</td>
      <td><span style="text-decoration:line-through;color:var(--text3)">₹${p.oldPrice||'-'}</span></td>
      <td>${p.badge ? `<span class="badge badge-orange">${escHtml(p.badge)}</span>` : '-'}</td>
      <td>⭐ ${p.rating||'4.5'}</td>
      <td><div class="action-btns">
        <button class="icon-btn icon-btn-edit" onclick="openProductModal(${p.id||"'"+p._id+"'"})" title="Edit Product">✏️</button>
        <button class="icon-btn icon-btn-del" onclick="deleteProduct(${p.id||"'"+p._id+"'"})" title="Delete Product"><i class="ph ph-trash"></i></button>
      </div></td>
    </tr>`;
  }).join('') : '<tr><td colspan="7"><div class="empty"><div class="icon">🧁</div><p>No products found</p></div></td></tr>';
}

function searchProducts(q) {
  const query = String(q || '').toLowerCase();
  const list = allProducts.filter(p =>
    (p.name || '').toLowerCase().includes(query) ||
    getProductCategoryNames(p).some(cn => cn.toLowerCase().includes(query))
  );
  renderProducts(list);
}

function renderCategoryPicker() {
  const chipsEl = document.getElementById('p-cat-chips');
  const optionsEl = document.getElementById('p-cat-options');
  if (!chipsEl || !optionsEl) return;

  const selectedSet = new Set(selectedProductCategoryIds.map(String));
  const selectedCats = selectedProductCategoryIds
    .map(id => allCategories.find(c => String(c._id) === String(id)))
    .filter(Boolean);

  chipsEl.innerHTML = selectedCats.length
    ? selectedCats.map(c => {
        const isKumari = String(c.name || '').toLowerCase() === 'kumari special';
        return `<span class="cat-tag-chip${isKumari ? ' kumari' : ''}" data-cat-chip="${escHtml(c._id)}">${escHtml(c.name)} <button type="button" class="cat-tag-remove" aria-label="Remove ${escHtml(c.name)}" onclick="toggleProductCategory('${escHtml(c._id)}')">&times;</button></span>`;
      }).join('')
    : '<span class="multi-cat-empty-hint">No categories selected yet — choose one or more below</span>';

  const q = categoryPickerSearchQuery.trim().toLowerCase();
  const filtered = q
    ? allCategories.filter(c =>
        String(c.name || '').toLowerCase().includes(q) ||
        String(c.slug || '').toLowerCase().includes(q)
      )
    : allCategories;

  if (!allCategories.length) {
    optionsEl.innerHTML = '<div style="padding:8px;font-size:0.82rem;color:var(--text2)">No categories found — add one in Categories first.</div>';
    return;
  }

  optionsEl.innerHTML = filtered.length
    ? filtered.map(c => {
        const idStr = String(c._id);
        const checked = selectedSet.has(idStr);
        const slugText = c.slug ? `/category/${c.slug}` : '';
        return `
          <label class="multi-cat-option${checked ? ' selected' : ''}">
            <input type="checkbox" value="${escHtml(idStr)}" ${checked ? 'checked' : ''} onchange="toggleProductCategory('${escHtml(idStr)}')"/>
            <span class="multi-cat-option-name">${escHtml(c.name)}</span>
            ${slugText ? `<span class="multi-cat-option-slug">${escHtml(slugText)}</span>` : ''}
          </label>`;
      }).join('')
    : '<div style="padding:8px;font-size:0.82rem;color:var(--text3)">No matching categories.</div>';
}

function toggleProductCategory(catId) {
  const idStr = String(catId);
  const idx = selectedProductCategoryIds.indexOf(idStr);
  if (idx >= 0) {
    selectedProductCategoryIds.splice(idx, 1);
  } else {
    selectedProductCategoryIds.push(idStr);
  }
  renderCategoryPicker();
}

function filterCategoryPicker(q) {
  categoryPickerSearchQuery = q || '';
  renderCategoryPicker();
}

async function populateProductCategoryDropdown(selectedIds = []) {
  await ensureCategoriesLoaded(true);
  const validSet = new Set(allCategories.map(c => String(c._id)));
  selectedProductCategoryIds = [...new Set((selectedIds || []).map(String).filter(id => validSet.has(id)))];
  categoryPickerSearchQuery = '';
  const searchInput = document.getElementById('p-cat-search');
  if (searchInput) searchInput.value = '';
  renderCategoryPicker();
}

async function openProductModal(id = null) {
  editingProductId = id;
  document.getElementById('productModalTitle').textContent = id ? 'Edit Product' : 'Add Product';
  clearImage();
  await ensureCategoriesLoaded(true);
  const existingProduct = id ? allProducts.find(x => x.id === id || x._id === id) : null;
  const existingIds = existingProduct ? getProductCategoryIds(existingProduct) : [];
  await populateProductCategoryDropdown(existingIds);
  if (existingProduct) {
    const p = existingProduct;
    document.getElementById('p-name').value     = p.name || '';
    document.getElementById('p-price').value    = p.pricePerKg || p.price || '';
    document.getElementById('p-oldprice').value = p.oldPrice || '';
    document.getElementById('p-weight').value   = '';
    document.getElementById('p-badge').value    = p.badge || '';
    document.getElementById('p-rating').value   = p.rating || '';
    document.getElementById('p-emoji').value    = p.emoji || '';
    document.getElementById('p-desc').value     = p.desc || p.description || '';
    document.getElementById('p-ingredients').value = p.ingredients || '';
    document.getElementById('p-tags').value     = (p.tags || []).join(', ');
    if (document.getElementById('p-slug')) document.getElementById('p-slug').value = p.slug || '';
    if (document.getElementById('p-seo-title')) document.getElementById('p-seo-title').value = p.seoTitle || '';
    if (document.getElementById('p-seo-desc')) document.getElementById('p-seo-desc').value = p.seoDescription || '';
    if (document.getElementById('p-image-alt')) document.getElementById('p-image-alt').value = p.imageAlt || '';
    if (document.getElementById('p-seo-content')) document.getElementById('p-seo-content').value = p.seoContent || '';
    if (p.image) setImagePreview(p.image, p.image.startsWith('data:') ? 'Uploaded file' : 'URL: ' + p.image.slice(0,40) + '…');
  } else {
    ['p-name','p-price','p-oldprice','p-weight','p-badge','p-rating','p-emoji','p-desc','p-ingredients','p-tags','p-slug','p-seo-title','p-seo-desc','p-image-alt','p-seo-content'].forEach(fid => { const el = document.getElementById(fid); if (el) el.value = ''; });
  }
  openModal('productModal');
}

async function saveProduct() {
  if (_savingProduct) return;
  if (!adminToken || isAdminJwtExpired(adminToken)) {
    handleAdminSessionExpired('Your admin session has expired.', { preserveWork: true });
    return;
  }
  const name = document.getElementById('p-name').value.trim();
  const price = document.getElementById('p-price').value;
  if (!name || !price) { toast('Name and price are required', 'red'); return; }
  if (!selectedProductCategoryIds.length) {
    toast('Please select at least one category', 'red');
    return;
  }

  const primaryCatObj = allCategories.find(c => String(c._id) === String(selectedProductCategoryIds[0]));
  const pricePerKg = parseFloat(price);
  const productData = {
    name,
    pricePerKg,
    price: pricePerKg, // keep price = pricePerKg for backward compat; frontend will compute by weight
    categories: [...selectedProductCategoryIds],
    category:  primaryCatObj ? primaryCatObj.name : '',
    oldPrice:  parseFloat(document.getElementById('p-oldprice').value) || 0,
    weight:    '', // weight handled on frontend via selector
    badge:     document.getElementById('p-badge').value.trim(),
    rating:    parseFloat(document.getElementById('p-rating').value) || 4.5,
    emoji:     document.getElementById('p-emoji').value.trim() || '<i class="ph ph-cake"></i>',
    image:     document.getElementById('p-image').value.trim() || '',
    desc:      document.getElementById('p-desc').value.trim(),
    ingredients: document.getElementById('p-ingredients').value.trim(),
    tags:      document.getElementById('p-tags').value.split(',').map(t => t.trim()).filter(Boolean),
    slug:      (document.getElementById('p-slug')?.value || '').trim(),
    seoTitle:  (document.getElementById('p-seo-title')?.value || '').trim(),
    seoDescription: (document.getElementById('p-seo-desc')?.value || '').trim(),
    imageAlt:  (document.getElementById('p-image-alt')?.value || '').trim(),
    seoContent:(document.getElementById('p-seo-content')?.value || '').trim(),
  };

  const saveBtn = document.getElementById('saveProductBtn');
  _savingProduct = true;
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving...'; }

  try {
    const method = editingProductId ? 'PUT' : 'POST';
    const url    = editingProductId ? `${API_BASE}/products/${editingProductId}` : `${API_BASE}/products`;
    const res = await fetch(url, {
      method,
      headers: authHeaders(),
      body: JSON.stringify(productData),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      handleAdminSessionExpired(data.message || 'Your admin session expired.', { preserveWork: true });
      return;
    }
    if (res.status === 403) {
      toast(data.message || 'Access denied. Admin privileges required.', 'red');
      return;
    }
    if (res.ok && data.success) {
      if (data.imageStorageWarning) {
        toast((editingProductId ? 'Product updated!' : 'Product added!') + ' (Saved to permanent DB — check Cloudinary keys in Render)', 'default');
      } else {
        toast(editingProductId ? 'Product updated!' : 'Product added!', 'green');
      }
      closeModal('productModal');
      loadProducts();
      return;
    } else {
      toast('Error: ' + (data.message || `Save failed (HTTP ${res.status})`), 'red');
    }
  } catch (e) {
    toast('Network error: ' + e.message, 'red');
  } finally {
    _savingProduct = false;
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Product'; }
  }
}

async function deleteProduct(id) {
  if (!confirm('Delete this product?')) return;
  try {
    const res = await fetch(`${API_BASE}/products/${id}`, {
      method: 'DELETE',
      headers: authHeaders()
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      handleAdminSessionExpired(data.message || 'Your admin session expired.', { preserveWork: false });
      return;
    }
    if (res.status === 403) {
      toast(data.message || 'Access denied. Admin privileges required.', 'red');
      return;
    }
    if (!data.success) { toast('Server error: ' + (data.message||'Delete failed'), 'red'); return; }
    allProducts = allProducts.filter(p => p.id !== id && p._id !== id);
    renderProducts(allProducts);
    toast('Product deleted!', 'red');
  } catch(e) {
    toast('Cannot reach server', 'red');
  }
}

// ============================================================
// ORDERS
// ============================================================
async function loadOrders() {
  document.getElementById('ordersTable').innerHTML =
    `<tr><td colspan="8" style="text-align:center;padding:1.5rem;color:var(--text2)">Loading orders from database...</td></tr>`;

  try {
    const res  = await fetch(`${API_BASE}/orders/all`, { headers: authHeaders() });
    if (res.status === 401 || res.status === 403) { handleAdminSessionExpired('Session expired or unauthorized.', { preserveWork: isAnyAdminModalOpen() }); return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    allOrders = data.orders || [];
  } catch (e) {
    console.error('Orders load error:', e);
    allOrders = [];
    toast('Could not load orders from database', 'red');
  }

  renderOrders(allOrders);
}

function srSyncBadge(o) {
  const st = o.shiprocketSyncStatus || (o.shiprocketShipmentId || o.shiprocketOrderId ? 'synced' : 'pending');
  const map = { synced: 'badge-green', failed: 'badge-red', pending: 'badge-orange', skipped: 'badge-gray' };
  const label = { synced: 'Synced', failed: 'Failed', pending: 'Pending', skipped: 'Skipped' }[st] || st;
  const sub = o.awbCode ? `AWB: ${o.awbCode}` : (o.shiprocketOrderId ? `SR #${o.shiprocketOrderId}` : '');
  return `<div><span class="badge ${map[st] || 'badge-gray'}">${label}</span>${sub ? `<div style="font-size:0.7rem;color:var(--text2);margin-top:2px">${sub}</div>` : ''}</div>`;
}

function renderOrders(list) {
  document.getElementById('orderCount').textContent = list.length;
  document.getElementById('ordersTable').innerHTML = list.length ? list.map(o => {
    const payStatus = (o.payment?.status || 'paid').toUpperCase();
    const payBadgeClass = payStatus === 'PAID' ? 'badge-green' : (payStatus === 'FAILED' ? 'badge-red' : 'badge-orange');
    const rzpPid = o.payment?.razorpay_payment_id || '';
    return `
    <tr>
      <td class="td-name">${o.orderId || o.id}</td>
      <td>${o.address?.firstName || o.customer || 'Customer'} ${o.address?.lastName || ''}</td>
      <td>${(o.items || []).length} item${(o.items||[]).length !== 1 ? 's' : ''}</td>
      <td style="color:var(--orange);font-weight:700">₹${o.total || 0}</td>
      <td>
        <span class="badge ${payBadgeClass}">${payStatus}</span>
        ${o.recoveredPayment ? '<div style="margin-top:3px"><span class="badge badge-orange">Recovered Payment</span></div>' : ''}
        ${rzpPid ? `<div style="font-size:0.68rem;color:var(--text2);margin-top:2px;font-family:monospace">${rzpPid}</div>` : ''}
      </td>
      <td>${statusBadge(o.status)}</td>
      <td>${srSyncBadge(o)}</td>
      <td>${formatDate(o.createdAt || o.date)}</td>
      <td><div class="action-btns">
        <button class="icon-btn icon-btn-view" onclick="viewOrder('${o.orderId || o.id || o._id}')"><i class="ph ph-eye"></i></button>
      </div></td>
    </tr>`;
  }).join('') :
    '<tr><td colspan="9"><div class="empty"><div class="icon"><i class="ph ph-package"></i></div><p>No confirmed paid orders found in database</p></div></td></tr>';
}

function searchOrders(q) {
  const list = allOrders.filter(o => (o.orderId||'').toLowerCase().includes(q.toLowerCase()) || (o.address?.firstName||'').toLowerCase().includes(q.toLowerCase()));
  renderOrders(list);
}

function filterOrders(status) {
  const list = status ? allOrders.filter(o => o.status === status) : allOrders;
  renderOrders(list);
}

function viewOrder(orderId) {
  currentOrderId = orderId;
  const o = allOrders.find(x => x.orderId === orderId || x.id === orderId || x._id === orderId);
  if (!o) { toast('Order not found', 'red'); return; }

  const payStatus = (o.payment?.status || 'paid').toUpperCase();
  const payBadgeClass = payStatus === 'PAID' ? 'badge-green' : (payStatus === 'FAILED' ? 'badge-red' : 'badge-orange');
  const orderDateStr = o.createdAt ? new Date(o.createdAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : formatDate(o.date);
  const customerName = `${o.address?.firstName || o.guestInfo?.name || o.customer || 'Customer'} ${o.address?.lastName || ''}`.trim();
  const customerPhone = o.address?.phone || o.guestInfo?.phone || '—';
  const rawCustomerEmail = String(o.address?.email || o.guestInfo?.email || '').trim();
  const customerEmailHtml = rawCustomerEmail
    ? escHtml(rawCustomerEmail)
    : '<span style="color:var(--text2)">Not provided</span>';
  const subtotal = o.subtotal ?? (o.items || []).reduce((s, i) => s + (i.price || 0) * (i.qty || 1), 0);
  const discount = o.discount || 0;
  const deliveryCharge = o.deliveryCharge || 0;

  document.getElementById('orderModalTitle').textContent = 'Order ' + (o.orderId || orderId);
  document.getElementById('orderModalBody').innerHTML = `
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:1rem;margin-bottom:1.2rem">
      <div>
        <div style="font-size:0.72rem;color:var(--text2);text-transform:uppercase;margin-bottom:4px">Update Status</div>
        <select id="orderStatusSel" style="background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:8px 10px;color:var(--text);font-family:'DM Sans',sans-serif;width:100%;font-size:0.88rem">
          <option value="confirmed"        ${(o.status||'confirmed')==='confirmed'        ?'selected':''}>Confirmed</option>
          <option value="preparing"        ${o.status==='preparing'        ?'selected':''}>Preparing</option>
          <option value="packed"           ${o.status==='packed'           ?'selected':''}>Packed</option>
          <option value="out_for_delivery" ${o.status==='out_for_delivery' ?'selected':''}>Out for Delivery</option>
          <option value="delivered"        ${o.status==='delivered'        ?'selected':''}>Delivered</option>
          <option value="cancelled"        ${o.status==='cancelled'        ?'selected':''}>Cancelled</option>
        </select>
      </div>
      <div>
        <div style="font-size:0.72rem;color:var(--text2);text-transform:uppercase;margin-bottom:4px">Order Date &amp; Time</div>
        <div style="font-weight:600;color:var(--text);padding-top:8px;font-size:0.86rem">${orderDateStr}</div>
      </div>
    </div>

    <div style="background:var(--surface2);border-radius:var(--radius);padding:1rem;margin-bottom:1rem;border:1px solid var(--border)">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:8px;flex-wrap:wrap">
        <div style="font-size:0.72rem;color:var(--text2);text-transform:uppercase;font-weight:700">Payment Verification (Razorpay)</div>
        <div style="display:flex;gap:6px;align-items:center">
          ${o.recoveredPayment ? '<span class="badge badge-orange">Recovered Payment</span>' : ''}
          <span class="badge ${payBadgeClass}">${payStatus}</span>
        </div>
      </div>
      <div style="font-size:0.82rem;color:var(--text2);line-height:1.7">
        <div>Method: <strong style="color:var(--text)">${(o.payment?.method || 'RAZORPAY').toUpperCase()}</strong></div>
        <div>Razorpay Payment ID: <strong style="color:var(--text);font-family:monospace">${o.payment?.razorpay_payment_id || '—'}</strong></div>
        <div>Razorpay Order ID: <strong style="color:var(--text);font-family:monospace">${o.payment?.razorpay_order_id || '—'}</strong></div>
        ${o.recoveredPayment && o.reconciledAt ? `<div>Reconciled At: <strong style="color:var(--text)">${new Date(o.reconciledAt).toLocaleString('en-IN')}</strong> (${escHtml(o.reconciledBy || 'automatic')})</div>` : ''}
      </div>
    </div>

    <div style="background:var(--surface2);border-radius:var(--radius);padding:1rem;margin-bottom:1rem">
      <div style="font-size:0.72rem;color:var(--text2);text-transform:uppercase;margin-bottom:6px;font-weight:700">Customer &amp; Delivery Address</div>
      <div style="font-size:0.86rem;color:var(--text);line-height:1.65;word-break:break-word;">
        <strong>${escHtml(customerName)}</strong><br>
        <i class="ph ph-phone"></i> ${escHtml(customerPhone)} &nbsp;·&nbsp; <i class="ph ph-envelope"></i> ${customerEmailHtml}<br>
        ${o.address ? `${o.address.line1||''}${o.address.line2?', '+o.address.line2:''}<br>${o.address.city||''}, ${o.address.state||''} – <strong>${o.address.pincode||''}</strong>` : 'Address not available'}
      </div>
    </div>

    <div style="background:var(--surface2);border-radius:var(--radius);padding:1rem;margin-bottom:1rem;border:1px solid var(--border)">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:8px;flex-wrap:wrap">
        <div style="font-size:0.72rem;color:var(--text2);text-transform:uppercase;font-weight:700">Shiprocket Fulfillment</div>
        ${srSyncBadge(o)}
      </div>
      <div style="font-size:0.82rem;color:var(--text2);line-height:1.7">
        <div>SR Order ID: <strong style="color:var(--text)">${o.shiprocketOrderId || '—'}</strong> · Shipment ID: <strong style="color:var(--text)">${o.shiprocketShipmentId || '—'}</strong></div>
        <div>AWB: <strong style="color:var(--text)">${o.awbCode || '—'}</strong> · Courier: <strong style="color:var(--text)">${o.courierName || '—'}</strong></div>
        <div>Shipment Status: <strong style="color:var(--text)">${o.shiprocketStatus || '—'}</strong> · Last Sync: <strong style="color:var(--text)">${o.shiprocketLastSyncAt ? formatDate(o.shiprocketLastSyncAt) : 'Never'}</strong></div>
        ${o.shiprocketError ? `<div style="color:var(--red);margin-top:4px">Error: ${o.shiprocketError}</div>` : ''}
      </div>
      <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
        ${!(o.shiprocketOrderId || o.shiprocketShipmentId) ? `<button class="topbar-btn btn-primary" onclick="pushOrderToShiprocket('${o.orderId}')">Push to Shiprocket</button>` : ''}
        ${(o.shiprocketOrderId || o.awbCode) ? `<button class="topbar-btn btn-ghost" onclick="refreshShiprocketStatus('${o.orderId}')">Refresh Shipment Status</button>` : ''}
      </div>
    </div>

    <div style="background:var(--surface2);border-radius:var(--radius);padding:1rem">
      <div style="font-size:0.72rem;color:var(--text2);text-transform:uppercase;margin-bottom:8px;font-weight:700">Items Ordered &amp; Payment Breakdown</div>
      ${(o.items||[]).map(i =>
        `<div style="display:flex;justify-content:space-between;align-items:center;padding:7px 0;border-bottom:1px solid var(--border);font-size:0.85rem;gap:8px">
          <div>
            <div style="color:var(--text);font-weight:600">${i.name}</div>
            <div style="font-size:0.75rem;color:var(--text2)">Weight: ${i.weight || '250g'} · Qty: ${i.qty} · Unit: ₹${(i.price || 0).toLocaleString('en-IN')}</div>
          </div>
          <span style="color:var(--orange);font-weight:700;white-space:nowrap">₹${((i.price || 0) * (i.qty || 1)).toLocaleString('en-IN')}</span>
        </div>`).join('')}
      <div style="margin-top:8px;font-size:0.83rem;color:var(--text2);display:flex;flex-direction:column;gap:4px">
        <div style="display:flex;justify-content:space-between"><span>Subtotal</span><span>₹${subtotal.toLocaleString('en-IN')}</span></div>
        ${discount > 0 ? `<div style="display:flex;justify-content:space-between;color:var(--green)"><span>Coupon Discount${o.couponCode ? ` (${o.couponCode})` : ''}</span><span>-₹${discount.toLocaleString('en-IN')}</span></div>` : ''}
        <div style="display:flex;justify-content:space-between"><span>Delivery Charge</span><span>${deliveryCharge === 0 ? 'FREE' : '₹' + deliveryCharge.toLocaleString('en-IN')}</span></div>
      </div>
      <div style="display:flex;justify-content:space-between;padding:10px 0 0;margin-top:6px;border-top:1px solid var(--border);font-size:0.95rem;font-weight:700;color:var(--text)">
        <span>Total Paid</span><span style="color:var(--orange)">₹${(o.total||0).toLocaleString('en-IN')}</span>
      </div>
    </div>`;
  openModal('orderModal');
}

// ============================================================
// <i class="ph ph-check-circle"></i> FIX: updateOrderStatus — properly saves to DB with token
// ============================================================
async function updateOrderStatus() {
  const newStatus = document.getElementById('orderStatusSel')?.value;
  if (!newStatus) { toast('No status selected', 'red'); return; }

  const o = allOrders.find(x => x.orderId === currentOrderId || x.id === currentOrderId || x._id === currentOrderId);
  const dbId = o?.orderId || currentOrderId;

  const btn = document.getElementById('updateStatusBtn');
  btn.textContent = 'Saving...';
  btn.disabled = true;

  try {
    const res = await fetch(`${API_BASE}/orders/${dbId}`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({ status: newStatus }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      toast('Failed to update: ' + (err.message || `Error ${res.status}`), 'red');
      btn.textContent = 'Update Status';
      btn.disabled = false;
      return;
    }

    const result = await res.json();

    // Update local array so table reflects immediately
    if (o) o.status = newStatus;
    renderOrders(allOrders);

    toast('<i class="ph ph-check-circle"></i> Order status updated to: ' + newStatus.replace(/_/g,' '), 'green');
    closeModal('orderModal');
  } catch (e) {
    toast('Network error: ' + e.message, 'red');
  } finally {
    btn.textContent = 'Update Status';
    btn.disabled = false;
  }
}

async function pushOrderToShiprocket(orderId) {
  try {
    const res = await fetch(`${API_BASE}/shiprocket/sync/${orderId}`, {
      method: 'POST',
      headers: authHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      toast('Shiprocket sync failed: ' + (data.message || 'Unknown error'), 'red');
    } else {
      toast('Order synced to Shiprocket!', 'green');
    }
    await loadOrders();
    viewOrder(orderId);
  } catch (e) {
    toast('Network error: ' + e.message, 'red');
  }
}

async function refreshShiprocketStatus(orderId) {
  try {
    const res = await fetch(`${API_BASE}/shiprocket/refresh/${orderId}`, {
      method: 'POST',
      headers: authHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      toast('Refresh failed: ' + (data.message || 'Unknown error'), 'red');
      return;
    }
    toast('Shipment status refreshed!', 'green');
    await loadOrders();
    viewOrder(orderId);
  } catch (e) {
    toast('Network error: ' + e.message, 'red');
  }
}

async function retryFailedShiprocket() {
  const btn = document.getElementById('retrySrBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Retrying...'; }
  try {
    const res = await fetch(`${API_BASE}/shiprocket/retry-failed`, {
      method: 'POST',
      headers: authHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      toast('Retry failed: ' + (data.message || 'Error'), 'red');
    } else {
      toast(`Shiprocket retry: ${data.succeeded}/${data.attempted} synced`, data.failed > 0 ? 'red' : 'green');
    }
    await loadOrders();
  } catch (e) {
    toast('Network error: ' + e.message, 'red');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Retry Failed Shiprocket'; }
  }
}

// ============================================================
// CUSTOMERS
// ============================================================
async function loadCustomers() {
  try {
    const res  = await fetch(`${API_BASE}/users`, { headers: authHeaders() });
    if (res.status === 401 || res.status === 403) { handleAdminSessionExpired('Session expired or unauthorized.', { preserveWork: isAnyAdminModalOpen() }); return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    allCustomers = data.users || [];
  } catch {
    allCustomers = [];
    toast('Could not load customers from database', 'red');
  }
  renderCustomers(allCustomers);
}

function renderCustomers(list) {
  document.getElementById('customerCount').textContent = list.length;
  document.getElementById('customersTable').innerHTML = list.length ? list.map(u => `
    <tr>
      <td class="td-name">${escHtml(u.name || 'Customer')}</td>
      <td>${u.email ? escHtml(u.email) : '<span style="color:var(--text2)">Not provided</span>'}</td>
      <td>${escHtml(u.phone || '—')}</td>
      <td><span class="badge badge-orange">${u.orders || 0} orders</span></td>
      <td>${formatDate(u.createdAt)}</td>
      <td><div class="action-btns">
        <button class="icon-btn icon-btn-view" onclick="toast('Customer: ${u.name}')"><i class="ph ph-eye"></i></button>
      </div></td>
    </tr>`).join('') : '<tr><td colspan="6"><div class="empty"><div class="icon">👥</div><p>No customers yet</p></div></td></tr>';
}

function searchCustomers(q) {
  const query = String(q || '').toLowerCase();
  const list = allCustomers.filter(u =>
    String(u.name || '').toLowerCase().includes(query) ||
    String(u.email || '').toLowerCase().includes(query) ||
    String(u.phone || '').toLowerCase().includes(query)
  );
  renderCustomers(list);
}

// ============================================================
// CATEGORIES
// ============================================================
async function loadCategories() {
  document.getElementById('categoriesGrid').innerHTML =
    '<div style="color:var(--text2);padding:2rem;grid-column:1/-1;text-align:center">Loading categories...</div>';
  try {
    const res = await fetch(`${API_BASE}/categories`);
    const data = await res.json();
    allCategories = data.categories || [];
  } catch {
    toast('Could not load categories from server', 'red');
    allCategories = [];
  }
  if (allProducts.length === 0) {
    try {
      const res = await fetch(`${API_BASE}/products`);
      const data = await res.json();
      allProducts = data.products || [];
    } catch {}
  }
  renderCategories();
}

function renderCategories() {
  document.getElementById('categoriesGrid').innerHTML = allCategories.length
    ? allCategories.map((c) => {
        const imgSrc = c.image ? resolveAdminMediaUrl(c.image) : null;
        const count = typeof c.productCount === 'number'
          ? c.productCount
          : allProducts.filter(p => productMatchesCategoryName(p, c.name)).length;
        const slugPath = c.slug ? `/category/${c.slug}` : '';
        return `
        <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-lg);padding:1.5rem;text-align:center;position:relative;overflow:hidden">
          <div style="width:72px;height:72px;border-radius:50%;margin:0 auto 0.8rem;overflow:hidden;background:var(--surface3);display:flex;align-items:center;justify-content:center;border:2px solid var(--border2)">
            ${imgSrc
              ? `<img src="${escHtml(imgSrc)}" alt="${escHtml(c.name)}" style="width:100%;height:100%;object-fit:cover" onerror="this.style.display='none';this.nextSibling.style.display='flex'"/><span style="display:none;font-size:2rem;width:100%;height:100%;align-items:center;justify-content:center">${c.emoji||'<i class="ph ph-cake"></i>'}</span>`
              : `<span style="font-size:2rem">${c.emoji||'<i class="ph ph-cake"></i>'}</span>`}
          </div>
          <div style="font-weight:600;color:var(--text);margin-bottom:4px">${escHtml(c.name)}</div>
          <div style="font-size:0.75rem;color:var(--text2)">${count} product${count!==1?'s':''}</div>
          ${slugPath ? `<div style="font-size:0.7rem;color:var(--text3);margin-top:4px">${escHtml(slugPath)}</div>` : ''}
          <button class="icon-btn icon-btn-del" style="position:absolute;top:8px;right:8px" onclick="deleteCategory('${escHtml(c._id)}')" title="Delete Category"><i class="ph ph-trash"></i></button>
        </div>`;
      }).join('')
    : '<div class="empty" style="grid-column:1/-1"><div class="icon">🗂️</div><p>No categories yet. Add one!</p></div>';
}

function openCatModal() {
  removeCatImage();
  document.getElementById('cat-name').value = '';
  document.getElementById('cat-emoji').value = '';
  document.getElementById('cat-img-url').value = '';
  ['cat-slug','cat-seo-title','cat-seo-desc','cat-intro'].forEach(fid => { const el = document.getElementById(fid); if (el) el.value = ''; });
  openModal('catModal');
}

let catImageData = null;

function handleCatImageFile(event) {
  const file = event.target.files[0];
  if (!file) return;
  if (!ALLOWED_IMAGE_MIME.includes(file.type)) { toast('Allowed formats: JPG, PNG, WebP, GIF', 'red'); event.target.value = ''; return; }
  if (file.size > 2 * 1024 * 1024) { toast('Image must be under 2MB', 'red'); event.target.value = ''; return; }
  const reader = new FileReader();
  reader.onload = e => setCatImagePreview(e.target.result);
  reader.readAsDataURL(file);
}

function loadCatImageFromUrl() {
  const url = document.getElementById('cat-img-url').value.trim();
  if (!url || !url.startsWith('http')) { toast('Enter a valid URL', 'red'); return; }
  setCatImagePreview(url);
}

function setCatImagePreview(src) {
  catImageData = src;
  document.getElementById('catImgPreview').src = src;
  document.getElementById('catImgPreviewWrap').style.display = 'inline-block';
  document.getElementById('catImgPlaceholder').style.display = 'none';
}

function removeCatImage() {
  catImageData = null;
  document.getElementById('catImgPreview').src = '';
  document.getElementById('catImgPreviewWrap').style.display = 'none';
  document.getElementById('catImgPlaceholder').style.display = 'block';
  document.getElementById('cat-img-file').value = '';
  document.getElementById('cat-img-url').value = '';
}

async function saveCategory() {
  const name  = document.getElementById('cat-name').value.trim();
  const emoji = document.getElementById('cat-emoji').value.trim() || '<i class="ph ph-package"></i>';
  if (!name) { toast('Category name required', 'red'); return; }
  const urlFieldValue = document.getElementById('cat-img-url').value.trim();
  const image = catImageData || (urlFieldValue.startsWith('http') ? urlFieldValue : '');
  const payload = {
    name,
    emoji,
    image,
    slug: (document.getElementById('cat-slug')?.value || '').trim() || undefined,
    seoTitle: (document.getElementById('cat-seo-title')?.value || '').trim(),
    seoDescription: (document.getElementById('cat-seo-desc')?.value || '').trim(),
    introText: (document.getElementById('cat-intro')?.value || '').trim(),
  };
  try {
    const res = await fetch(`${API_BASE}/categories`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(payload)
    });
    if (res.status === 401) {
      const e = await res.json().catch(() => ({}));
      handleAdminSessionExpired(e.message || 'Your admin session expired.', { preserveWork: true });
      return;
    }
    if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || e.message || 'Failed'); }
    toast('Category added!', 'green');
    closeModal('catModal');
    loadCategories();
  } catch (e) {
    toast('Error: ' + e.message, 'red');
  }
}

async function deleteCategory(id) {
  if (!confirm('Delete this category?')) return;
  try {
    const res = await fetch(`${API_BASE}/categories/${id}`, {
      method: 'DELETE',
      headers: authHeaders()
    });
    if (!res.ok) throw new Error('Delete failed');
    toast('Category deleted', 'red');
    loadCategories();
  } catch (e) {
    toast('Error: ' + e.message, 'red');
  }
}

// ============================================================
// COUPONS
// ============================================================
async function loadCoupons() {
  document.getElementById('couponsTable').innerHTML =
    '<tr><td colspan="7" style="text-align:center;padding:1.5rem;color:var(--text2)">Loading coupons...</td></tr>';
  try {
    const res = await fetch(`${API_BASE}/coupons`);
    const data = await res.json();
    allCoupons = data.coupons || [];
  } catch {
    toast('Could not load coupons from server', 'red');
    allCoupons = [];
  }
  renderCoupons();
}

function renderCoupons() {
  document.getElementById('couponsTable').innerHTML = allCoupons.length
    ? allCoupons.map((c) => `
    <tr>
      <td class="td-name" style="font-family:monospace;font-size:0.95rem;letter-spacing:1px">${c.code}</td>
      <td style="color:var(--orange);font-weight:700">${c.discount}${c.type==='percent'?'%':'₹'}</td>
      <td><span class="badge badge-blue">${c.type==='percent'?'Percentage':'Flat'}</span></td>
      <td>₹${c.min||0}</td>
      <td>${c.uses||0} / ${c.maxUses||100}</td>
      <td>${c.active ? '<span class="badge badge-green">Active</span>' : '<span class="badge badge-red">Inactive</span>'}</td>
      <td><div class="action-btns">
        <button class="icon-btn icon-btn-edit" title="${c.active?'Deactivate':'Activate'}" onclick="toggleCoupon('${c._id}',${!c.active})">${c.active?'⏸️':'▶️'}</button>
        <button class="icon-btn icon-btn-del" onclick="deleteCoupon('${c._id}')"><i class="ph ph-trash"></i></button>
      </div></td>
    </tr>`).join('')
    : '<tr><td colspan="7" style="text-align:center;padding:2rem;color:var(--text2)">No coupons yet. Create one!</td></tr>';
}

function openCouponModal() { openModal('couponModal'); }

async function saveCoupon() {
  const code = document.getElementById('cp-code').value.trim().toUpperCase();
  const discount = parseFloat(document.getElementById('cp-discount').value);
  if (!code || !discount) { toast('Code and discount required', 'red'); return; }
  const minInput = document.getElementById('cp-min').value.trim();
  const payload = {
    code, discount,
    type: document.getElementById('cp-type').value,
    min: minInput === '' ? 499 : (parseFloat(minInput) || 0),
    maxUses: parseInt(document.getElementById('cp-uses').value) || 100,
    active: true
  };
  try {
    const res = await fetch(`${API_BASE}/coupons`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(payload)
    });
    if (res.status === 401) {
      const e = await res.json().catch(() => ({}));
      handleAdminSessionExpired(e.message || 'Your admin session expired.', { preserveWork: true });
      return;
    }
    if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || e.message || 'Failed'); }
    toast('Coupon created!', 'green');
    closeModal('couponModal');
    document.getElementById('cp-code').value = '';
    document.getElementById('cp-discount').value = '';
    loadCoupons();
  } catch (e) {
    toast('Error: ' + e.message, 'red');
  }
}

async function toggleCoupon(id, newActive) {
  try {
    await fetch(`${API_BASE}/coupons/${id}`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({ active: newActive })
    });
    loadCoupons();
  } catch { toast('Update failed', 'red'); }
}

async function deleteCoupon(id) {
  if (!confirm('Delete this coupon?')) return;
  try {
    const res = await fetch(`${API_BASE}/coupons/${id}`, {
      method: 'DELETE',
      headers: authHeaders()
    });
    if (!res.ok) throw new Error('Delete failed');
    toast('Coupon deleted', 'red');
    loadCoupons();
  } catch (e) {
    toast('Error: ' + e.message, 'red');
  }
}

// ============================================================
// PUSH CAMPAIGNS
// ============================================================
async function loadCampaignStats() {
  try {
    const res = await fetch(`${API_BASE}/push/stats`, { headers: authHeaders() });
    if (res.status === 401 || res.status === 403) { handleAdminSessionExpired('Session expired or unauthorized.', { preserveWork: isAnyAdminModalOpen() }); return; }
    const data = await res.json();
    if (data.success) {
      document.getElementById('push-total').textContent = data.total ?? 0;
      document.getElementById('push-promo').textContent = data.promoOptIn ?? 0;
      document.getElementById('push-order').textContent = data.orderOptIn ?? 0;
    }
  } catch {
    toast('Could not load push subscriber stats', 'red');
  }
}

async function sendPushCampaign() {
  const title = document.getElementById('camp-title')?.value.trim();
  const body  = document.getElementById('camp-body')?.value.trim();
  const url   = document.getElementById('camp-url')?.value.trim() || '/#shop';
  if (!title || !body) { toast('Title and message are required', 'red'); return; }
  const btn = document.getElementById('sendCampBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Sending...'; }
  try {
    const res = await fetch(`${API_BASE}/push/campaign`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ title, body, url }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      toast('Campaign failed: ' + (data.message || 'Error'), 'red');
      return;
    }
    toast(`Campaign sent to ${data.sent}/${data.total} opted-in subscribers!`, 'green');
    document.getElementById('camp-title').value = '';
    document.getElementById('camp-body').value = '';
    loadCampaignStats();
  } catch (e) {
    toast('Network error: ' + e.message, 'red');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Send Campaign to Opted-In Customers'; }
  }
}

// ============================================================
// SECURITY MONITOR
// ============================================================
async function loadSecurityEvents() {
  try {
    const res = await fetch(`${API_BASE}/security/events?limit=50`, { headers: authHeaders() });
    if (res.status === 401 || res.status === 403) { handleAdminSessionExpired('Session expired or unauthorized.', { preserveWork: isAnyAdminModalOpen() }); return; }
    const data = await res.json();
    if (!data.success) return;
    document.getElementById('sec-critical').textContent = data.summary24h?.critical ?? 0;
    document.getElementById('sec-warning').textContent  = data.summary24h?.warning ?? 0;
    const rows = data.events || [];
    document.getElementById('securityTable').innerHTML = rows.length
      ? rows.map(ev => `
        <tr>
          <td>${formatDate(ev.createdAt)}</td>
          <td><span class="badge ${ev.severity === 'critical' ? 'badge-red' : ev.severity === 'warning' ? 'badge-orange' : 'badge-gray'}">${escHtml(ev.severity)}</span></td>
          <td class="td-name">${escHtml(ev.type)}</td>
          <td>${escHtml(ev.ip || '—')}</td>
          <td>${escHtml(ev.path || '—')}</td>
          <td>${escHtml(ev.detail || '—')}</td>
        </tr>`).join('')
      : '<tr><td colspan="6" style="text-align:center;padding:2rem;color:var(--text2)">No security events recorded.</td></tr>';
  } catch {
    toast('Could not load security events', 'red');
  }
}

// ============================================================
// PAYMENT RECONCILIATION MONITOR
// ============================================================
let _recFilter = 'all';
let _recSearch = '';

function setReconcileFilter(val) {
  _recFilter = val || 'all';
  loadReconciliation();
}

let _recSearchTimer = null;
function searchReconcile(val) {
  _recSearch = (val || '').trim();
  clearTimeout(_recSearchTimer);
  _recSearchTimer = setTimeout(() => loadReconciliation(), 220);
}

function recPayStatusBadge(st) {
  const s = String(st || 'created').toLowerCase();
  const cls = s === 'captured' || s === 'paid' ? 'badge-green' : (s === 'failed' ? 'badge-red' : 'badge-orange');
  return `<span class="badge ${cls}">${escHtml(s.toUpperCase())}</span>`;
}

function recStateBadge(st) {
  const s = String(st || 'none').toLowerCase();
  const map = {
    reconciled: ['badge-green', 'Reconciled'],
    required: ['badge-orange', 'Reconciliation Required'],
    manual_investigation: ['badge-red', 'Manual Investigation'],
    pending: ['badge-gray', 'Pending'],
    failed: ['badge-red', 'Failed'],
    none: ['badge-gray', 'Completed'],
  };
  const [cls, lbl] = map[s] || ['badge-gray', s];
  return `<span class="badge ${cls}">${escHtml(lbl)}</span>`;
}

async function loadReconciliation() {
  const tbody = document.getElementById('reconcileTable');
  if (tbody) tbody.innerHTML = '<tr><td colspan="13" style="text-align:center;padding:1.5rem;color:var(--text2)">Loading Razorpay transactions...</td></tr>';
  try {
    const qs = new URLSearchParams({ filter: _recFilter, ...( _recSearch ? { q: _recSearch } : {} ) });
    const res = await fetch(`${API_BASE}/payments/reconciliation/summary?${qs.toString()}`, { headers: authHeaders() });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || 'Failed to load reconciliation data');

    const s = data.summary || {};
    document.getElementById('rec-total').textContent = s.totalTransactions ?? 0;
    document.getElementById('rec-captured').textContent = s.capturedPayments ?? 0;
    document.getElementById('rec-awaiting').textContent = s.awaitingVerification ?? 0;
    document.getElementById('rec-missing-order').textContent = s.capturedWithoutOrder ?? 0;
    document.getElementById('rec-failed').textContent = s.failedPayments ?? 0;
    document.getElementById('rec-reconciled').textContent = s.reconciledPayments ?? 0;
    document.getElementById('rec-investigation').textContent = s.manualInvestigation ?? 0;

    const rows = data.transactions || [];
    document.getElementById('recCount').textContent = rows.length;
    tbody.innerHTML = rows.length ? rows.map(tx => {
      const refId = tx.sessionId || tx.razorpayOrderId;
      const canReconcile = !tx.orderId && !tx.isOrphanPayment;
      return `
        <tr>
          <td style="font-family:monospace;font-size:0.78rem">${escHtml(tx.razorpayPaymentId || '—')}</td>
          <td style="font-family:monospace;font-size:0.78rem">${escHtml(tx.razorpayOrderId || '—')}</td>
          <td>${escHtml(tx.customerName || '—')}</td>
          <td style="font-size:0.8rem">${escHtml(tx.customerEmail || '—')}</td>
          <td style="font-size:0.8rem">${escHtml(tx.customerPhone || '—')}</td>
          <td style="font-weight:700;color:var(--orange)">₹${Number(tx.amount || 0).toLocaleString('en-IN')}</td>
          <td>${escHtml(tx.currency || 'INR')}</td>
          <td>${recPayStatusBadge(tx.paymentStatus)}</td>
          <td style="font-weight:600">${tx.orderId ? escHtml(tx.orderId) : '<span style="color:var(--red)">Missing</span>'}</td>
          <td style="font-size:0.78rem">${tx.paymentTimestamp ? new Date(tx.paymentTimestamp).toLocaleString('en-IN') : '—'}</td>
          <td>${recStateBadge(tx.reconciliationStatus)}</td>
          <td style="font-size:0.78rem">${tx.lastVerifiedAt ? new Date(tx.lastVerifiedAt).toLocaleString('en-IN') : 'Never'}</td>
          <td>
            <div class="action-btns" style="display:flex;gap:4px;flex-wrap:wrap">
              <button class="topbar-btn btn-ghost" style="padding:4px 8px;font-size:0.74rem" onclick="verifyPaymentTx('${escHtml(refId)}')">Verify</button>
              ${canReconcile ? `<button class="topbar-btn btn-primary" style="padding:4px 8px;font-size:0.74rem" onclick="reconcilePaymentTx('${escHtml(refId)}')">${tx.lastError ? 'Retry' : 'Reconcile'}</button>` : ''}
              <button class="topbar-btn btn-ghost" style="padding:4px 8px;font-size:0.74rem" onclick="viewReconcileTx('${escHtml(refId)}')">Details</button>
            </div>
          </td>
        </tr>`;
    }).join('') : '<tr><td colspan="13" style="text-align:center;padding:2rem;color:var(--text2)">No payment transactions match this filter.</td></tr>';
  } catch (err) {
    toast(err.message || 'Could not load reconciliation monitor', 'red');
    if (tbody) tbody.innerHTML = '<tr><td colspan="13" style="text-align:center;padding:2rem;color:var(--red)">Failed to load reconciliation monitor.</td></tr>';
  }
}

async function verifyPaymentTx(id) {
  try {
    toast('Verifying payment directly with Razorpay...', 'default');
    const res = await fetch(`${API_BASE}/payments/reconciliation/${encodeURIComponent(id)}/verify`, {
      method: 'POST',
      headers: authHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || 'Verification failed');
    if (data.alreadyConfirmed) toast('Order is already confirmed.', 'green');
    else if (data.captured) toast('Payment CAPTURED on Razorpay — ready to reconcile!', 'green');
    else if (data.flaggedForInvestigation) toast('Flagged for manual investigation: ' + (data.reason || ''), 'red');
    else toast(`Verified with Razorpay: status is ${(data.razorpayStatus || 'pending').toUpperCase()}`, 'default');
    loadReconciliation();
  } catch (err) {
    toast(err.message || 'Verification error', 'red');
  }
}

async function reconcilePaymentTx(id) {
  try {
    toast('Verifying with Razorpay & recovering order...', 'default');
    const res = await fetch(`${API_BASE}/payments/reconciliation/${encodeURIComponent(id)}/reconcile`, {
      method: 'POST',
      headers: authHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || 'Reconciliation failed');
    if (data.reconciled && data.order) {
      toast(`Recovered Order ${data.order.orderId} successfully!`, 'green');
    } else if (data.alreadyConfirmed) {
      toast(`Order ${data.order?.orderId || ''} was already confirmed.`, 'green');
    } else if (data.flaggedForInvestigation) {
      toast('Flagged for manual investigation: ' + (data.reason || ''), 'red');
    } else {
      toast(`Not captured on Razorpay (${data.razorpayStatus || 'pending'}). Order not created.`, 'default');
    }
    loadReconciliation();
  } catch (err) {
    toast(err.message || 'Reconciliation error', 'red');
  }
}

async function runReconcileSweep() {
  const btn = document.getElementById('runSweepBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Running...'; }
  try {
    const res = await fetch(`${API_BASE}/payments/reconciliation/run-sweep`, {
      method: 'POST',
      headers: authHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || 'Sweep failed');
    toast(`Sweep done: ${data.processed} checked, ${data.reconciled} recovered, ${data.flagged || 0} flagged.`, 'green');
    loadReconciliation();
  } catch (err) {
    toast(err.message || 'Auto-reconcile sweep failed', 'red');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Run Auto-Reconcile'; }
  }
}

async function viewReconcileTx(id) {
  try {
    const res = await fetch(`${API_BASE}/payments/reconciliation/${encodeURIComponent(id)}`, { headers: authHeaders() });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || 'Transaction not found');

    const s = data.session;
    const logs = data.logs || [];
    document.getElementById('reconcileModalTitle').textContent = `Transaction ${s.sessionId || s.razorpayOrderId}`;
    document.getElementById('reconcileModalBody').innerHTML = `
      <div style="background:var(--surface2);border-radius:var(--radius);padding:1rem;margin-bottom:1rem;font-size:0.84rem;line-height:1.7">
        <div>Session ID: <strong>${escHtml(s.sessionId)}</strong></div>
        <div>Razorpay Order ID: <strong style="font-family:monospace">${escHtml(s.razorpayOrderId)}</strong></div>
        <div>Razorpay Payment ID: <strong style="font-family:monospace">${escHtml(s.razorpayPaymentId || '—')}</strong></div>
        <div>Amount: <strong>₹${Number(s.total || 0).toLocaleString('en-IN')} ${escHtml(s.currency || 'INR')}</strong> · Status: ${recPayStatusBadge(s.razorpayStatus || s.status)} · Reconciliation: ${recStateBadge(s.reconciliationStatus)}</div>
        <div>Internal Order ID: <strong>${escHtml(s.orderId || 'Not Created')}</strong> · Retries: <strong>${s.retryCount || 0}</strong></div>
        ${s.reconciledAt ? `<div>Reconciled At: <strong>${new Date(s.reconciledAt).toLocaleString('en-IN')}</strong> by <strong>${escHtml(s.reconciledBy || 'automatic')}</strong></div>` : ''}
        ${s.needsInvestigationReason ? `<div style="margin-top:8px;padding:8px 10px;border-radius:6px;background:rgba(201,42,42,0.12);color:var(--red)"><strong>Investigation Required:</strong> ${escHtml(s.needsInvestigationReason)}</div>` : ''}
        ${s.lastError ? `<div style="margin-top:6px;color:var(--red)"><strong>Last Error:</strong> ${escHtml(s.lastError)}</div>` : ''}
      </div>
      <div style="font-size:0.76rem;text-transform:uppercase;color:var(--text2);font-weight:700;margin-bottom:6px">Reconciliation Audit Logs (${logs.length})</div>
      <div style="max-height:240px;overflow-y:auto;border:1px solid var(--border);border-radius:var(--radius)">
        <table style="width:100%;font-size:0.78rem">
          <thead><tr><th>Time</th><th>Trigger</th><th>Result</th><th>Status Change</th><th>Details</th></tr></thead>
          <tbody>
            ${logs.length ? logs.map(l => `
              <tr>
                <td>${l.processedAt ? new Date(l.processedAt).toLocaleString('en-IN') : '—'}</td>
                <td>${escHtml(l.trigger || 'automatic')}${l.adminEmail ? `<div style="font-size:0.7rem;color:var(--text2)">${escHtml(l.adminEmail)}</div>` : ''}</td>
                <td><strong>${escHtml(l.result)}</strong></td>
                <td>${escHtml(l.previousReconciliationStatus || '—')} → ${escHtml(l.newReconciliationStatus || '—')}</td>
                <td>${escHtml(l.errorDetails || (l.orderId ? `Order ${l.orderId}` : '—'))}</td>
              </tr>`).join('') : '<tr><td colspan="5" style="text-align:center;padding:1rem;color:var(--text2)">No audit logs yet.</td></tr>'}
          </tbody>
        </table>
      </div>`;
    openModal('reconcileModal');
  } catch (err) {
    toast(err.message || 'Could not load transaction details', 'red');
  }
}

// ============================================================
// SETTINGS (Persisted in MongoDB via /api/settings)
// ============================================================
async function loadSettings() {
  const apiEl = document.getElementById('set-api');
  if (apiEl) apiEl.value = API_BASE;
  try {
    const [setRes, cfgRes] = await Promise.all([
      fetch(`${API_BASE}/settings`),
      fetch(`${API_BASE}/config`),
    ]);
    const setData = await setRes.json().catch(() => ({}));
    const cfgData = await cfgRes.json().catch(() => ({}));
    const s = setData.settings;
    if (s) {
      if (document.getElementById('set-name')) document.getElementById('set-name').value = s.storeName || '';
      if (document.getElementById('set-tag')) document.getElementById('set-tag').value = s.tagline || '';
      if (document.getElementById('set-phone')) document.getElementById('set-phone').value = s.phone || '';
      if (document.getElementById('set-email')) document.getElementById('set-email').value = s.email || '';
      if (document.getElementById('set-addr')) document.getElementById('set-addr').value = s.address || '';
      if (document.getElementById('set-free')) document.getElementById('set-free').value = s.freeDeliveryAbove ?? 999;
      if (document.getElementById('set-dcharge')) document.getElementById('set-dcharge').value = s.deliveryCharge ?? 79;
    }
    const rzpEl = document.getElementById('set-rzp');
    if (rzpEl && cfgData.success) {
      rzpEl.value = `${String(cfgData.razorpayMode || 'test').toUpperCase()} — ${cfgData.razorpayKeyId || 'Not configured'}`;
    }
  } catch {
    toast('Could not load store settings', 'red');
  }
}

async function saveSettings() {
  try {
    const payload = {
      storeName: document.getElementById('set-name')?.value.trim(),
      tagline: document.getElementById('set-tag')?.value.trim(),
      phone: document.getElementById('set-phone')?.value.trim(),
      email: document.getElementById('set-email')?.value.trim(),
      address: document.getElementById('set-addr')?.value.trim(),
      freeDeliveryAbove: Number(document.getElementById('set-free')?.value || 0),
      deliveryCharge: Number(document.getElementById('set-dcharge')?.value || 0),
    };
    const res = await fetch(`${API_BASE}/settings`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || 'Could not save settings');
    toast('Store settings saved to database!', 'green');
  } catch (err) {
    toast(err.message || 'Failed to save settings', 'red');
  }
}

async function testAPI() {
  try {
    const res  = await fetch(`${API_BASE}/health`);
    const data = await res.json();
    toast('API connected: ' + (data.message || 'OK'), 'green');
  } catch { toast('Cannot reach API', 'red'); }
}

// ============================================================
// IMAGE UPLOAD HELPERS
// ============================================================
function handleImageFile(event) {
  const file = event.target.files[0];
  if (!file) return;
  if (!ALLOWED_IMAGE_MIME.includes(file.type)) { toast('Allowed formats: JPG, PNG, WebP, GIF', 'red'); event.target.value = ''; return; }
  if (file.size > 2 * 1024 * 1024) { toast('Image must be under 2MB', 'red'); event.target.value = ''; return; }
  const reader = new FileReader();
  reader.onload = e => setImagePreview(e.target.result, `📁 ${file.name} (${(file.size/1024).toFixed(0)}KB)`);
  reader.readAsDataURL(file);
}

function loadImageFromUrl() {
  const url = document.getElementById('p-img-url').value.trim();
  if (!url) return;
  if (!url.startsWith('http')) { toast('Enter a valid URL starting with http', 'red'); return; }
  const testImg = new Image();
  testImg.onload = () => { setImagePreview(url, 'URL: ' + url.slice(0,45) + (url.length > 45 ? '…' : '')); toast('Image loaded!', 'green'); };
  testImg.onerror = () => { toast('Cannot load image from that URL. Try uploading directly.', 'red'); };
  testImg.src = url;
}

function setImagePreview(src, sourceLabel) {
  document.getElementById('p-image').value = src;
  document.getElementById('imgPreview').src = resolveAdminMediaUrl(src);
  document.getElementById('imgSource').textContent = sourceLabel || '';
  document.getElementById('imgUploadPlaceholder').style.display = 'none';
  document.getElementById('imgPreviewWrap').style.display = 'block';
  document.getElementById('imgUploadArea').style.cursor = 'default';
}

function clearImage() {
  document.getElementById('p-image').value = '';
  document.getElementById('p-img-url').value = '';
  document.getElementById('p-img-file').value = '';
  document.getElementById('imgPreview').src = '';
  document.getElementById('imgSource').textContent = '';
  document.getElementById('imgUploadPlaceholder').style.display = 'block';
  document.getElementById('imgPreviewWrap').style.display = 'none';
  document.getElementById('imgUploadArea').style.cursor = 'pointer';
}

// ============================================================
// MODAL HELPERS
// ============================================================
function openModal(id)  { document.getElementById(id).classList.add('open'); }
function closeModal(id) { document.getElementById(id).classList.remove('open'); }
document.querySelectorAll('.modal-overlay').forEach(m => m.addEventListener('click', e => { if (e.target === m) m.classList.remove('open'); }));

// ============================================================
// TOAST
// ============================================================
function toast(msg, type = 'default') {
  const el = document.getElementById('toast');
  const icons = { green: '<i class="ph ph-check-circle"></i>', red: '<i class="ph ph-x-circle"></i>', default: 'ℹ️' };
  el.innerHTML = `<span>${icons[type]||'ℹ️'}</span> ${msg}`;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3500);
}

// ============================================================
// HELPERS
// ============================================================
function statusBadge(status) {
  const map = {
    pending:'badge-gray', confirmed:'badge-blue', preparing:'badge-orange', packed:'badge-orange',
    out_for_delivery:'badge-orange', delivered:'badge-green', cancelled:'badge-red'
  };
  const labels = {
    pending:'Pending', confirmed:'Confirmed', preparing:'Preparing', packed:'Packed',
    out_for_delivery:'Out for Delivery', delivered:'Delivered', cancelled:'Cancelled'
  };
  return `<span class="badge ${map[status]||'badge-gray'}">${labels[status]||status||'Confirmed'}</span>`;
}

function formatDate(d) {
  if (!d) return '-';
  return new Date(d).toLocaleDateString('en-IN', { day:'2-digit', month:'short', year:'numeric' });
}

// ============================================================
// ADMIN PWA SERVICE WORKER, INSTALL & ADMIN PUSH NOTIFICATIONS
// ============================================================
let _adminSwReg = null;
let _adminWaitingSw = null;
let _adminDeferredInstall = null;

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  _adminDeferredInstall = e;
  const btn = document.getElementById('adminInstallBtn');
  if (btn) btn.style.display = 'inline-flex';
});

window.addEventListener('appinstalled', () => {
  _adminDeferredInstall = null;
  const btn = document.getElementById('adminInstallBtn');
  if (btn) btn.style.display = 'none';
  toast('Swamy Bakery Admin installed!', 'green');
});

async function triggerAdminInstall() {
  if (_adminDeferredInstall) {
    _adminDeferredInstall.prompt();
    const choice = await _adminDeferredInstall.userChoice.catch(() => null);
    if (choice?.outcome === 'accepted') _adminDeferredInstall = null;
    return;
  }
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  toast(
    isIos
      ? 'On iPhone/iPad: tap Share → Add to Home Screen in Safari.'
      : 'Use your browser menu (⋮) → Install app / Add to Home Screen.',
    'default'
  );
}

function applyAdminSwUpdate() {
  if (_adminWaitingSw) {
    _adminWaitingSw.postMessage({ type: 'SKIP_WAITING' });
  }
  location.reload();
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('/admin/sw.js', { scope: '/admin/' });
      _adminSwReg = reg;
      if (reg.waiting) {
        _adminWaitingSw = reg.waiting;
        document.getElementById('adminSwUpdateBar')?.classList.add('show');
      }
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener('statechange', () => {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) {
            _adminWaitingSw = nw;
            document.getElementById('adminSwUpdateBar')?.classList.add('show');
          }
        });
      });
    } catch (err) {
      console.warn('Admin SW registration skipped:', err.message);
    }
  });
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  return Uint8Array.from([...rawData].map(c => c.charCodeAt(0)));
}

function readAdminPushCheckboxes() {
  return {
    newOrder: Boolean(document.getElementById('ap-newOrder')?.checked),
    orderCancelled: Boolean(document.getElementById('ap-orderCancelled')?.checked),
    reconciliationAlert: Boolean(document.getElementById('ap-reconciliationAlert')?.checked),
    lowStock: Boolean(document.getElementById('ap-lowStock')?.checked),
    shiprocketFailure: Boolean(document.getElementById('ap-shiprocketFailure')?.checked),
    shiprocketUpdate: Boolean(document.getElementById('ap-shiprocketUpdate')?.checked),
  };
}

async function loadAdminPushState() {
  const statusEl = document.getElementById('adminPushStatus');
  const enBtn = document.getElementById('enableAdminPushBtn');
  const disBtn = document.getElementById('disableAdminPushBtn');
  if (!statusEl) return;

  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    statusEl.textContent = 'Push notifications are not supported in this browser. On iPhone, install to Home Screen in Safari 16.4+ first.';
    if (enBtn) enBtn.disabled = true;
    return;
  }

  try {
    const reg = _adminSwReg || await navigator.serviceWorker.getRegistration('/admin/');
    const sub = await reg?.pushManager?.getSubscription();
    const qs = sub?.endpoint ? `?endpoint=${encodeURIComponent(sub.endpoint)}` : '';
    const res = await fetch(`${API_BASE}/admin/push/preferences${qs}`, { headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    const prefs = data.preferences || {};
    Object.keys(prefs).forEach(k => {
      const cb = document.getElementById('ap-' + k);
      if (cb) cb.checked = Boolean(prefs[k]);
    });

    if (Notification.permission === 'denied') {
      statusEl.innerHTML = '<strong style="color:var(--red)">Blocked in browser settings.</strong> Re-enable notifications for this site in your browser settings.';
      if (enBtn) enBtn.style.display = 'none';
      if (disBtn) disBtn.style.display = 'none';
    } else if (sub && data.subscribed) {
      statusEl.innerHTML = `<strong style="color:var(--green)">Active on this device</strong> (${data.deviceCount || 1} subscribed admin device${(data.deviceCount || 1) === 1 ? '' : 's'}).`;
      if (enBtn) enBtn.style.display = 'none';
      if (disBtn) disBtn.style.display = 'inline-flex';
    } else {
      statusEl.textContent = 'Not yet enabled on this device. Tap "Enable Admin Alerts" to receive instant paid order notifications.';
      if (enBtn) enBtn.style.display = 'inline-flex';
      if (disBtn) disBtn.style.display = 'none';
    }
  } catch {
    statusEl.textContent = 'Unable to check push status right now.';
  }
}

async function enableAdminPush() {
  if (!('Notification' in window) || !('serviceWorker' in navigator)) {
    toast('Push notifications are not supported on this browser.', 'red');
    return;
  }
  if (Notification.permission === 'denied') {
    toast('Notifications are blocked in browser settings.', 'red');
    return;
  }
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      toast('Notification permission was not granted.', 'red');
      loadAdminPushState();
      return;
    }
    const vapidRes = await fetch(`${API_BASE}/push/vapid-public-key`);
    const vapidData = await vapidRes.json();
    if (!vapidData.publicKey) throw new Error('VAPID public key is not configured on server');

    const reg = _adminSwReg || await navigator.serviceWorker.register('/admin/sw.js', { scope: '/admin/' });
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidData.publicKey),
      });
    }
    const saveRes = await fetch(`${API_BASE}/admin/push/subscribe`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        subscription: sub.toJSON(),
        preferences: readAdminPushCheckboxes(),
        deviceLabel: /mobile|android|iphone|ipad/i.test(navigator.userAgent) ? 'Admin Mobile' : 'Admin Desktop',
      }),
    });
    const saved = await saveRes.json();
    if (!saveRes.ok || !saved.success) throw new Error(saved.message || 'Failed to save admin subscription');
    toast('Admin push alerts enabled!', 'green');
    loadAdminPushState();
  } catch (err) {
    toast(err.message || 'Could not enable admin alerts', 'red');
  }
}

async function disableAdminPush() {
  try {
    const reg = _adminSwReg || await navigator.serviceWorker.getRegistration('/admin/');
    const sub = await reg?.pushManager?.getSubscription();
    const endpoint = sub?.endpoint;
    if (sub) await sub.unsubscribe();
    if (endpoint) {
      await fetch(`${API_BASE}/admin/push/unsubscribe`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ endpoint }),
      });
    }
    toast('Admin push alerts disabled for this device.', 'default');
    loadAdminPushState();
  } catch (err) {
    toast(err.message || 'Could not disable alerts', 'red');
  }
}

async function saveAdminPushPrefs() {
  try {
    const res = await fetch(`${API_BASE}/admin/push/preferences`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({ preferences: readAdminPushCheckboxes() }),
    });
    if (res.ok) toast('Notification preferences updated', 'green');
  } catch {}
}

async function sendTestAdminPush() {
  try {
    const res = await fetch(`${API_BASE}/admin/push/test`, {
      method: 'POST',
      headers: authHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || 'Failed to send test alert');
    if (data.total === 0) {
      toast('Enable Admin Alerts on this device first before sending a test notification.', 'red');
    } else {
      toast(`Test alert dispatched to ${data.sent}/${data.total} admin device(s)!`, 'green');
    }
  } catch (err) {
    toast(err.message || 'Test notification failed', 'red');
  }
}