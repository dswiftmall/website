/* ══════════════════════════════════════════════════════════════
   D-SWIFT MALL  |  kscript.js
   Requires supabase-client.js to be loaded first (used for
   login/signup session state AND for loading products — see below).
   Requires products-data.js to be loaded first (defines LOCAL_PRODUCTS,
   used ONLY as an offline/error fallback if the Supabase fetch fails).
   - Products load from the Supabase `products` table (includes both
     the official D-Swift Mall catalog and every seller-uploaded
     product from seller.html) — LOCAL_PRODUCTS is a fallback only.
   - Wishlist persists in localStorage — no backend, no login required
   - Cart persists in localStorage until paid for or removed
   - Checkout calls Paystack, then /api/verify-payment confirms the
     payment server-side and writes the order (see onPaymentSuccess).
   ══════════════════════════════════════════════════════════════ */

const DSWIFT_FEE      = 0.05;

const PAYSTACK_KEY    = 'pk_live_922af317e863e66276edd1d3f060c437429b2bc9'; // replace with your live key

// Paystack SUBACCOUNT this store's payments split/route to — the main
// account holder created this specifically for D-Swift Mall, so charges
// made under their account actually pay out to D-Swift Mall's own bank/
// MoMo, not theirs. Leave blank ('') to disable splitting entirely and
// send 100% to the main account instead.
const PAYSTACK_SUBACCOUNT_CODE = '';
// D-Swift Mall riders deliver only in these regions. Buyers elsewhere can
// still pay; the order is marked 'seller_arranged' in the database and
// they arrange delivery/pickup with the seller (see delivery_regions.sql).
const DELIVERY_REGIONS = ['Volta', 'Oti'];
const DELIVERY_PHONE  = '233592743167'; // delivery contact 0592743167 — international format, no + or leading 0
const CART_KEY        = 'swiftCart';
const WISHLIST_KEY    = 'swiftWishlist';

// ── Auth helpers ──────────────────────────────────
// Read from the legacy localStorage mirror that supabase-client.js keeps
// in sync (see syncLegacyUserStorage() there). Prefer sb.auth.getSession()
// directly in any new code.
function isLoggedIn() { return localStorage.getItem('swiftLoggedIn') === 'true'; }
function getUser()    { return JSON.parse(localStorage.getItem('swiftCurrentUser') || 'null'); }

// ── Cart persistence ───────────────────────────────
function loadCart() {
    try {
        const items = JSON.parse(localStorage.getItem(CART_KEY) || '[]');
        // Carts saved before item-selection existed won't have `selected` — default those to checked.
        return items.map(i => ({ ...i, selected: i.selected !== false }));
    }
    catch (_) { return []; }
}
function saveCart() {
    localStorage.setItem(CART_KEY, JSON.stringify(cart));
}

// ── Wishlist persistence (local only — no backend) ────
function loadWishlist() {
    try { return JSON.parse(localStorage.getItem(WISHLIST_KEY) || '[]'); }
    catch (_) { return []; }
}
function saveWishlist() {
    localStorage.setItem(WISHLIST_KEY, JSON.stringify(wishIds));
}

// ── Products cache ────────────────────────────────
let allProducts = [];
let productsCache = null; // full, unfiltered product list — fetched once from Supabase, then reused
let wishIds     = loadWishlist();
let cart        = loadCart();
let currentCategory = 'all';
let currentSearch   = '';
let hasScrolledForSearch = false;

// ── DOM refs ──────────────────────────────────────
const productsGrid   = document.getElementById('productsGrid');
const cartIcon       = document.getElementById('cartIcon');
const mobileCartIcon = document.getElementById('mobileCartIcon');
const mobCartBtn     = document.getElementById('mobCartBtn');
const cartContainer  = document.getElementById('cartContainer');
const closeCart      = document.getElementById('closeCart');
const overlay        = document.getElementById('overlay');
const cartItemsEl    = document.getElementById('cartItems');
const cartTotalEl    = document.getElementById('cartTotal');
const checkoutBtn    = document.querySelector('.checkout-btn');

// ════════════════════════════════════════════════
//  INIT
// ════════════════════════════════════════════════
async function init() {
    // Make sure the legacy localStorage mirror reflects the *current*
    // Supabase session before anything below reads isLoggedIn()/getUser()
    // — supabase-client.js's onAuthStateChange listener also does this,
    // but it fires asynchronously, so we await it explicitly here too.
    const { data: { session } } = await sb.auth.getSession();
    await syncLegacyUserStorage(session);

    injectPaystackScript();
    createSuccessModal();
    createProductModal();
    setupWishlistPanel();
    setupEventListeners();
    loadAndRenderBanners();
    loadAndRenderFlashSale();
    updateNavForUser();
    updateCart(); // reflect the cart restored from localStorage right away, not just after the next add/remove

    setupSearch();

    updateWishlistBadge(); // reflect the restored wishlist right away, not just after the next toggle

    // Deep-link into a category via ?cat=... (used by the footer "Categories" links)
    const urlCat = new URLSearchParams(window.location.search).get('cat');
    if (urlCat) {
        currentCategory = urlCat;
        document.querySelectorAll('.category-btn').forEach(b =>
            b.classList.toggle('active', b.getAttribute('data-cat') === urlCat));
    }

    // Load products
    await loadProducts(currentCategory);
}

// Fetches every product from Supabase once, mapping its columns to the
// same shape LOCAL_PRODUCTS already uses everywhere else in this file
// (id, sellerId, sellerName, sellerPhone, name, category, price,
// description, image, extraImages). Falls back to LOCAL_PRODUCTS only
// if the request itself fails (offline, misconfigured Supabase client,
// table missing) — not just because the table happens to be empty.
async function fetchAllProducts() {
    try {
        if (typeof sb === 'undefined') throw new Error('Supabase client not loaded');
        const { data, error } = await sb
            .from('products')
            .select('id, seller_id, seller_name, seller_phone, name, category, price, description, image, extra_images')
            .order('created_at', { ascending: false });
        if (error) throw error;

        return (data || []).map(p => ({
            id:           p.id,
            sellerId:     p.seller_id,
            sellerName:   p.seller_name || 'D-Swift Mall',
            sellerPhone:  p.seller_phone || null,
            name:         p.name,
            category:     p.category,
            price:        parseFloat(p.price),
            description:  p.description || '',
            image:        p.image,
            extraImages:  p.extra_images || [],
        }));
    } catch (err) {
        console.warn('Could not load products from Supabase, using offline fallback catalog:', err);
        return LOCAL_PRODUCTS;
    }
}

// Fisher–Yates shuffle — returns a NEW array in random order (original untouched)
function shuffleArray(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

async function loadProducts(cat = 'all') {
    // Shuffled once per page load, so every refresh shows a different order.
    // (Switching categories keeps that same order so products don't jump around while browsing.)
    if (!productsCache) productsCache = shuffleArray(await fetchAllProducts());
    allProducts = (!cat || cat === 'all')
        ? productsCache
        : productsCache.filter(p => p.category === cat);
    renderProducts();
}

// ════════════════════════════════════════════════
//  PRODUCT RENDERING
// ════════════════════════════════════════════════
function renderProducts() {
    if (!productsGrid) return;
    productsGrid.innerHTML = '';

    // Filter by search term
    const q = currentSearch.toLowerCase().trim();
    const filtered = q
        ? allProducts.filter(p =>
            p.name.toLowerCase().includes(q) ||
            p.category.toLowerCase().includes(q) ||
            (p.description && p.description.toLowerCase().includes(q)) ||
            (p.sellerName && p.sellerName.toLowerCase().includes(q))
          )
        : allProducts;

    if (!filtered.length) {
        productsGrid.innerHTML = q
            ? `<div style="text-align:center;padding:40px;color:#aaa;">
                <i class="fas fa-search" style="font-size:2rem;"></i>
                <p>No products found for "<strong>${q}</strong>"</p>
               </div>`
            : '<div style="text-align:center;padding:40px;color:#aaa;"><i class="fas fa-box-open" style="font-size:2rem;"></i><p>No products found.</p></div>';
        return;
    }
    filtered.forEach(product => {
        const wishlisted = wishIds.includes(product.id);
        const card = document.createElement('div');
        card.className = 'product-card';
        const sellerBadge = product.sellerId
            ? `<div style="font-size:0.65rem;color:#888;margin-top:2px;">by ${product.sellerName || 'Seller'}</div>`
            : '';
        card.innerHTML = `
            <div class="product-image" style="position:relative;cursor:pointer;" data-id="${product.id}">
                <img src="${product.image}" alt="${product.name}" loading="lazy"
                     onerror="this.style.background='#f0f0f0';this.src='';">
                <button class="heart-btn ${wishlisted ? 'active' : ''}" data-id="${product.id}" title="Wishlist">
                    <i class="${wishlisted ? 'fas' : 'far'} fa-heart"></i>
                </button>
            </div>
            <div class="product-info" style="cursor:pointer;" data-id="${product.id}">
                <div class="product-category">${product.category}</div>
                <h3 class="product-name">${product.name}</h3>
                ${sellerBadge}
                <div class="product-price">GH&#8373; ${parseFloat(product.price).toFixed(2)}</div>
                <div class="product-actions">
                    <button class="add-to-cart" data-id="${product.id}">Add to Cart</button>
                </div>
            </div>`;
        productsGrid.appendChild(card);
    });
}

function updateAllHearts() {
    document.querySelectorAll('.heart-btn').forEach(btn => {
        const id = parseInt(btn.getAttribute('data-id'));
        const on = wishIds.includes(id);
        btn.classList.toggle('active', on);
        btn.querySelector('i').className = on ? 'fas fa-heart' : 'far fa-heart';
    });
}

// ════════════════════════════════════════════════
//  WISHLIST
// ════════════════════════════════════════════════
function toggleWishlist(id) {
    const already = wishIds.includes(id);
    if (already) {
        wishIds = wishIds.filter(x => x !== id);
    } else {
        wishIds.push(id);
    }
    saveWishlist();
    updateWishlistBadge();
    updateAllHearts();
    return !already;
}

function isWishlisted(id) { return wishIds.includes(id); }

function updateWishlistBadge() {
    const count = wishIds.length;
    // Always visible, showing 0 when empty — same behaviour as the cart count
    document.querySelectorAll('.wishlist-badge').forEach(badge => {
        badge.textContent = count;
        badge.style.display = 'flex';
    });
}

// ── Notifications (placeholder — no backend yet) ──
// When a notifications table/source exists, replace the body of this
// function with a real fetch, and call updateNotifBadge(count) from
// init() the same way updateWishlistBadge()/updateCart() are called
// today. The markup, badge, and click target are already wired.
function openNotifications() {
    showNotification('Notifications are coming soon!');
}
function updateNotifBadge(count) {
    document.querySelectorAll('.notif-badge').forEach(badge => {
        if (count > 0) { badge.textContent = count; badge.style.display = 'flex'; }
        else badge.style.display = 'none';
    });
}

// ════════════════════════════════════════════════
//  PRODUCT MODAL
// ════════════════════════════════════════════════
function createProductModal() {
    const modal = document.createElement('div');
    modal.id = 'productModal';
    modal.innerHTML = `
    <div class="pm-backdrop" id="pmBackdrop"></div>
    <div class="pm-sheet" id="pmSheet">
        <button class="pm-close" id="pmClose"><i class="fas fa-times"></i></button>
        <div class="pm-gallery" id="pmGallery"></div>
        <div class="pm-thumbs" id="pmThumbs"></div>
        <div class="pm-body">
            <div class="pm-cat" id="pmCat"></div>
            <h2 class="pm-name" id="pmName"></h2>
            <div class="pm-price" id="pmPrice"></div>
            <div class="pm-seller" id="pmSeller"></div>
            <div class="pm-desc-label">Description</div>
            <div class="pm-desc" id="pmDesc"></div>
            <div class="pm-qty-row">
                <span class="pm-qty-label">Quantity</span>
                <div class="pm-qty">
                    <button type="button" id="pmQtyMinus" aria-label="Decrease quantity">&minus;</button>
                    <input type="number" id="pmQtyInput" min="1" max="99" value="1" inputmode="numeric" aria-label="Quantity">
                    <button type="button" id="pmQtyPlus" aria-label="Increase quantity">+</button>
                </div>
            </div>
            <div class="pm-actions">
                <button class="pm-wishlist-btn" id="pmWishBtn"><i class="fas fa-heart"></i> <span>Wishlist</span></button>
                <button class="pm-cart-btn" id="pmCartBtn"><i class="fas fa-shopping-cart"></i> Add to Cart</button>
            </div>
        </div>
    </div>`;
    document.body.appendChild(modal);

    // Styles for the quantity controls live here so no other file needs changing
    if (!document.getElementById('qtyStyles')) {
        const st = document.createElement('style');
        st.id = 'qtyStyles';
        st.textContent = `
            .pm-qty-row { display:flex; align-items:center; justify-content:space-between; margin:14px 0 4px; }
            .pm-qty-label { font-weight:600; font-size:.9rem; color:#444; }
            .pm-qty { display:flex; align-items:center; gap:8px; }
            .pm-qty button { width:34px; height:34px; border-radius:50%; border:1px solid #ddd; background:#fff;
                             font-size:1.1rem; line-height:1; cursor:pointer; }
            .pm-qty button:active { background:#f0f0f0; }
            .pm-qty input, .quantity-input { width:52px; height:34px; text-align:center; border:1px solid #ddd;
                             border-radius:8px; font-size:.95rem; font-family:inherit; -moz-appearance:textfield; }
            .quantity-input { width:46px; height:28px; font-size:.85rem; }
            .pm-qty input::-webkit-outer-spin-button, .pm-qty input::-webkit-inner-spin-button,
            .quantity-input::-webkit-outer-spin-button, .quantity-input::-webkit-inner-spin-button { -webkit-appearance:none; margin:0; }`;
        document.head.appendChild(st);
    }

    const qtyInput = document.getElementById('pmQtyInput');
    const clampQty = () => { let v = parseInt(qtyInput.value); if (isNaN(v) || v < 1) v = 1; qtyInput.value = Math.min(MAX_QTY, v); };
    document.getElementById('pmQtyMinus').addEventListener('click', () => { qtyInput.value = Math.max(1, (parseInt(qtyInput.value) || 1) - 1); });
    document.getElementById('pmQtyPlus').addEventListener('click',  () => { qtyInput.value = Math.min(MAX_QTY, (parseInt(qtyInput.value) || 1) + 1); });
    qtyInput.addEventListener('change', clampQty);

    document.getElementById('pmBackdrop').addEventListener('click', closeProductModal);
    document.getElementById('pmClose').addEventListener('click', closeProductModal);
}

function openProductModal(product) {
    const allImages = [product.image, ...(product.extraImages || [])].filter(Boolean);
    const gallery   = document.getElementById('pmGallery');
    const thumbs    = document.getElementById('pmThumbs');

    gallery.innerHTML = allImages.length
        ? `<img src="${allImages[0]}" class="pm-main-img" id="pmMainImg" alt="${product.name}">`
        : `<div class="pm-no-img"><i class="fas fa-image"></i></div>`;
    thumbs.innerHTML  = allImages.length > 1
        ? allImages.map((img, i) =>
            `<img src="${img}" class="pm-thumb ${i===0?'active':''}" onclick="switchModalImg(this,'${img}')" alt="img${i}">`
          ).join('') : '';

    document.getElementById('pmCat').textContent   = product.category || '';
    document.getElementById('pmName').textContent  = product.name;
    document.getElementById('pmPrice').textContent = `GH₵ ${parseFloat(product.price).toFixed(2)}`;
    document.getElementById('pmSeller').innerHTML  = product.sellerId
        ? `<i class="fas fa-store"></i> Sold by ${product.sellerName || 'Seller'}`
        : `<i class="fas fa-store"></i> Sold by D-Swift Mall`;
    document.getElementById('pmDesc').textContent  = product.description || 'No description provided.';

    const wishBtn    = document.getElementById('pmWishBtn');
    const wishlisted = isWishlisted(product.id);
    wishBtn.classList.toggle('active', wishlisted);
    wishBtn.querySelector('span').textContent = wishlisted ? 'Wishlisted' : 'Wishlist';

    wishBtn.onclick = async () => {
        const now = await toggleWishlist(product.id);
        wishBtn.classList.toggle('active', now);
        wishBtn.querySelector('span').textContent = now ? 'Wishlisted' : 'Wishlist';
        showNotification(now ? `${product.name} added to wishlist!` : 'Removed from wishlist.');
    };
    document.getElementById('pmQtyInput').value = 1;
    document.getElementById('pmCartBtn').onclick = () => {
        const qty = parseInt(document.getElementById('pmQtyInput').value) || 1;
        addToCart(product.id, qty);
        closeProductModal();
    };

    document.getElementById('productModal').classList.add('open');
    document.body.style.overflow = 'hidden';
}

function closeProductModal() {
    document.getElementById('productModal').classList.remove('open');
    document.body.style.overflow = '';
}
function switchModalImg(thumb, src) {
    document.getElementById('pmMainImg').src = src;
    document.querySelectorAll('.pm-thumb').forEach(t => t.classList.remove('active'));
    thumb.classList.add('active');
}

// ════════════════════════════════════════════════
//  CART
// ════════════════════════════════════════════════
const MAX_QTY = 99;
function addToCart(id, qty = 1) {
    const product = allProducts.find(p => p.id === id);
    if (!product) return;
    qty = Math.min(MAX_QTY, Math.max(1, parseInt(qty) || 1));
    const existing = cart.find(i => i.id === id);
    if (existing) existing.quantity = Math.min(MAX_QTY, existing.quantity + qty);
    else cart.push({ ...product, quantity: qty, selected: true });
    updateCart();
    showNotification(qty > 1 ? `${product.name} ×${qty} added to cart!` : `${product.name} added to cart!`);
}
function removeFromCart(id) {
    cart = cart.filter(i => i.id !== id);
    updateCart();
}
function updateQuantity(id, change) {
    const item = cart.find(i => i.id === id);
    if (!item) return;
    item.quantity = Math.min(MAX_QTY, item.quantity + change);
    if (item.quantity <= 0) removeFromCart(id);
    else updateCart();
}
// Used when someone types a quantity straight into the cart box
function setQuantity(id, qty) {
    const item = cart.find(i => i.id === id);
    if (!item) return;
    qty = parseInt(qty);
    if (isNaN(qty) || qty < 1) qty = 1;
    item.quantity = Math.min(MAX_QTY, qty);
    updateCart();
}
function toggleItemSelected(id, checked) {
    const item = cart.find(i => i.id === id);
    if (!item) return;
    item.selected = checked;
    updateCart();
}
function toggleSelectAll(checked) {
    cart.forEach(i => { i.selected = checked; });
    updateCart();
}
function getSelectedCartItems() {
    return cart.filter(i => i.selected !== false);
}
function updateCart() {
    saveCart();
    const selectedItems = getSelectedCartItems();
    const total = selectedItems.reduce((s, i) => s + i.price * i.quantity, 0);

    if (cart.length === 0) {
        cartItemsEl.innerHTML = `<div class="cart-empty"><i class="fas fa-shopping-cart"></i><p>Your cart is empty</p></div>`;
    } else {
        const allSelected = cart.every(i => i.selected !== false);

        let html = `
            <div class="cart-select-all-row">
                <label class="cart-select-all">
                    <input type="checkbox" id="cartSelectAll" ${allSelected ? 'checked' : ''}>
                    Select all
                </label>
                <span class="cart-select-count">${selectedItems.length} of ${cart.length} selected</span>
            </div>`;

        html += cart.map(item => {
            const isSelected = item.selected !== false;
            return `
                <div class="cart-item ${isSelected ? '' : 'unselected'}">
                    <div class="cart-item-checkbox">
                        <input type="checkbox" class="item-select" data-id="${item.id}" ${isSelected ? 'checked' : ''}>
                    </div>
                    <div class="cart-item-image"><img src="${item.image}" alt="${item.name}" onerror="this.style.display='none'"></div>
                    <div class="cart-item-details">
                        <div class="cart-item-name">${item.name}</div>
                        <div class="cart-item-price">GH&#8373; ${item.price.toFixed(2)}</div>
                        <div class="cart-item-controls">
                            <button class="quantity-btn minus" data-id="${item.id}">-</button>
                            <input type="number" class="quantity-input" data-id="${item.id}" min="1" max="99" inputmode="numeric" value="${item.quantity}" aria-label="Quantity">
                            <button class="quantity-btn plus"  data-id="${item.id}">+</button>
                            <button class="remove-item" data-id="${item.id}"><i class="fas fa-trash"></i></button>
                        </div>
                    </div>
                </div>`;
        }).join('');

        cartItemsEl.innerHTML = html;

        document.getElementById('cartSelectAll')?.addEventListener('change', e => toggleSelectAll(e.target.checked));
        document.querySelectorAll('.item-select').forEach(cb =>
            cb.addEventListener('change', e => toggleItemSelected(parseInt(e.currentTarget.getAttribute('data-id')), e.currentTarget.checked)));
        document.querySelectorAll('.quantity-btn.minus').forEach(btn =>
            btn.addEventListener('click', e => updateQuantity(parseInt(e.currentTarget.getAttribute('data-id')), -1)));
        document.querySelectorAll('.quantity-btn.plus').forEach(btn =>
            btn.addEventListener('click', e => updateQuantity(parseInt(e.currentTarget.getAttribute('data-id')), 1)));
        document.querySelectorAll('.quantity-input').forEach(inp =>
            inp.addEventListener('change', e => setQuantity(parseInt(e.currentTarget.getAttribute('data-id')), e.currentTarget.value)));
    }

    if (cartTotalEl)  cartTotalEl.textContent = `GH₵ ${total.toFixed(2)}`;
    if (checkoutBtn)  checkoutBtn.disabled     = selectedItems.length === 0;

    const count = cart.reduce((s, i) => s + i.quantity, 0);
    document.querySelectorAll('.cart-count').forEach(el => el.textContent = count);
}

// ════════════════════════════════════════════════
//  CHECKOUT (Paystack → place_order() Postgres function)
// ════════════════════════════════════════════════
function injectPaystackScript() {
    if (document.getElementById('paystackScript')) return;
    const s = document.createElement('script');
    s.id = 'paystackScript'; s.src = 'https://js.paystack.co/v1/inline.js'; s.async = true;
    document.head.appendChild(s);
}

// ════════════════════════════════════════════════
//  ORDER SUCCESS MODAL  (shown right after payment)
// ════════════════════════════════════════════════
function injectSuccessModalStyles() {
    if (document.getElementById('smStyles')) return;
    const style = document.createElement('style');
    style.id = 'smStyles';
    style.textContent = `
        #successModal, #errorModal { display:none; position:fixed; inset:0; z-index:4000; align-items:center; justify-content:center; padding:20px; }
        #successModal.open, #errorModal.open { display:flex; }
        #successModal .sm-backdrop, #errorModal .sm-backdrop { position:absolute; inset:0; background:rgba(26,26,46,0.55); backdrop-filter:blur(2px); }
        #successModal .sm-box, #errorModal .sm-box { position:relative; background:#fff; border-radius:20px; width:100%; max-width:400px; overflow:hidden; box-shadow:0 20px 60px rgba(0,0,0,0.3); text-align:center; font-family:'Poppins',Arial,sans-serif; max-height:90vh; overflow-y:auto; }
        #successModal .sm-top, #errorModal .sm-top { background:linear-gradient(135deg,#1DBF73,#0ea968); padding:34px 24px 26px; color:#fff; }
        #successModal .sm-check, #errorModal .sm-check { width:68px; height:68px; border-radius:50%; background:rgba(255,255,255,0.2); margin:0 auto 12px; display:flex; align-items:center; justify-content:center; font-size:2.2rem; }
        #successModal .sm-top h2, #errorModal .sm-top h2 { font-size:1.3rem; margin:0 0 4px; color:#fff; }
        #successModal .sm-top p, #errorModal .sm-top p { font-size:0.85rem; opacity:0.9; margin:0; color:#fff; }
        #successModal .sm-body, #errorModal .sm-body { padding:22px 26px 26px; }
        #successModal .sm-ref, #errorModal .sm-ref { font-size:0.78rem; color:#888; background:#f6f7fb; border-radius:8px; padding:8px 12px; margin-bottom:14px; font-family:monospace; letter-spacing:0.3px; }
        #successModal .sm-ref b, #errorModal .sm-ref b { color:#1a1a2e; }
        #successModal .sm-row, #errorModal .sm-row { display:flex; justify-content:space-between; align-items:center; font-size:0.85rem; color:#555; padding:7px 0; border-bottom:1px solid #f0f0f0; }
        #successModal .sm-row:last-of-type, #errorModal .sm-row:last-of-type { border-bottom:none; }
        #successModal .sm-row .val, #errorModal .sm-row .val { font-weight:700; color:#1a1a2e; }
        #successModal .sm-note, #errorModal .sm-note { display:flex; align-items:flex-start; gap:8px; text-align:left; background:#f0fbf8; border:1px solid #d4f2ec; border-radius:10px; padding:10px 12px; margin:14px 0 18px; font-size:0.78rem; color:#333; }
        #successModal .sm-note i, #errorModal .sm-note i { color:#1DBF73; margin-top:2px; }
        #successModal .sm-actions, #errorModal .sm-actions { display:flex; flex-direction:column; gap:10px; }
        #successModal .sm-btn, #errorModal .sm-btn { display:block; width:100%; padding:12px; border-radius:30px; font-size:0.9rem; font-weight:700; cursor:pointer; border:none; text-decoration:none; font-family:inherit; transition:opacity 0.2s; box-sizing:border-box; }
        #successModal .sm-btn.primary, #errorModal .sm-btn.primary { background:#ff4b2b; color:#fff; }
        #successModal .sm-btn.secondary, #errorModal .sm-btn.secondary { background:#f0f0f0; color:#1a1a2e; }
        #successModal .sm-btn.whatsapp, #errorModal .sm-btn.whatsapp { background:#25D366; color:#fff; }
        #successModal .sm-btn.whatsapp i, #errorModal .sm-btn.whatsapp i { margin-right:4px; }
        #successModal .sm-btn:hover, #errorModal .sm-btn:hover { opacity:0.9; }
        #errorModal .sm-note i { color:#c0392b !important; }
    `;
    document.head.appendChild(style);
}

function createSuccessModal() {
    if (document.getElementById('successModal')) return;
    injectSuccessModalStyles();
    const modal = document.createElement('div');
    modal.id = 'successModal';
    modal.innerHTML = `
    <div class="sm-backdrop" id="smBackdrop"></div>
    <div class="sm-box">
        <div class="sm-top">
            <div class="sm-check"><i class="fas fa-check"></i></div>
            <h2>Order Confirmed!</h2>
            <p>Payment received. Thank you for your order!</p>
        </div>
        <div class="sm-body">
            <div class="sm-ref">Order Ref: <b id="smRef"></b></div>
            <div id="smItems"></div>
            <div class="sm-row"><span>Total Paid</span><span class="val" id="smTotal"></span></div>
            <div class="sm-actions">
                <a class="sm-btn whatsapp" id="smDeliveryBtn" href="#" target="_blank" rel="noopener"><i class="fab fa-whatsapp"></i> Message Delivery</a>
                <button class="sm-btn secondary" id="smCloseBtn">Continue Shopping</button>
            </div>
        </div>
    </div>`;
    document.body.appendChild(modal);
    document.getElementById('smBackdrop').addEventListener('click', closeSuccessModal);
    document.getElementById('smCloseBtn').addEventListener('click', closeSuccessModal);
}

function showSuccessModal(ref, items, total, arrangeWithSeller = false) {
    document.getElementById('smRef').textContent = ref;
    document.getElementById('smTotal').textContent = `GH₵ ${total.toFixed(2)}`;
    document.getElementById('smItems').innerHTML = items.map(i =>
        `<div class="sm-row"><span>${i.name} &times;${i.qty}</span><span class="val">GH&#8373; ${(i.price * i.qty).toFixed(2)}</span></div>`
    ).join('');

    // Opens WhatsApp to the delivery number with the order details already typed in
    const user      = getUser();
    const itemsText = items.map(i => `${i.name} x${i.qty}`).join(', ');
    const waMsg = `Hi, I just placed order #${ref} on D-Swift Mall (${itemsText}) — total GH₵ ${total.toFixed(2)}. `
                + `My name is ${user ? user.name : 'a D-Swift Mall buyer'}`
                + `${user && user.phone ? ` and my number is ${user.phone}` : ''}`
                + `${user && user.location ? `, delivery address: ${user.location}` : ''}.\n\n`
                + `Please confirm and let me know when it's on its way!`;
    const deliveryBtn = document.getElementById('smDeliveryBtn');
    deliveryBtn.href = `https://wa.me/${DELIVERY_PHONE}?text=${encodeURIComponent(waMsg)}`;
    deliveryBtn.style.display = arrangeWithSeller ? 'none' : '';

    // Outside the delivery regions: show each seller's contact instead.
    let arrangeBox = document.getElementById('smArrangeBox');
    if (!arrangeBox) {
        arrangeBox = document.createElement('div');
        arrangeBox.id = 'smArrangeBox';
        document.getElementById('smItems').insertAdjacentElement('afterend', arrangeBox);
    }
    if (arrangeWithSeller) {
        const sellers = new Map();
        items.forEach(i => {
            const key = i.sellerPhone || i.sellerName || 'D-Swift Mall';
            if (!sellers.has(key)) sellers.set(key, { name: i.sellerName || 'Seller', phone: i.sellerPhone, items: [] });
            sellers.get(key).items.push(i.name);
        });
        const toIntl = p => {
            let d = String(p || '').replace(/[^0-9]/g, '');
            if (d.startsWith('0') && d.length === 10) d = '233' + d.slice(1);
            return d;
        };
        arrangeBox.innerHTML =
            '<div style="background:#fff4e5;border:1px solid #ffd699;border-radius:12px;padding:12px;margin:12px 0;text-align:left;">'
            + '<div style="font-weight:800;color:#b26a00;margin-bottom:4px;">Arrange delivery with the seller</div>'
            + '<div style="font-size:.85rem;color:#333;margin-bottom:8px;">D-Swift Mall delivery is only available in Volta and Oti regions for now. Contact the seller to agree on delivery or pickup.</div>'
            + [...sellers.values()].map(s => {
                const msg = `Hello ${s.name}, I bought ${s.items.join(', ')} from you on D-Swift Mall (order ${ref}). `
                          + `Delivery isn't available in my area — can we arrange delivery or pickup?`;
                return '<div style="background:#fff;border-radius:10px;padding:10px;margin-top:6px;">'
                    + `<div style="font-weight:700;">${escHtmlJs(s.name)}</div>`
                    + `<div style="font-size:.8rem;color:#666;">${escHtmlJs(s.items.join(', '))}</div>`
                    + (s.phone
                        ? `<div style="display:flex;gap:8px;margin-top:8px;">`
                          + `<a href="tel:${escAttrJs(s.phone)}" style="flex:1;text-align:center;padding:8px;border:1.5px solid #ccc;border-radius:8px;color:#333;text-decoration:none;"><i class="fas fa-phone"></i> Call</a>`
                          + `<a href="https://wa.me/${toIntl(s.phone)}?text=${encodeURIComponent(msg)}" target="_blank" rel="noopener" style="flex:1;text-align:center;padding:8px;background:#25d366;border-radius:8px;color:#fff;text-decoration:none;"><i class="fab fa-whatsapp"></i> WhatsApp</a>`
                          + `</div>`
                        : '<div style="font-size:.8rem;color:#666;margin-top:4px;">No phone on file — contact D-Swift Mall support.</div>')
                    + '</div>';
            }).join('')
            + '</div>';
        arrangeBox.style.display = 'block';
    } else {
        arrangeBox.innerHTML = '';
        arrangeBox.style.display = 'none';
    }

    const modalEl = document.getElementById('successModal');
    modalEl.classList.add('open');
    modalEl.style.display = 'flex';
    document.body.style.overflow = 'hidden';
}

function closeSuccessModal() {
    const modalEl = document.getElementById('successModal');
    modalEl.classList.remove('open');
    modalEl.style.display = 'none';
    document.body.style.overflow = '';
}

function handleCheckout() {
    if (!cart.length) return;
    const selectedItems = getSelectedCartItems();
    if (!selectedItems.length) {
        showNotification('Please select at least one item to check out.');
        return;
    }
    if (!isLoggedIn()) {
        showNotification('Please login to checkout!');
        setTimeout(() => window.location.href = 'login.html', 1200);
        return;
    }
    const user = getUser();
    if (!user) { window.location.href = 'login.html'; return; }

    if (!user.phone) {
        showNotification('Please add a phone number to your profile first.');
        setTimeout(() => window.location.href = 'profile.html', 1400);
        return;
    }
    if (!user.location) {
        showNotification('Please add a delivery address to your profile first.');
        setTimeout(() => window.location.href = 'profile.html', 1400);
        return;
    }
    if (!user.region) {
        showNotification('Please choose your region in your profile first.');
        setTimeout(() => window.location.href = 'profile.html', 1400);
        return;
    }

    const arrangeWithSeller = !DELIVERY_REGIONS.includes(user.region);
    if (arrangeWithSeller) {
        const ok = window.confirm(
            'Delivery not available in your location yet.\n\n'
            + `D-Swift Mall currently delivers only in Volta and Oti regions, and your profile says ${user.region}.\n\n`
            + 'You can still buy now and arrange delivery or pickup directly with the seller — '
            + 'their contact will be shown right after payment.\n\nContinue to payment?'
        );
        if (!ok) return;
    }

    const total     = selectedItems.reduce((s, i) => s + i.price * i.quantity, 0);
    const totalKobo = Math.round(total * 100);

    if (typeof PaystackPop === 'undefined') {
        showNotification('Payment system loading… please try again in a moment.');
        return;
    }

    const ref = 'DSWIFTMALL-' + Date.now();
    const handler = PaystackPop.setup({
        key:      PAYSTACK_KEY,
        email:    user.email,
        amount:   totalKobo,
        currency: 'GHS',
        ref,
        subaccount: PAYSTACK_SUBACCOUNT_CODE || undefined,
        metadata: { custom_fields: [
            { display_name: 'Customer', variable_name: 'customer', value: user.name },
            { display_name: 'Items', variable_name: 'items', value: selectedItems.map(i => `${i.name} x${i.quantity}`).join(', ') }
        ]},
        callback: response => onPaymentSuccess(response, user, selectedItems, total, arrangeWithSeller),
        onClose:  () => showNotification('Payment cancelled.')
    });
    handler.openIframe();
}

async function onPaymentSuccess(response, user, paidItems, total, arrangeWithSeller = false) {
    const ref = response.reference;

    showNotification('Verifying your payment…');

    let verifyRes;
    try {
        verifyRes = await fetch('/api/verify-payment', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                reference: ref,
                buyerId:   user.id,
                items:     paidItems.map(i => ({ id: i.id, qty: i.quantity })),
            }),
        });
    } catch (err) {
        // Network failure talking to our own server — payment may still be
        // fine on Paystack's side, but we can't confirm it here, so don't
        // show success or touch the cart. Keep the reference visible so
        // support can look it up manually.
        showNotification(`Could not reach the server to confirm payment. Reference: ${ref} — please contact support.`);
        return;
    }

    if (!verifyRes.ok) {
        // Payment popup said success, but our server-side check with
        // Paystack either failed or the amount didn't match — do NOT
        // clear the cart or show the success modal on an unverified
        // payment. This is what stops a spoofed/faked "success" from
        // the browser turning into a real order.
        showNotification(`We could not verify your payment. Please contact support with reference: ${ref}`);
        return;
    }

    const items = paidItems.map(i => ({
        id:         i.id,
        name:       i.name,
        price:      i.price,
        qty:        i.quantity,
        sellerId:    i.sellerId || null,
        sellerName:  i.sellerName || null,
        sellerPhone: i.sellerPhone || null
    }));

    // Only remove the items that were actually paid for — anything left
    // unchecked stays in the cart for a later checkout.
    const paidIds = new Set(paidItems.map(i => i.id));
    cart = cart.filter(i => !paidIds.has(i.id));
    updateCart(); closeCartFn();
    showSuccessModal(ref, items, total, arrangeWithSeller);
}

// ════════════════════════════════════════════════
//  SEARCH
// ════════════════════════════════════════════════
// Jumps straight to the results grid the moment someone starts typing,
// so they land on what they searched for instead of the hero/banner.
// Only fires once per search (not on every keystroke) via hasScrolledForSearch.
function scrollToResults() {
    if (!productsGrid) return;
    productsGrid.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function setupSearch() {
    const inputs = [
        document.querySelector('.mobile-search-bar input'),
        document.querySelector('.desktop-search input')
    ].filter(Boolean);

    inputs.forEach(input => {
        input.addEventListener('input', async () => {
            currentSearch = input.value;
            inputs.forEach(i => { if (i !== input) i.value = input.value; });

            if (currentSearch.trim()) {
                if (!hasScrolledForSearch) {
                    scrollToResults();
                    hasScrolledForSearch = true;
                }
            } else {
                hasScrolledForSearch = false;
            }

            if (currentSearch.trim() && currentCategory !== 'all') {
                currentCategory = 'all';
                document.querySelectorAll('.category-btn').forEach(b =>
                    b.classList.toggle('active', b.getAttribute('data-cat') === 'all'));
                await loadProducts('all');
                return;
            }
            renderProducts();
        });

        input.addEventListener('keydown', e => {
            if (e.key === 'Escape') {
                input.value = '';
                currentSearch = '';
                hasScrolledForSearch = false;
                inputs.forEach(i => i.value = '');
                renderProducts();
            }
        });
    });
}

// ════════════════════════════════════════════════
//  EVENT LISTENERS
// ════════════════════════════════════════════════
function setupEventListeners() {
    [cartIcon, mobileCartIcon, mobCartBtn].forEach(el => {
        if (el) el.addEventListener('click', openCart);
    });
    if (closeCart) closeCart.addEventListener('click', closeCartFn);
    if (overlay)   overlay.addEventListener('click', closeCartFn);

    document.addEventListener('click', async e => {
        const heartBtn = e.target.closest('.heart-btn');
        if (heartBtn) {
            e.stopPropagation();
            const id      = parseInt(heartBtn.getAttribute('data-id'));
            const product = allProducts.find(p => p.id === id);
            const now     = await toggleWishlist(id);
            showNotification(now ? `${product?.name || 'Item'} added to wishlist!` : 'Removed from wishlist.');
            return;
        }
        if (e.target.classList.contains('add-to-cart')) {
            e.stopPropagation();
            addToCart(parseInt(e.target.getAttribute('data-id')));
            return;
        }
        const removeBtn = e.target.closest('.remove-item');
        if (removeBtn) { removeFromCart(parseInt(removeBtn.getAttribute('data-id'))); return; }

        const imgArea  = e.target.closest('.product-image[data-id]');
        const infoArea = e.target.closest('.product-info[data-id]');
        const clickedId = (imgArea || infoArea)?.getAttribute('data-id');
        if (clickedId) {
            const product = allProducts.find(p => p.id === parseInt(clickedId));
            if (product) openProductModal(product);
        }
    });

    document.querySelectorAll('.category-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            document.querySelectorAll('.category-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            currentCategory = btn.getAttribute('data-cat') || 'all';
            currentSearch = '';
            document.querySelectorAll('.mobile-search-bar input, .desktop-search input')
                .forEach(i => i.value = '');
            await loadProducts(currentCategory);
        });
    });

    if (checkoutBtn) checkoutBtn.addEventListener('click', handleCheckout);
}

function openCart() {
    cartContainer.classList.add('active');
    overlay.classList.add('active');
}
function closeCartFn() { cartContainer.classList.remove('active'); overlay.classList.remove('active'); }

// ── Nav ──────────────────────────────────────────
function updateNavForUser() {
    const profileIcon    = document.getElementById('profileIcon');
    const messagesLink   = document.getElementById('navMessagesLink');
    const loggedIn       = isLoggedIn() && !!getUser();

    if (messagesLink) messagesLink.style.display = loggedIn ? '' : 'none';

    if (!profileIcon) return;

    if (!loggedIn) {
        // Not signed in — icon + "Sign in" label as one unit
        profileIcon.href  = 'login.html';
        profileIcon.title = 'Sign in';
        profileIcon.innerHTML = `<i class="fas fa-user-circle"></i><span class="profile-label">Sign in</span>`;
        return;
    }

    const u = getUser();
    const firstName = u.name.split(' ')[0];
    const destPage   = u.role === 'seller' ? 'seller.html' : 'profile.html';

    profileIcon.href  = destPage;
    profileIcon.title = firstName;
    const avatar = u.profilePic
        ? `<img src="${u.profilePic}" alt="${firstName}">`
        : `<i class="fas fa-user-circle"></i>`;
    profileIcon.innerHTML = `${avatar}<span class="profile-label">Hi, ${firstName}</span>`;
}

// ── Notification toast ───────────────────────────
function showNotification(msg) {
    const n = document.createElement('div');
    n.textContent = msg;
    n.style.cssText = `position:fixed;bottom:80px;right:16px;background:var(--primary);color:white;
        padding:12px 20px;border-radius:8px;box-shadow:0 4px 12px rgba(0,0,0,0.15);
        z-index:3000;transform:translateY(60px);opacity:0;transition:all 0.3s;
        font-size:0.85rem;max-width:280px;`;
    document.body.appendChild(n);
    setTimeout(() => { n.style.transform = 'translateY(0)'; n.style.opacity = '1'; }, 10);
    setTimeout(() => {
        n.style.transform = 'translateY(60px)'; n.style.opacity = '0';
        setTimeout(() => document.body.removeChild(n), 300);
    }, 3000);
}

// ── Banner slider ────────────────────────────────
async function loadAndRenderBanners() {
    const container = document.getElementById('mobileBanner');
    if (!container) return;
    try {
        if (typeof sb === 'undefined') throw new Error('no supabase client');
        const { data, error } = await sb
            .from('banners')
            .select('*')
            .eq('active', true)
            .order('sort_order', { ascending: true });
        if (error) throw error;
        if (!data || !data.length) return; // stay hidden — no banners set up yet

        const track = document.getElementById('bannerTrack');
        const dots  = document.getElementById('bannerDots');
        track.innerHTML = data.map((b, i) => `
            <div class="banner-slide ${i === 0 ? 'active' : ''}" style="background-image:url('${escAttrJs(b.image_url)}');">
                <div class="banner-text">
                    ${b.tag ? `<p class="banner-tag">${escHtmlJs(b.tag)}</p>` : ''}
                    <h2>${escHtmlJs(b.title)}</h2>
                    ${b.subtitle ? `<p>${escHtmlJs(b.subtitle)}</p>` : ''}
                    <a href="${escAttrJs(b.link || '#products')}" class="banner-btn">${escHtmlJs(b.cta_text || 'Shop Now')}</a>
                </div>
            </div>`).join('');
        dots.innerHTML = data.map((_, i) => `<span class="dot ${i === 0 ? 'active' : ''}"></span>`).join('');

        container.classList.add('has-content');
        startBannerSlider();
    } catch (err) {
        console.warn('Could not load banners:', err);
        // stays hidden — graceful, no broken slider shown
    }
}

function startBannerSlider() {
    const slides = document.querySelectorAll('.banner-slide');
    const dots   = document.querySelectorAll('#bannerDots .dot');
    if (!slides.length) return;
    let current = 0;
    function goTo(i) {
        slides[current].classList.remove('active'); dots[current]?.classList.remove('active');
        current = i % slides.length;
        slides[current].classList.add('active'); dots[current]?.classList.add('active');
    }
    dots.forEach((d, i) => d.addEventListener('click', () => goTo(i)));
    if (slides.length > 1) setInterval(() => goTo(current + 1), 3500);
}

// ── Flash sale countdown (real end_time, admin-controlled) ──
async function loadAndRenderFlashSale() {
    const bar = document.getElementById('flashBar');
    if (!bar) return;
    try {
        if (typeof sb === 'undefined') throw new Error('no supabase client');
        const { data, error } = await sb
            .from('flash_sales')
            .select('*')
            .eq('active', true)
            .gt('end_time', new Date().toISOString())
            .order('end_time', { ascending: true })
            .limit(1);
        if (error) throw error;
        if (!data || !data.length) return; // stay hidden — no live flash sale

        const sale = data[0];
        document.getElementById('flashTitle').textContent = sale.title || 'Flash Sales';
        document.getElementById('flashSeeAll').href = sale.link || '#products';
        bar.classList.add('has-content');

        const endMs = new Date(sale.end_time).getTime();
        const countdownEl = document.getElementById('flashCountdown');

        function tick() {
            const diff = endMs - Date.now();
            if (diff <= 0) { bar.classList.remove('has-content'); clearInterval(timer); return; }
            const totalSecs = Math.floor(diff / 1000);
            const days = Math.floor(totalSecs / 86400);
            const h = String(Math.floor((totalSecs % 86400) / 3600)).padStart(2, '0');
            const m = String(Math.floor((totalSecs % 3600) / 60)).padStart(2, '0');
            const s = String(totalSecs % 60).padStart(2, '0');
            const parts = days > 0
                ? [String(days), h, m, s]
                : [h, m, s];
            countdownEl.innerHTML = parts
                .map(p => `<span class="fc-box">${p}</span>`)
                .join('<span class="fc-sep">:</span>');
        }
        tick();
        const timer = setInterval(tick, 1000);
    } catch (err) {
        console.warn('Could not load flash sale:', err);
        // stays hidden — graceful, no fake/broken countdown shown
    }
}

function escHtmlJs(str) {
    return String(str ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
function escAttrJs(str) {
    return String(str ?? '').replace(/&/g,'&amp;').replace(/"/g,'&quot;');
}

// ── Wishlist panel ───────────────────────────────
function setupWishlistPanel() {
    const closeBtn = document.getElementById('closeWishlist');
    const wOverlay = document.getElementById('wishlistOverlay');
    if (closeBtn) closeBtn.addEventListener('click', closeWishlistPanel);
    if (wOverlay) wOverlay.addEventListener('click', closeWishlistPanel);
}
function openWishlistPanel() {
    renderWishlistPanel();
    document.getElementById('wishlistPanel').classList.add('active');
    document.getElementById('wishlistOverlay').classList.add('active');
    document.body.style.overflow = 'hidden';
}
function closeWishlistPanel() {
    document.getElementById('wishlistPanel').classList.remove('active');
    document.getElementById('wishlistOverlay').classList.remove('active');
    document.body.style.overflow = '';
}
function renderWishlistPanel() {
    const items = allProducts.filter(p => wishIds.includes(p.id));
    const el    = document.getElementById('wishlistItemsList');
    updateWishlistBadge();
    if (!items.length) {
        el.innerHTML = `<div class="cart-empty"><i class="fas fa-heart" style="color:#ffcdd2;"></i>
            <p>Your wishlist is empty</p><p style="font-size:0.8rem;color:#bbb;margin-top:4px;">Tap ❤️ on any product</p></div>`;
        return;
    }
    el.innerHTML = items.map(p => `
        <div class="wl-item" id="wl-${p.id}">
            <img class="wl-item-img" src="${p.image}" alt="${p.name}" onerror="this.style.background='#f0f0f0';this.src='';">
            <div class="wl-item-info">
                <div class="wl-item-cat">${p.category}</div>
                <div class="wl-item-name">${p.name}</div>
                <div class="wl-item-price">GH₵ ${parseFloat(p.price).toFixed(2)}</div>
            </div>
            <div class="wl-item-btns">
                <button class="wl-add-cart" onclick="addToCart(${p.id})"><i class="fas fa-cart-plus"></i> Cart</button>
                <button class="wl-remove" onclick="removeFromWishlistPanel(${p.id})"><i class="fas fa-heart-broken"></i> Remove</button>
            </div>
        </div>`).join('');
}
async function removeFromWishlistPanel(id) {
    await toggleWishlist(id);
    const row = document.getElementById('wl-' + id);
    if (row) {
        row.style.transition = 'opacity 0.25s,transform 0.25s';
        row.style.opacity    = '0';
        row.style.transform  = 'translateX(40px)';
        setTimeout(() => renderWishlistPanel(), 260);
    }
}

document.addEventListener('DOMContentLoaded', init);
