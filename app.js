// ========================================================
// KONFIGURASI API GOOGLE APPS SCRIPT (PRODUCTS)
// Tempelkan URL Web App dari Products_Code.gs di bawah ini:
// ========================================================
const API_URL = "https://script.google.com/macros/s/AKfycbzdHdftfw08tVgy3lCUrkxIx1u7nZ138b0CiOP-0Nw9n5LnxdVfbVdZEaf8o5D-elcB/exec";

const STORAGE_PIN_KEY = "tml_prod_pin";
const STORAGE_PRODUCTS_KEY = "tml_prod_cache";
const STORAGE_DRAFTS_KEY = "tml_prod_drafts";

const ARONIUM_HEADERS = [
  "Name", "ProductGroup", "SKU", "Barcode", "MeasurementUnit",
  "Cost", "Markup", "Price", "Tax", "IsTaxInclusivePrice",
  "IsPriceChangeAllowed", "IsUsingDefaultQuantity", "IsService",
  "IsEnabled", "Description", "Quantity", "Supplier",
  "ReorderPoint", "PreferredQuantity", "LowStockWarning", "WarningQuantity"
];

const state = {
  pin: "",
  products: [],      // Semua data produk di memori
  drafts: {},        // Map key -> { type: "update"|"create", origSku, origName, data }
  activeFilter: "all",
  visibleLimit: 60,
  editingKey: null,  // Key produk yang sedang diedit
  scannerInstance: null,
  scannerMode: "search", // "search" | "form" | "quick-link"
  quickLinkKey: null
};

// ========================================================
// INISIALISASI & PROTEKSI REFRESH
// ========================================================
document.addEventListener("DOMContentLoaded", () => {
  bindEvents();
  restoreDrafts();

  // Peringatan jika ada draft belum di-upload lalu user tidak sengaja refresh/tutup tab
  window.addEventListener("beforeunload", (e) => {
    if (Object.keys(state.drafts).length > 0) {
      e.preventDefault();
      e.returnValue = "Ada perubahan produk yang belum di-upload ke Google Sheets. Yakin ingin keluar?";
      return e.returnValue;
    }
  });

  const savedPin = localStorage.getItem(STORAGE_PIN_KEY);
  if (savedPin) {
    state.pin = savedPin;
    showAppShell();
    loadProductsFromCacheOrServer();
  } else {
    showPinScreen();
  }
});

function bindEvents() {
  document.getElementById("pin-form").addEventListener("submit", handleLogin);
  document.getElementById("btn-refresh").addEventListener("click", () => fetchAllProducts(true));
  document.getElementById("btn-export-csv").addEventListener("click", exportAroniumCsv);
  document.getElementById("btn-upload-batch").addEventListener("click", uploadBatchDrafts);

  // Search bar (substring match real-time + Enter dari scanner fisik)
  const searchInput = document.getElementById("search-input");
  searchInput.addEventListener("input", () => {
    state.visibleLimit = 60;
    renderProductList();
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleBarcodeScanned(searchInput.value.trim(), "search");
    }
  });

  // Filter chips
  document.querySelectorAll(".filter-chips .chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".filter-chips .chip").forEach((c) => c.classList.remove("active"));
      btn.classList.add("active");
      state.activeFilter = btn.dataset.filter;
      state.visibleLimit = 60;
      renderProductList();
    });
  });

  document.getElementById("btn-load-more").addEventListener("click", () => {
    state.visibleLimit += 80;
    renderProductList();
  });

  // Tambah Produk & Scanner
  document.getElementById("btn-add-product").addEventListener("click", () => openAddModal());
  document.getElementById("btn-scan-camera").addEventListener("click", () => openCameraScanner("search"));
  document.getElementById("btn-scan-in-form").addEventListener("click", () => openCameraScanner("form"));
  document.getElementById("btn-close-scanner").addEventListener("click", closeCameraScanner);

  // Modal & Form
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
  });
  document.getElementById("form-product").addEventListener("submit", saveProductToDraft);
  document.getElementById("btn-delete-product").addEventListener("click", deleteProductToDraft);

  // Format rupiah & auto-hitung markup
  document.addEventListener("input", (e) => {
    if (e.target.classList.contains("rupiah-input")) {
      formatRupiahInput(e.target);
      updateMarkupPreview();
    }
  });
  document.getElementById("prod-barcode").addEventListener("input", checkDuplicateBarcodeInForm);

  // Autocomplete ProductGroup & MeasurementUnit (ketik bebas + saran yang sudah ada)
  setupFieldAutocomplete("prod-group", "prod-group-dropdown", () => getUniqueValues("ProductGroup"));
  setupFieldAutocomplete("prod-unit", "prod-unit-dropdown", () => getUniqueValues("MeasurementUnit"));
}

// ========================================================
// LOGIN & LOAD ALL DATA SEKALI DI AWAL
// ========================================================
async function handleLogin(e) {
  e.preventDefault();
  const pinInput = document.getElementById("pin-input");
  const errorEl = document.getElementById("pin-error");
  const btn = document.getElementById("btn-login");
  const pin = pinInput.value.trim();

  if (!pin) return;
  if (API_URL.includes("TEMPEL_URL_WEB_APP")) {
    errorEl.textContent = "URL Web App belum diisi di app.js.";
    errorEl.classList.remove("hidden");
    return;
  }

  errorEl.classList.add("hidden");
  btn.disabled = true;
  btn.textContent = "Memuat data...";

  try {
    const res = await fetch(`${API_URL}?action=verifyPin&pin=${encodeURIComponent(pin)}`);
    const json = await res.json();
    if (json.status === "success") {
      state.pin = pin;
      localStorage.setItem(STORAGE_PIN_KEY, pin);
      pinInput.value = "";
      showAppShell();
      await fetchAllProducts();
    } else {
      errorEl.textContent = json.message || "PIN salah.";
      errorEl.classList.remove("hidden");
    }
  } catch (err) {
    errorEl.textContent = "Gagal terhubung ke server.";
    errorEl.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.textContent = "Muat Data Produk";
  }
}

function loadProductsFromCacheOrServer() {
  const cached = localStorage.getItem(STORAGE_PRODUCTS_KEY);
  if (cached) {
    try {
      state.products = JSON.parse(cached);
      applyDraftsOntoProducts();
      renderAll();
      // Tetap sinkronkan di background jika belum ada draft
      if (Object.keys(state.drafts).length === 0) {
        fetchAllProducts(false);
      }
      return;
    } catch (_) {}
  }
  fetchAllProducts(false);
}

async function fetchAllProducts(showNotif = false) {
  if (Object.keys(state.drafts).length > 0 && showNotif) {
    const ok = confirm("Masih ada perubahan draft yang belum di-upload. Muat ulang akan menimpa tampilan dengan data server. Lanjutkan?");
    if (!ok) return;
  }

  const refreshBtn = document.getElementById("btn-refresh");
  refreshBtn.classList.add("spinning");

  try {
    const res = await fetch(`${API_URL}?action=getAll&pin=${encodeURIComponent(state.pin)}`);
    const json = await res.json();

    if (json.code === "UNAUTHORIZED") {
      localStorage.removeItem(STORAGE_PIN_KEY);
      showPinScreen();
      showToast("PIN berubah atau tidak valid.", true);
      return;
    }
    if (json.status !== "success") throw new Error(json.message);

    state.products = (json.data || []).map((p, idx) => ({
      ...p,
      _key: getProductKey(p, idx)
    }));

    localStorage.setItem(STORAGE_PRODUCTS_KEY, JSON.stringify(state.products));
    applyDraftsOntoProducts();
    renderAll();
    if (showNotif) showToast(`Berhasil memuat ${state.products.length} produk.`);
  } catch (err) {
    showToast(err.message || "Gagal memuat data produk.", true);
  } finally {
    refreshBtn.classList.remove("spinning");
  }
}

// ========================================================
// MANAJEMEN DRAFT LOKAL & BATCH UPLOAD
// ========================================================
function restoreDrafts() {
  try {
    const raw = localStorage.getItem(STORAGE_DRAFTS_KEY);
    if (raw) state.drafts = JSON.parse(raw) || {};
  } catch (_) {
    state.drafts = {};
  }
}

function persistDrafts() {
  localStorage.setItem(STORAGE_DRAFTS_KEY, JSON.stringify(state.drafts));
  updateDraftBar();
}

function applyDraftsOntoProducts() {
  Object.entries(state.drafts).forEach(([key, draft]) => {
    const idx = state.products.findIndex((p) => p._key === key);
    if (draft.type === "delete") {
      if (idx >= 0) state.products.splice(idx, 1);
    } else if (idx >= 0) {
      state.products[idx] = { ...draft.data, _key: key, _isDraft: true };
    } else if (draft.type === "create") {
      state.products.unshift({ ...draft.data, _key: key, _isDraft: true });
    }
  });
}

function updateDraftBar() {
  const count = Object.keys(state.drafts).length;
  const bar = document.getElementById("draft-bar");
  document.getElementById("cnt-draft").textContent = count;
  if (count > 0) {
    document.getElementById("draft-count-text").textContent = `${count} perubahan belum di-upload`;
    bar.classList.remove("hidden");
  } else {
    bar.classList.add("hidden");
  }
}

async function uploadBatchDrafts() {
  const entries = Object.entries(state.drafts);
  if (!entries.length) return;

  const btn = document.getElementById("btn-upload-batch");
  btn.disabled = true;
  btn.textContent = "Mengupload...";

  try {
    const changes = entries.map(([, draft]) => draft);
    const res = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        pin: state.pin,
        action: "batchSync",
        changes: changes
      })
    });
    const json = await res.json();
    if (json.code === "UNAUTHORIZED") {
      localStorage.removeItem(STORAGE_PIN_KEY);
      showPinScreen();
      throw new Error("PIN tidak valid.");
    }
    if (json.status !== "success") throw new Error(json.message);

    // Bersihkan draft setelah sukses di-upload
    state.drafts = {};
    persistDrafts();
    state.products.forEach((p) => { p._isDraft = false; });
    localStorage.setItem(STORAGE_PRODUCTS_KEY, JSON.stringify(state.products));

    playBeep("success");
    showToast(json.message);
    renderAll();
  } catch (err) {
    playBeep("error");
    showToast(err.message || "Gagal upload ke Google Sheets.", true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Upload Data";
  }
}

// ========================================================
// PENCARIAN SUBSTRING & RENDER DAFTAR PRODUK
// ========================================================
function renderAll() {
  updateCounts();
  updateDraftBar();
  renderProductList();
}

function updateCounts() {
  const total = state.products.length;
  const noBc = state.products.filter((p) => !String(p.Barcode || "").trim()).length;
  document.getElementById("total-count-label").textContent = `${total} produk dimuat`;
  document.getElementById("cnt-all").textContent = total;
  document.getElementById("cnt-nobc").textContent = noBc;
}

function renderProductList() {
  const container = document.getElementById("product-list");
  const query = (document.getElementById("search-input").value || "").trim().toLowerCase();

  let filtered = state.products.filter((p) => {
    if (state.activeFilter === "no-barcode" && String(p.Barcode || "").trim() !== "") return false;
    if (state.activeFilter === "draft" && !p._isDraft) return false;
    if (!query) return true;

    const name = String(p.Name || "").toLowerCase();
    const barcode = String(p.Barcode || "").toLowerCase();
    const group = String(p.ProductGroup || "").toLowerCase();
    const sku = String(p.SKU || "").toLowerCase();

    // Cocokkan urutan huruf di bagian mana saja (substring)
    return name.includes(query) || barcode.includes(query) || group.includes(query) || sku.includes(query);
  });

  if (!filtered.length) {
    const safeQ = escapeHtml(document.getElementById("search-input").value.trim());
    container.innerHTML = `
      <div class="empty-state">
        <p>${query ? `Produk "<strong>${safeQ}</strong>" belum ada di data.` : "Belum ada produk pada filter ini."}</p>
        ${query ? `<button type="button" class="btn btn-primary" onclick="openAddWithPrefill('${safeQ.replace(/'/g, "\\'")}')">+ Tambah Produk Ini</button>` : ""}
      </div>
    `;
    document.getElementById("load-more-wrap").classList.add("hidden");
    return;
  }

  const slice = filtered.slice(0, state.visibleLimit);
  container.innerHTML = slice.map((p) => {
    const hasBc = String(p.Barcode || "").trim() !== "";
    const price = parseNumber(p.Price);
    const cost = parseNumber(p.Cost);
    const qty = String(p.Quantity || "").trim();

    return `
      <div class="product-card ${p._isDraft ? "is-draft" : ""}">
        <div class="prod-top">
          <div class="prod-name">${escapeHtml(p.Name)}</div>
          <div class="prod-price">${formatRp(price)}</div>
        </div>
        <div class="prod-meta">
          ${p.ProductGroup ? `<span>${escapeHtml(p.ProductGroup)}</span>` : ""}
          ${cost > 0 ? `<span>• Modal: ${formatRp(cost)}</span>` : ""}
          ${qty !== "" ? `<span>• Stok: ${escapeHtml(qty)} ${escapeHtml(p.MeasurementUnit || "")}</span>` : ""}
        </div>
        <div class="prod-actions">
          <div>
            ${p._isDraft ? `<span class="badge badge-green">Draft</span>` : ""}
            ${hasBc
              ? `<span class="badge badge-gray">${escapeHtml(p.Barcode)}</span>`
              : `<span class="badge badge-amber">Belum ada barcode</span>`
            }
          </div>
          <div class="action-btns">
            ${!hasBc ? `<button type="button" class="btn-quick-scan" onclick="startQuickLinkBarcode('${escapeHtml(p._key)}')">Scan Barcode</button>` : ""}
            <button type="button" class="btn-copy-card" title="Salin data produk" aria-label="Salin data produk" onclick="copyProductToAdd('${escapeHtml(p._key)}')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
              </svg>
            </button>
            <button type="button" class="btn-edit-card" onclick="openEditModal('${escapeHtml(p._key)}')">Edit</button>
          </div>
        </div>
      </div>
    `;
  }).join("");

  const loadMoreWrap = document.getElementById("load-more-wrap");
  if (filtered.length > state.visibleLimit) {
    loadMoreWrap.classList.remove("hidden");
  } else {
    loadMoreWrap.classList.add("hidden");
  }
}

// ========================================================
// TAMBAH / EDIT MODAL & AUTO-HITUNG
// ========================================================
window.openAddWithPrefill = function(text) {
  const isBarcodeLike = /^\d{6,14}$/.test(text);
  openAddModal(isBarcodeLike ? { Barcode: text } : { Name: text });
};

function openAddModal(prefill = {}) {
  state.editingKey = null;
  document.getElementById("modal-product-title").textContent = prefill._isCopy ? "Salin ke Produk Baru" : "Tambah Produk Baru";
  document.getElementById("btn-delete-product").classList.add("hidden");
  document.getElementById("form-product").reset();

  const nextSku = getNextSku();
  document.getElementById("prod-sku").value = nextSku;
  document.getElementById("modal-product-sku-label").textContent = `SKU otomatis: ${nextSku}`;

  if (prefill.Name) document.getElementById("prod-name").value = prefill.Name;
  if (prefill.Barcode) document.getElementById("prod-barcode").value = prefill.Barcode;
  if (prefill.Price) document.getElementById("prod-price").value = formatNumberOnly(parseNumber(prefill.Price));
  if (prefill.Cost && parseNumber(prefill.Cost) > 0) document.getElementById("prod-cost").value = formatNumberOnly(parseNumber(prefill.Cost));
  if (prefill.ProductGroup) document.getElementById("prod-group").value = prefill.ProductGroup;
  if (prefill.MeasurementUnit) document.getElementById("prod-unit").value = prefill.MeasurementUnit;
  if (prefill.Quantity !== undefined && prefill.Quantity !== "") document.getElementById("prod-qty").value = prefill.Quantity;
  if (prefill.Supplier) document.getElementById("prod-supplier").value = prefill.Supplier;
  if (prefill.Description) document.getElementById("prod-desc").value = prefill.Description;

  updateMarkupPreview();
  checkDuplicateBarcodeInForm();
  openModal("modal-product");
  if (!prefill.Name || prefill._isCopy) document.getElementById("prod-name").focus();
}

window.copyProductToAdd = function(key) {
  const prod = state.products.find((p) => p._key === key);
  if (!prod) return;
  openAddModal({
    ...prod,
    Barcode: "", // Kosongkan barcode agar siap scan varian baru
    _isCopy: true
  });
};

window.openEditModal = function(key) {
  const prod = state.products.find((p) => p._key === key);
  if (!prod) return;

  state.editingKey = key;
  document.getElementById("modal-product-title").textContent = "Edit Produk";
  document.getElementById("btn-delete-product").classList.remove("hidden");
  document.getElementById("modal-product-sku-label").textContent = prod.SKU ? `SKU: ${prod.SKU}` : "Tanpa SKU";

  document.getElementById("prod-name").value = prod.Name || "";
  document.getElementById("prod-price").value = formatNumberOnly(parseNumber(prod.Price));
  document.getElementById("prod-cost").value = parseNumber(prod.Cost) > 0 ? formatNumberOnly(parseNumber(prod.Cost)) : "";
  document.getElementById("prod-barcode").value = prod.Barcode || "";
  document.getElementById("prod-group").value = prod.ProductGroup || "";
  document.getElementById("prod-unit").value = prod.MeasurementUnit || "";
  document.getElementById("prod-qty").value = prod.Quantity !== undefined && prod.Quantity !== "" ? prod.Quantity : "";
  document.getElementById("prod-supplier").value = prod.Supplier || "";
  document.getElementById("prod-sku").value = prod.SKU || "";
  document.getElementById("prod-desc").value = prod.Description || "";

  updateMarkupPreview();
  checkDuplicateBarcodeInForm();
  openModal("modal-product");
};

function saveProductToDraft(e) {
  e.preventDefault();
  const name = document.getElementById("prod-name").value.trim();
  const price = parseRupiah(document.getElementById("prod-price").value);

  if (!name || price <= 0) {
    showToast("Nama barang dan harga jual wajib diisi.", true);
    return;
  }

  const cost = parseRupiah(document.getElementById("prod-cost").value);
  const markup = cost > 0 ? Number((((price - cost) / cost) * 100).toFixed(4)) : price;
  const barcode = document.getElementById("prod-barcode").value.trim();
  const sku = document.getElementById("prod-sku").value.trim() || getNextSku();

  const existing = state.editingKey ? state.products.find((p) => p._key === state.editingKey) : null;

  const record = {
    Name: name,
    ProductGroup: document.getElementById("prod-group").value.trim(),
    SKU: sku,
    Barcode: barcode,
    MeasurementUnit: document.getElementById("prod-unit").value.trim(),
    Cost: cost > 0 ? cost : 0,
    Markup: markup,
    Price: price,
    Tax: existing ? existing.Tax : "",
    IsTaxInclusivePrice: existing ? existing.IsTaxInclusivePrice : "1",
    IsPriceChangeAllowed: existing ? existing.IsPriceChangeAllowed : "0",
    IsUsingDefaultQuantity: existing ? existing.IsUsingDefaultQuantity : "1",
    IsService: existing ? existing.IsService : "0",
    IsEnabled: existing ? existing.IsEnabled : "1",
    Description: document.getElementById("prod-desc").value.trim(),
    Quantity: document.getElementById("prod-qty").value.trim(),
    Supplier: document.getElementById("prod-supplier").value.trim(),
    ReorderPoint: existing ? existing.ReorderPoint : "",
    PreferredQuantity: existing ? existing.PreferredQuantity : "",
    LowStockWarning: existing ? existing.LowStockWarning : "",
    WarningQuantity: existing ? existing.WarningQuantity : ""
  };

  if (state.editingKey && existing) {
    const prevDraft = state.drafts[state.editingKey];
    state.drafts[state.editingKey] = {
      type: prevDraft ? prevDraft.type : "update",
      origSku: prevDraft ? prevDraft.origSku : (existing.SKU || ""),
      origName: prevDraft ? prevDraft.origName : (existing.Name || ""),
      data: record
    };
    const idx = state.products.findIndex((p) => p._key === state.editingKey);
    if (idx >= 0) state.products[idx] = { ...record, _key: state.editingKey, _isDraft: true };
  } else {
    const newKey = "new_" + Date.now();
    state.drafts[newKey] = {
      type: "create",
      origSku: sku,
      origName: name,
      data: record
    };
    state.products.unshift({ ...record, _key: newKey, _isDraft: true });
  }

  if (!state.editingKey) {
    document.getElementById("search-input").value = "";
  }
  persistDrafts();
  closeModal("modal-product");
  renderAll();
  showToast("Disimpan ke draft HP.");
}

function deleteProductToDraft() {
  if (!state.editingKey) return;
  const prod = state.products.find((p) => p._key === state.editingKey);
  if (!prod) return;

  if (!confirm(`Hapus produk "${prod.Name}"?`)) return;

  const existingDraft = state.drafts[state.editingKey];
  if (existingDraft && existingDraft.type === "create") {
    // Produk baru yang belum pernah di-upload ke Sheets -> hapus langsung dari draft
    delete state.drafts[state.editingKey];
  } else {
    state.drafts[state.editingKey] = {
      type: "delete",
      origSku: existingDraft ? existingDraft.origSku : (prod.SKU || ""),
      origName: existingDraft ? existingDraft.origName : (prod.Name || ""),
      data: { Name: prod.Name }
    };
  }

  const idx = state.products.findIndex((p) => p._key === state.editingKey);
  if (idx >= 0) state.products.splice(idx, 1);

  persistDrafts();
  closeModal("modal-product");
  renderAll();
  showToast("Produk dihapus (masuk draft).");
}

function checkDuplicateBarcodeInForm() {
  const bc = document.getElementById("prod-barcode").value.trim();
  const warnEl = document.getElementById("barcode-dup-warning");
  if (!bc) {
    warnEl.classList.add("hidden");
    return;
  }
  const dup = state.products.find((p) =>
    String(p.Barcode || "").trim() === bc && p._key !== state.editingKey
  );
  if (dup) {
    warnEl.textContent = `Perhatian: Barcode ini sudah dipakai oleh "${dup.Name}"`;
    warnEl.classList.remove("hidden");
  } else {
    warnEl.classList.add("hidden");
  }
}

// ========================================================
// SCANNER KAMERA HP & SCANNER FISIK
// ========================================================
window.startQuickLinkBarcode = function(key) {
  state.quickLinkKey = key;
  openCameraScanner("quick-link");
};

function openCameraScanner(mode) {
  state.scannerMode = mode;
  openModal("modal-scanner");
  const statusEl = document.getElementById("scanner-status");
  statusEl.textContent = "Membuka kamera...";

  if (typeof Html5Qrcode === "undefined") {
    statusEl.textContent = "Library kamera gagal dimuat. Pastikan ada koneksi internet saat membuka halaman.";
    return;
  }

  const qr = new Html5Qrcode("qr-reader");
  state.scannerInstance = qr;

  qr.start(
    { facingMode: "environment" },
    { fps: 12, qrbox: { width: 250, height: 140 } },
    (decodedText) => {
      closeCameraScanner();
      handleBarcodeScanned(decodedText.trim(), mode);
    },
    () => {}
  ).then(() => {
    statusEl.textContent = "Arahkan kotak ke barcode produk";
  }).catch(() => {
    statusEl.textContent = "Izin kamera ditolak atau kamera tidak tersedia.";
  });
}

function closeCameraScanner() {
  if (state.scannerInstance) {
    state.scannerInstance.stop().then(() => {
      state.scannerInstance.clear();
      state.scannerInstance = null;
    }).catch(() => {
      state.scannerInstance = null;
    });
  }
  closeModal("modal-scanner");
}

function handleBarcodeScanned(code, mode) {
  if (!code) return;

  if (mode === "form") {
    document.getElementById("prod-barcode").value = code;
    checkDuplicateBarcodeInForm();
    playBeep("success");
    return;
  }

  if (mode === "quick-link" && state.quickLinkKey) {
    const dup = state.products.find((p) => String(p.Barcode || "").trim() === code && p._key !== state.quickLinkKey);
    if (dup) {
      playBeep("error");
      showToast(`Barcode sudah dipakai "${dup.Name}"!`, true);
      return;
    }
    openEditModal(state.quickLinkKey);
    document.getElementById("prod-barcode").value = code;
    playBeep("success");
    showToast("Barcode ditempel! Klik Simpan ke Draft HP.");
    state.quickLinkKey = null;
    return;
  }

  // Mode search (dari search bar / scanner fisik)
  const found = state.products.find((p) => String(p.Barcode || "").trim() === code);
  if (found) {
    playBeep("success");
    document.getElementById("search-input").value = code;
    renderProductList();
    openEditModal(found._key);
  } else {
    playBeep("new");
    openAddModal({ Barcode: code });
    showToast("Barcode belum terdaftar. Silakan isi nama & harga.");
  }
}

// Bunyi bip via Web Audio API (tanpa file mp3 eksternal)
function playBeep(type) {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.frequency.value = type === "error" ? 280 : type === "new" ? 660 : 920;
    gain.gain.value = 0.08;
    osc.start();
    setTimeout(() => {
      osc.stop();
      ctx.close();
    }, type === "error" ? 240 : 120);
  } catch (_) {}
}

// ========================================================
// AUTOCOMPLETE PRODUCTGROUP & UNIT (KETIK + SARAN)
// ========================================================
function getUniqueValues(field) {
  return [...new Set(
    state.products.map((p) => String(p[field] || "").trim()).filter(Boolean)
  )].sort((a, b) => a.localeCompare(b));
}

function setupFieldAutocomplete(inputId, dropdownId, getOptionsFn) {
  const input = document.getElementById(inputId);
  const dropdown = document.getElementById(dropdownId);

  function render(query) {
    const q = query.trim().toLowerCase();
    const matches = getOptionsFn().filter((val) => val.toLowerCase().includes(q)).slice(0, 15);
    if (!matches.length) {
      dropdown.classList.add("hidden");
      return;
    }
    dropdown.innerHTML = matches.map((m) => `
      <div class="autocomplete-item" data-val="${escapeHtml(m)}">
        <span>${escapeHtml(m)}</span>
      </div>
    `).join("");
    dropdown.classList.remove("hidden");
  }

  input.addEventListener("focus", () => render(input.value));
  input.addEventListener("input", () => render(input.value));

  dropdown.addEventListener("click", (e) => {
    const item = e.target.closest(".autocomplete-item");
    if (!item) return;
    input.value = item.dataset.val;
    dropdown.classList.add("hidden");
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".autocomplete-wrap")) {
      dropdown.classList.add("hidden");
    }
  });
}

// ========================================================
// EXPORT CSV SIAP IMPORT ARONIUM
// ========================================================
function exportAroniumCsv() {
  if (!state.products.length) return;
  const rows = [ARONIUM_HEADERS.join(",")];

  state.products.forEach((p) => {
    const line = ARONIUM_HEADERS.map((col) => {
      let raw = p[col] ?? "";
      if (col === "Cost" || col === "Markup" || col === "Price") {
        let s = String(raw).trim().replace(",", ".");
        let num = Number(s);
        if (s === "" || isNaN(num)) {
          if (col === "Markup") {
            const c = Number(String(p.Cost ?? "0").replace(",", ".")) || 0;
            const pr = Number(String(p.Price ?? "0").replace(",", ".")) || 0;
            num = c > 0 ? Number((((pr - c) / c) * 100).toFixed(4)) : pr;
          } else {
            num = 0;
          }
        }
        raw = String(num);
      }
      const val = String(raw).replace(/"/g, '""');
      return /[",\n]/.test(val) ? `"${val}"` : val;
    }).join(",");
    rows.push(line);
  });

  const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `products_aronium_update_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("File CSV siap import Aronium berhasil diunduh.");
}

// ========================================================
// HELPERS
// ========================================================
function getProductKey(p, idx) {
  const sku = String(p.SKU || "").trim();
  const name = String(p.Name || "").trim();
  return sku ? `sku_${sku}` : `row_${idx}_${name}`;
}

function getNextSku() {
  let maxSku = 0;
  state.products.forEach((p) => {
    const n = parseInt(String(p.SKU || "").replace(/\D/g, ""), 10);
    if (!isNaN(n) && n > maxSku) maxSku = n;
  });
  return String(maxSku + 1);
}

function updateMarkupPreview() {
  const price = parseRupiah(document.getElementById("prod-price").value);
  const cost = parseRupiah(document.getElementById("prod-cost").value);
  const profit = price - cost;
  const markupText = cost > 0
    ? `${((profit / cost) * 100).toFixed(1)}%`
    : `${price}`;
  document.getElementById("prod-markup-preview").textContent = markupText;
  document.getElementById("prod-profit-preview").textContent = formatRp(profit);
}

function showPinScreen() {
  document.getElementById("pin-screen").classList.remove("hidden");
  document.getElementById("app-shell").classList.add("hidden");
}

function showAppShell() {
  document.getElementById("pin-screen").classList.add("hidden");
  document.getElementById("app-shell").classList.remove("hidden");
}

function openModal(id) {
  document.getElementById(id).classList.remove("hidden");
}

function closeModal(id) {
  document.getElementById(id).classList.add("hidden");
}

function showToast(msg, isError = false) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.toggle("toast-error", isError);
  t.classList.remove("hidden");
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => t.classList.add("hidden"), 3200);
}

function formatRupiahInput(input) {
  const digits = input.value.replace(/\D/g, "");
  input.value = digits ? Number(digits).toLocaleString("id-ID") : "";
}

function parseRupiah(str) {
  const digits = String(str || "0").replace(/\D/g, "");
  return digits ? parseInt(digits, 10) : 0;
}

function parseNumber(val) {
  if (typeof val === "number") return Math.round(val);
  const n = parseFloat(String(val || "0").replace(/[^\d.-]/g, ""));
  return isNaN(n) ? 0 : Math.round(n);
}

function formatNumberOnly(num) {
  return num ? Number(num).toLocaleString("id-ID") : "";
}

function formatRp(num) {
  return "Rp " + Math.round(Number(num || 0)).toLocaleString("id-ID");
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
