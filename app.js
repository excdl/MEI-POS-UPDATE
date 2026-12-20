const API_URL = "https://script.google.com/macros/s/AKfycbxMtfdYIbWsJjImifOuDDtSPQXNVztvI1p_63Z2nJtlv01K9YVBJegA7CR_-p8Fz9B2nw/exec";

function formatNumber(num) {
    if (num === null || num === undefined || num === "") return "0";
    let n = Number(num);
    if (isNaN(n)) return "0";
    return n.toLocaleString('zh-TW');
}

// 🌙 跨日營業日計算（以每日 06:00 為換日點，00:00 ~ 05:59 歸屬為前一個營業日）
function getBusinessDateStr() {
    const d = new Date();
    if (d.getHours() < 6) {
        d.setDate(d.getDate() - 1);
    }
    return d.getFullYear() + "/" +
        String(d.getMonth() + 1).padStart(2, "0") + "/" +
        String(d.getDate()).padStart(2, "0");
}

let POS_STORE = "";
let posCart = [], currentTax = "免稅";
let editIndex = null;
let editingField = null;
let modalType = null;
let kpTarget = null;
let products = [];
let categories = [];
let isReturnMode = false; // 🔄 是否處於退貨模式旗標
let loginTimeInterval = null;

// ===== 🛡️ 防手抖與防重複送出控制中心 =====
const _menuCooldownMap = new Map();
let _lastGlobalMenuClick = 0;
const _lastActionLockMap = new Map();

let isCheckoutSubmitting = false;
let isShiftSubmitting = false;
let isExpenseSubmitting = false;
let isDailySalesLoading = false;
let pendingCheckoutRequestId = null;

function generateRequestId() {
    return (typeof crypto !== "undefined" && crypto.randomUUID)
        ? crypto.randomUUID()
        : `REQ-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function invalidateCheckoutRequestId() {
    pendingCheckoutRequestId = null;
}

// 選菜單防手抖：同一商品 320ms 冷卻 + 全域防雙重觸控 120ms
function guardMenuClick(productKey, callback) {
    const now = Date.now();
    if (now - _lastGlobalMenuClick < 120) return false;
    const lastProdTime = _menuCooldownMap.get(productKey) || 0;
    if (now - lastProdTime < 320) return false;

    _lastGlobalMenuClick = now;
    _menuCooldownMap.set(productKey, now);
    callback();
    return true;
}

// 一般功能按鈕短時防連點（如刪除列、確認鍵）
function guardAction(actionKey, cooldownMs = 250) {
    const now = Date.now();
    const last = _lastActionLockMap.get(actionKey) || 0;
    if (now - last < cooldownMs) return false;
    _lastActionLockMap.set(actionKey, now);
    return true;
}

// ===== 桌號暫存系統 (Open Tabs) =====
let openTabs = {
    "外帶 / 一般": { cart: [], people: 1, minConsume: 400, sales: "", discount: "" }
};
let activeTabName = "外帶 / 一般";

function saveCurrentTabState() {
    openTabs[activeTabName] = {
        cart: [...posCart],
        people: document.getElementById("peopleCount")?.value || 1,
        minConsume: document.getElementById("minConsumeInput")?.value || 400,
        sales: document.getElementById("salesInput")?.value || "",
        discount: document.getElementById("discount")?.value || ""
    };
    renderTabButtons();
}

function switchTab(tabName) {
    saveCurrentTabState();
    activeTabName = tabName;
    const tabData = openTabs[tabName] || { cart: [], people: 1, minConsume: 400, sales: "", discount: "" };

    posCart = [...tabData.cart];
    if (document.getElementById("peopleCount")) document.getElementById("peopleCount").value = tabData.people;
    if (document.getElementById("minConsumeInput")) document.getElementById("minConsumeInput").value = tabData.minConsume;
    if (document.getElementById("salesInput")) document.getElementById("salesInput").value = tabData.sales;
    if (document.getElementById("discount")) document.getElementById("discount").value = tabData.discount;

    invalidateCheckoutRequestId();
    renderCart();
    renderTabButtons();
}

function createNewTab() {
    if (!guardAction("createNewTab", 400)) return;
    const tabName = prompt("請輸入桌號或標籤名稱 (例如: A1桌, 包廂B):");
    if (!tabName) return;
    const cleanName = tabName.trim();
    if (!cleanName) return;
    if (openTabs[cleanName]) {
        alert("此桌號已存在！");
        switchTab(cleanName);
        return;
    }
    openTabs[cleanName] = { cart: [], people: 1, minConsume: 400, sales: "", discount: "" };
    switchTab(cleanName);
}

// ===== 📱 獨立大按鈕桌號渲染 =====
function renderTabButtons() {
    const listEl = document.getElementById("tabList");
    if (!listEl) return;

    const frag = document.createDocumentFragment();
    const keys = Object.keys(openTabs || {});

    keys.forEach(name => {
        const wrapper = document.createElement("div");
        wrapper.className = `tab-wrapper ${name === activeTabName ? "active" : ""}`;

        const cartItems = (name === activeTabName ? posCart : (openTabs[name] && openTabs[name].cart)) || [];
        const totalQty = cartItems.reduce((sum, item) => sum + (item.quantity || 0), 0);

        const btn = document.createElement("button");
        btn.className = `tab-btn`;
        btn.innerHTML = `${name} ${totalQty !== 0 ? `<span class="tab-badge">${totalQty}</span>` : ""}`;
        btn.onclick = () => {
            if (name !== activeTabName) switchTab(name);
        };
        wrapper.appendChild(btn);

        if (name !== "外帶 / 一般") {
            const closeBtn = document.createElement("button");
            closeBtn.className = `tab-close-btn`;
            closeBtn.innerHTML = "×";
            closeBtn.title = "關閉此桌";
            closeBtn.onclick = (e) => {
                e.stopPropagation();
                if (!guardAction(`closeTab_${name}`, 400)) return;
                if (confirm(`是否關閉/刪除桌號「${name}」？`)) {
                    delete openTabs[name];
                    if (activeTabName === name) switchTab("外帶 / 一般");
                    else renderTabButtons();
                }
            };
            wrapper.appendChild(closeBtn);
        }

        frag.appendChild(wrapper);
    });

    listEl.innerHTML = "";
    listEl.appendChild(frag);
}

// ====== IP 取得（含 0.8 秒超時保護，不卡登入） ======
async function getIP() {
    const cache = sessionStorage.getItem("myIP");
    if (cache) return cache;

    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 800);
        const res = await fetch("https://api.ipify.org?format=json", { signal: controller.signal });
        clearTimeout(timer);
        const data = await res.json();
        sessionStorage.setItem("myIP", data.ip);
        return data.ip;
    } catch {
        return "";
    }
}

function updateLoginTime() {
    const now = new Date();
    const timeStr = now.toLocaleString("zh-TW", { hour12: false });
    const el = document.getElementById("loginTime");
    if (el) el.innerText = `登入時間：${timeStr}`;
}

function applyProductsData(list) {
    const activeCatBtn = document.querySelector("#posCategories button.cat-btn.active");
    const prevCat = activeCatBtn ? activeCatBtn.textContent.trim() : null;

    products = Array.isArray(list) ? list : [];
    categories = [...new Set(products.map(x => x["類別"]))];

    const targetCat = (prevCat && categories.includes(prevCat)) ? prevCat : categories[0];
    renderCategories(targetCat);
    if (targetCat) renderProducts(targetCat);
}

function renderSalesList(salesArray) {
    const listEl = document.getElementById("salesList");
    if (!listEl) return;

    const frag = document.createDocumentFragment();
    (Array.isArray(salesArray) ? salesArray : []).forEach(name => {
        const opt = document.createElement("option");
        opt.value = name;
        frag.appendChild(opt);
    });

    listEl.innerHTML = "";
    listEl.appendChild(frag);

    const salesInput = document.getElementById("salesInput");
    if (salesInput && !salesInput.value) {
        salesInput.value = "";
    }
}

async function login() {
    const loginBtn = document.getElementById("loginBtn");
    if (loginBtn.disabled) return;

    loginBtn.innerText = "登入中...";
    loginBtn.disabled = true;
    loginBtn.classList.add("is-submitting");

    const store = document.getElementById("storeInput").value;
    const pwd = document.getElementById("passwordInput").value;
    const userIP = await getIP();

    try {
        const res = await fetch(`${API_URL}?action=login&store=${encodeURIComponent(store)}&pwd=${encodeURIComponent(pwd)}&ip=${encodeURIComponent(userIP)}`);
        const data = await res.json();

        if (data.status === "success") {
            POS_STORE = data.storeCode;

            document.getElementById("loginPage").style.display = "none";
            document.getElementById("posApp").style.display = "flex";
            document.getElementById("storeInfo").innerText = `${data.storeName}（${data.storeCode}）`;

            updateLoginTime();
            if (!loginTimeInterval) {
                loginTimeInterval = setInterval(updateLoginTime, 1000);
            }

            if (Array.isArray(data.products)) {
                applyProductsData(data.products);
                try { localStorage.setItem("pos_products_cache", JSON.stringify(data.products)); } catch (e) {}
            } else {
                fetchProducts();
            }

            if (Array.isArray(data.salesList)) {
                renderSalesList(data.salesList);
            } else {
                fetchSalesList();
            }

            const cashBtn = document.querySelector('#paymentButtons .payBtn[data-pay="現金"]');
            if (cashBtn) cashBtn.click();

            renderTabButtons();
            updateTodaySales();
        } else {
            document.getElementById("loginMsg").innerText = data.message;
        }
    } catch (err) {
        console.error(err);
        document.getElementById("loginMsg").innerText = "登入失敗，請稍後再試";
    } finally {
        loginBtn.innerText = "登入";
        loginBtn.disabled = false;
        loginBtn.classList.remove("is-submitting");
    }
}

async function logout() {
    const logoutBtn = document.getElementById("logoutBtn");
    if (logoutBtn.disabled) return;

    logoutBtn.disabled = true;
    logoutBtn.innerText = "登出中...";
    logoutBtn.classList.add("active", "is-submitting");

    const now = new Date();
    const logoutTime = now.toLocaleString("zh-TW", { hour12: false });

    try {
        await fetch(`${API_URL}?action=logout&store=${encodeURIComponent(POS_STORE)}&time=${encodeURIComponent(logoutTime)}`);
    } catch (err) {
        console.error(err);
    } finally {
        if (loginTimeInterval) {
            clearInterval(loginTimeInterval);
            loginTimeInterval = null;
        }

        document.getElementById("posApp").style.display = "none";
        document.getElementById("loginPage").style.display = "flex";

        document.getElementById("storeInput").value = "";
        document.getElementById("passwordInput").value = "";
        document.getElementById("loginMsg").innerText = "";

        const loginBtn = document.getElementById("loginBtn");
        loginBtn.innerText = "登入";
        loginBtn.disabled = false;
        loginBtn.classList.remove("is-submitting");

        POS_STORE = "";
        invalidateCheckoutRequestId();

        logoutBtn.disabled = false;
        logoutBtn.innerText = "登出";
        logoutBtn.classList.remove("active", "is-submitting");
    }
}

document.getElementById("loginBtn").addEventListener("click", login);
document.getElementById("logoutBtn").addEventListener("click", logout);

// ===== 取得商品（備援 & 免登出重整） =====
async function fetchProducts() {
    try {
        const res = await fetch(API_URL + "?action=products");
        const data = await res.json();
        applyProductsData(data);
        try { localStorage.setItem("pos_products_cache", JSON.stringify(products)); } catch (e) {}
    } catch (e) {
        console.error("載入商品失敗", e);
        products = [];
    }
}

async function fetchSalesList() {
    try {
        const res = await fetch(`${API_URL}?action=salesList&storeCode=${encodeURIComponent(POS_STORE)}`);
        const data = await res.json();
        if (data.status !== "success") return;
        renderSalesList(data.list);
    } catch (err) {
        console.error("載入業代失敗", err);
    }
}

// 🚀 免登出即時更新最新商品與業代資料（保留購物車與桌號）
window.refreshPosData = async function () {
    if (!POS_STORE) return;
    await Promise.all([fetchProducts(), fetchSalesList(), updateTodaySales()]);
};

// ===== 渲染分類 =====
function renderCategories(activeCat = null) {
    const box = document.getElementById("posCategories");
    if (!box) return;
    box.querySelectorAll("button.cat-btn").forEach(b => b.remove());

    const frag = document.createDocumentFragment();
    (categories || []).forEach((cat, idx) => {
        const btn = document.createElement("button");
        btn.classList.add("cat-btn");
        if ((activeCat && cat === activeCat) || (!activeCat && idx === 0)) {
            btn.classList.add("active");
        }
        btn.textContent = cat;
        btn.onclick = () => {
            if (!guardAction(`cat_${cat}`, 180)) return;
            box.querySelectorAll("button.cat-btn").forEach(b => b.classList.remove("active"));
            btn.classList.add("active");
            renderProducts(cat);
        };
        frag.appendChild(btn);
    });

    box.appendChild(frag);
}

// 🔍 搜尋框加上 150ms 防抖，打字不卡頓
let _searchTimer = null;
document.getElementById("searchBox").addEventListener("input", function () {
    const kw = this.value.trim().toLowerCase();
    clearTimeout(_searchTimer);
    _searchTimer = setTimeout(() => {
        renderProducts(null, kw);
    }, 150);
});

function parseNumber(str) {
    if (!str) return 0;
    return Number(str.toString().replace(/,/g, ""));
}

let pendingStoreProduct = null;

function renderProducts(category = null, search = "") {
    const box = document.getElementById("posProducts");
    if (!box) return;

    const frag = document.createDocumentFragment();

    (products || [])
        .filter(p => {
            if (category && p["類別"] !== category) return false;
            if (search && !String(p["商品名稱"] || "").toLowerCase().includes(search)) return false;
            return true;
        })
        .forEach(p => {
            const card = document.createElement("div");
            card.className = "product-card";
            card.innerHTML = `
                <h4>${p["商品名稱"]}</h4>
                <p>${p["售價"]} 元 / ${p["單位"]}</p>
            `;

            card.onclick = () => {
                if (card.classList.contains("is-cooldown")) return;
                guardMenuClick(`prod_${p["商品名稱"]}`, () => {
                    card.classList.add("is-cooldown");
                    setTimeout(() => card.classList.remove("is-cooldown"), 280);

                    if (p["是否存酒"] === "Y") {
                        openStoreWineModal(p);
                    } else {
                        addPOSItem(p, false);
                    }
                });
            };

            frag.appendChild(card);
        });

    box.innerHTML = "";
    box.appendChild(frag);
}

function openStoreWineModal(product) {
    pendingStoreProduct = product;
    const modal = document.getElementById("storeWineModal");
    if (!modal) return;

    document.getElementById("storeWineTitle").innerText = `【${product["商品名稱"]}】`;

    const box = modal.firstElementChild;
    if (box) {
        if (getComputedStyle(box).position === "static") {
            box.style.position = "relative";
        }
        if (!box.querySelector("#storeWineCloseBtn, [onclick*='closeStoreWineModal']")) {
            const closeBtn = document.createElement("button");
            closeBtn.id = "storeWineCloseBtn";
            closeBtn.type = "button";
            closeBtn.innerText = "×";
            closeBtn.title = "取消 / 關閉";
            closeBtn.onclick = closeStoreWineModal;
            closeBtn.style.cssText =
                "position:absolute; top:10px; right:10px; width:34px; height:34px; border-radius:50%; border:none; background:#e2e8f0; color:#334155; font-size:20px; font-weight:bold; cursor:pointer; display:flex; align-items:center; justify-content:center; line-height:1;";
            box.appendChild(closeBtn);
        }
    }

    modal.onclick = (e) => {
        if (e.target === modal) closeStoreWineModal();
    };

    modal.style.display = "flex";
}

function closeStoreWineModal() {
    pendingStoreProduct = null;
    const modal = document.getElementById("storeWineModal");
    if (modal) modal.style.display = "none";
}

function confirmStoreWine(isStore) {
    if (!pendingStoreProduct) return;
    if (!guardAction("confirmStoreWine", 300)) return;
    const targetProduct = pendingStoreProduct;
    pendingStoreProduct = null;
    document.getElementById("storeWineModal").style.display = "none";
    addPOSItem(targetProduct, isStore);
}

function addPOSItem(p, forceStore = false) {
    let qtyAdd = 1;
    let pricePerUnit = Number(p["售價"]);
    let unit = p["單位"];
    if (unit === "半斤") {
        qtyAdd = 0.5;
        pricePerUnit *= 2;
        unit = "斤";
    }

    const now = new Date();
    let expireDate = null;
    if (forceStore) {
        const months = p["存酒期限"] ? Number(p["存酒期限"]) : 2;
        const d = new Date(now);
        d.setMonth(d.getMonth() + months);
        expireDate = d.toLocaleDateString("zh-TW");
    }

    let exist = posCart.find(x => x.name === p["商品名稱"] && x.isStored === forceStore);

    if (exist) {
        exist.quantity += qtyAdd;
    } else {
        posCart.push({
            name: p["商品名稱"],
            quantity: qtyAdd,
            price: pricePerUnit,
            unit: unit,
            discount: null,
            isCorkage: p["商品名稱"] === "開瓶費",
            isStored: forceStore,
            storeMonths: Number(p["存酒期限"]) || 0,
            storeDate: forceStore ? now.toLocaleDateString("zh-TW") : null,
            expireDate: forceStore ? expireDate : null
        });
    }

    invalidateCheckoutRequestId();
    if (openTabs[activeTabName]) {
        openTabs[activeTabName].cart = [...posCart];
    }
    renderCart();
    renderTabButtons();
}

function initPOSButtons() {
    const buttons = document.querySelectorAll("#paymentButtons .payBtn");
    buttons.forEach(btn => {
        btn.addEventListener("click", function () {
            buttons.forEach(b => b.classList.remove("active"));
            this.classList.add("active");

            const pay = this.getAttribute("data-pay");
            document.getElementById("posPayment").value = pay;

            const cashPanel = document.getElementById("cashPanel");
            const cashInput = document.getElementById("cashInput");
            const changeOut = document.getElementById("changeOut");

            if (pay === "現金") {
                cashPanel.style.display = "block";
            } else {
                cashPanel.style.display = "none";
                cashInput.value = "";
                changeOut.innerText = "0";
            }

            invalidateCheckoutRequestId();
            renderCart();
        });
    });
}

document.addEventListener("DOMContentLoaded", initPOSButtons);

function renderCart() {
    const box = document.getElementById("posCart");
    if (!box) return;

    const frag = document.createDocumentFragment();
    let totalBeforeTax = 0;

    (posCart || []).forEach((item, i) => {
        let sub = item.quantity * item.price;

        if (!item.isCorkage && item.discount) {
            switch (item.discount.type) {
                case "第二件減10": sub -= Math.floor(Math.abs(item.quantity) / 2) * 10 * (item.quantity < 0 ? -1 : 1); break;
                case "買二送一": sub -= Math.floor(Math.abs(item.quantity) / 3) * item.price * (item.quantity < 0 ? -1 : 1); break;
                case "買一送一": sub -= Math.floor(Math.abs(item.quantity) / 2) * item.price * (item.quantity < 0 ? -1 : 1); break;
                case "第二件6折": sub -= Math.floor(Math.abs(item.quantity) / 2) * item.price * 0.4 * (item.quantity < 0 ? -1 : 1); break;
                default: sub *= item.discount.rate || 1; break;
            }
        }

        totalBeforeTax += sub;

        const row = document.createElement("div");
        row.className = "cartRow";
        row.innerHTML = `
            <span class="name" onclick="openPromoModal(posCart[${i}])">
              ${item.name}
              ${item.isStored ? "<b style='color:#27ae60;'>🧊存酒</b>" : ""}
            </span>
            <span class="qty" onclick="openEditModal(${i},'quantity')" style="${item.quantity < 0 ? 'color: #e74c3c; font-weight: bold;' : ''}">
              ${item.quantity.toFixed(item.unit === '斤' ? 2 : 0)} ${item.unit} ${item.quantity < 0 ? '(退)' : ''}
            </span>
            <span class="price" onclick="openEditModal(${i},'price')">${item.price}</span>
            <span class="subtotal" style="${sub < 0 ? 'color: #e74c3c;' : ''}">${formatNumber(Math.round(sub))}</span>
            <span class="remove">
              <button onclick="removeItem(${i})">刪</button>
            </span>
        `;
        frag.appendChild(row);
    });

    box.innerHTML = "";
    box.appendChild(frag);

    // 停止使用稅免功能，一律免稅
    currentTax = "免稅";
    let beforeTax = Math.round(totalBeforeTax);
    let tax = 0;
    let afterTax = beforeTax;

    let discountValue = Number(document.getElementById("discount")?.value) || 0;
    let actualAmount = afterTax - discountValue;

    let people = Number(document.getElementById("peopleCount")?.value) || 0;
    let perMin = Number(document.getElementById("minConsumeInput")?.value) || 0;
    let minConsume = people * perMin;

    let corkageTotal = 0;
    (posCart || []).forEach(item => {
        if (item.isCorkage) {
            corkageTotal += item.quantity * item.price;
        }
    });

    let normalGoodsAmount = actualAmount - corkageTotal;

    let receivableNormal = 0;
    if (perMin <= 300 && perMin > 0) {
        receivableNormal = normalGoodsAmount + minConsume;
    } else {
        receivableNormal = Math.max(normalGoodsAmount, minConsume);
    }

    let receivable = receivableNormal + corkageTotal;

    const beforeTaxEl = document.getElementById("beforeTax");
    const taxAmountEl = document.getElementById("taxAmount");
    const afterTaxEl = document.getElementById("afterTax");
    if (beforeTaxEl) beforeTaxEl.innerText = formatNumber(beforeTax);
    if (taxAmountEl) taxAmountEl.innerText = formatNumber(tax);
    if (afterTaxEl) afterTaxEl.innerText = formatNumber(afterTax);

    const posTotalEl = document.getElementById("posTotal");
    posTotalEl.dataset.value = receivable;
    posTotalEl.innerText = formatNumber(receivable);

    updateChange();

    const alertEl = document.getElementById("minConsumeAlert");
    const checkoutBtn = document.getElementById("posCheckout");
    if (normalGoodsAmount < minConsume && minConsume > 0 && receivable > 0) {
        if (alertEl) alertEl.style.display = "block";
        posTotalEl.style.color = "#c0392b";
        checkoutBtn.classList.add("minAlert");
    } else {
        if (alertEl) alertEl.style.display = "none";
        posTotalEl.style.color = "#2c3e50";
        checkoutBtn.classList.remove("minAlert");
    }
}

function updateChange() {
    const paymentMethod = document.getElementById("posPayment").value;
    const cash = Number(document.getElementById("cashInput").value) || 0;
    const totalEl = document.getElementById("posTotal");
    const receivable = Number(totalEl.dataset.value || totalEl.innerText.replace(/,/g, "")) || 0;

    let change = 0;
    if (paymentMethod === "現金") {
        if (receivable < 0) {
            change = Math.abs(receivable);
        } else {
            change = Math.max(cash - receivable, 0);
        }
    }
    document.getElementById("changeOut").innerText = formatNumber(change);
}

const checkWineBtn = document.getElementById('checkWineBtn');
if (checkWineBtn) {
    checkWineBtn.addEventListener('click', () => {
        if (!guardAction("checkWineBtn", 500)) return;
        window.open('https://excdl.github.io/wine/', '_blank');
    });
}

document.getElementById("discount").addEventListener("input", () => {
    invalidateCheckoutRequestId();
    saveCurrentTabState();
    renderCart();
});
document.getElementById("cashInput").addEventListener("input", updateChange);

async function updateTodaySales() {
    if (!POS_STORE || document.hidden) return;

    const formatDate = getBusinessDateStr();

    try {
        const res = await fetch(`${API_URL}?action=todaySales&storeCode=${encodeURIComponent(POS_STORE)}&date=${encodeURIComponent(formatDate)}&isBusinessDate=1`);
        const data = await res.json();

        if (data.status === "success") {
            document.getElementById("todaySalesDisplay").innerHTML =
            `<b>今日營業概況（${data.date || formatDate}）</b>
—————————————
總額：${data.total.toFixed(0)} 元
支出：${(data.totalExpense || 0).toFixed(0)} 元
現金：${data.cash.toFixed(0)} 元
刷卡：${data.credit.toFixed(0)} 元
Line Pay：${data.linePay.toFixed(0)} 元`;
        }
    } catch (err) {
        console.error("更新今日營業額時發生錯誤：", err);
    }
}

setInterval(updateTodaySales, 30000);

// 🛡️ 交班結算按鈕（加入防手抖連點鎖定 + requestId + 跨日營業日）
document.getElementById("shiftEndBtn").onclick = async function () {
    const btn = this;
    if (isShiftSubmitting || btn.disabled) return;
    if (posCart.length > 0 && !confirm("購物車尚有未結帳商品，是否仍交班？")) return;

    isShiftSubmitting = true;
    const originalText = btn.innerText;
    btn.disabled = true;
    btn.classList.add("is-submitting");
    btn.innerText = "交班結算中...";

    try {
        const now = new Date();
        const formatDate = getBusinessDateStr();
        const formatTime = String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0") + ":" + String(now.getSeconds()).padStart(2, "0");

        const payload = {
            requestId: generateRequestId(),
            storeCode: POS_STORE,
            storeName: document.getElementById("storeInfo").innerText.split("（")[0],
            shiftDate: formatDate,
            shiftEndTime: formatTime
        };

        const res = await fetch(`${API_URL}?action=shiftEnd`, {
            method: "POST",
            body: JSON.stringify(payload)
        });
        const data = await res.json();

        if (data && data.status === "success") {
            alert(`交班成功！（${data.businessDate || formatDate} ${data.shiftType || ""}）
本班總營業額：${data.total} 元
現金：${data.cash} 元
刷卡：${data.credit} 元
Line Pay：${data.linePay} 元`);

            posCart = [];
            openTabs = { "外帶 / 一般": { cart: [], people: 1, minConsume: 400, sales: "", discount: "" } };
            invalidateCheckoutRequestId();
            switchTab("外帶 / 一般");
            updateTodaySales();
        } else {
            alert((data && data.message) || "交班失敗，請重試");
        }
    } catch (err) {
        console.error("交班發生錯誤：", err);
        alert("⚠️ 網路異常，交班失敗，請確認紀錄後再重試");
    } finally {
        isShiftSubmitting = false;
        btn.disabled = false;
        btn.classList.remove("is-submitting");
        btn.innerText = originalText;
    }
};

// 🛡️ 當日營業額刷新按鈕防連點
document.getElementById("dailySalesBtn").onclick = async function () {
    const btn = this;
    if (isDailySalesLoading || btn.disabled) return;
    isDailySalesLoading = true;
    const originalText = btn.innerText;
    btn.disabled = true;
    btn.classList.add("is-submitting");
    btn.innerText = "更新中...";
    try {
        await updateTodaySales();
    } finally {
        isDailySalesLoading = false;
        btn.disabled = false;
        btn.classList.remove("is-submitting");
        btn.innerText = originalText;
    }
};

// 🛡️ 刪除按鈕防連點（避免連點兩下把遞補上來的下一列品項誤刪）
function removeItem(i) {
    if (!guardAction("removeCartItem", 280)) return;
    if (i < 0 || i >= posCart.length) return;
    posCart.splice(i, 1);
    invalidateCheckoutRequestId();
    if (openTabs[activeTabName]) {
        openTabs[activeTabName].cart = [...posCart];
    }
    renderCart();
    renderTabButtons();
}

// 💡 3 個金額欄位點擊時皆會跳出虛擬數字鍵盤
document.getElementById("discount").onclick = () => {
    openPOSKeypad("discount", document.getElementById("discount").value);
};
document.getElementById("cashInput").onclick = () => {
    openPOSKeypad("cash", document.getElementById("cashInput").value);
};
document.getElementById("expenseAmount").onclick = () => {
    openPOSKeypad("expenseAmount", document.getElementById("expenseAmount").value);
};

// 🔄 數量/單價編輯視窗 (已內建退貨模式切換)
function openEditModal(index, field) {
    editIndex = index;
    editingField = field;
    modalType = "edit";
    isReturnMode = false;

    const modal = document.getElementById("editModal");
    const promoDiv = document.getElementById("promoButtons");
    const numpad = document.getElementById("numpad");
    const modalActions = document.querySelector("#editModal .modalActions");
    const modalInput = document.getElementById("modalInput");

    promoDiv.style.display = 'none';
    document.getElementById("editCloseBtn").style.display = 'none';

    if (field === 'discount' || field === 'cash') {
        kpTarget = field;
        document.getElementById("posKeypadTitle").innerText = field === "discount" ? "輸入折扣" : "收現金";
        document.getElementById("posKeypadInput").value = field === "discount" ? document.getElementById("discount").value : document.getElementById("cashInput").value || "";
        document.getElementById("posKeypadModal").style.display = "flex";
        return;
    }

    numpad.style.display = 'grid';
    modalInput.style.display = 'block';
    modalInput.readOnly = false;
    modalActions.style.display = 'flex';

    let currentVal = posCart[index]?.[field] ?? 1;
    if (currentVal < 0) {
        isReturnMode = true;
        currentVal = Math.abs(currentVal);
    }

    modalInput.value = currentVal;

    let returnToggleContainer = document.getElementById("returnToggleContainer");
    if (!returnToggleContainer) {
        returnToggleContainer = document.createElement("div");
        returnToggleContainer.id = "returnToggleContainer";
        returnToggleContainer.style.cssText = "margin-bottom: 10px; text-align: center;";
        returnToggleContainer.innerHTML = `
            <button id="modalReturnBtn" type="button" onclick="toggleReturnMode()" style="width: 100%; padding: 10px; font-size: 1rem; font-weight: bold; border-radius: 8px; border: none; background: #33334d; color: #fff; cursor: pointer; transition: 0.2s;">
               🔄 切換退貨模式 (目前: 正常)
            </button>
        `;
        modalInput.parentNode.insertBefore(returnToggleContainer, modalInput);
    }
    updateReturnBtnUI();

    document.getElementById("modalProductName").innerText = `修改 ${posCart[index]?.name || ''} 數量`;
    modal.style.display = "flex";
}

function toggleReturnMode() {
    if (!guardAction("toggleReturnMode", 200)) return;
    isReturnMode = !isReturnMode;
    updateReturnBtnUI();
}

function updateReturnBtnUI() {
    const btn = document.getElementById("modalReturnBtn");
    if (!btn) return;
    if (isReturnMode) {
        btn.style.background = "#c0392b";
        btn.innerText = "🔄 退貨模式【已啟動 (負數)】";
    } else {
        btn.style.background = "#33334d";
        btn.innerText = "🔄 切換退貨模式 (目前: 正常)";
    }
}

function openPromoModal(item) {
    if (!item || item.isCorkage) return;

    modalType = 'promo';
    editIndex = null;

    const modal = document.getElementById("editModal");
    const promoDiv = document.getElementById("promoButtons");

    document.getElementById("numpad").style.display = 'none';
    document.getElementById("modalInput").style.display = 'none';

    const returnToggleContainer = document.getElementById("returnToggleContainer");
    if (returnToggleContainer) returnToggleContainer.style.display = 'none';

    promoDiv.style.display = 'grid';
    promoDiv.innerHTML = '';
    document.querySelector("#editModal .modalActions").style.display = 'none';
    document.getElementById("editCloseBtn").style.display = 'block';

    const promoList = [
        { name: '95折', rate: 0.95 }, { name: '9折', rate: 0.9 },
        { name: '85折', rate: 0.85 }, { name: '8折', rate: 0.8 },
        { name: '7折', rate: 0.7 }, { name: '6折', rate: 0.6 },
        { name: '買一送一', type: '買一送一' }, { name: '買二送一', type: '買二送一' },
        { name: '第二件減10', type: '第二件減10' }, { name: '第二件6折', type: '第二件6折' }
    ];

    const frag = document.createDocumentFragment();
    promoList.forEach(p => {
        const btn = document.createElement("button");
        btn.innerText = p.name;
        btn.onclick = () => {
            if (!guardAction("selectPromo", 250)) return;
            let idx = posCart.findIndex(x => x.name === item.name);
            if (idx === -1) addPOSItem(item);

            idx = posCart.findIndex(x => x.name === item.name);
            if (idx !== -1) {
                posCart[idx].discount = p.type ? { type: p.type } : { rate: p.rate, type: "折扣" };
            }

            invalidateCheckoutRequestId();
            closeModal();
            renderCart();
            renderTabButtons();
        };
        frag.appendChild(btn);
    });
    promoDiv.appendChild(frag);

    document.getElementById("modalProductName").innerText = item.name;
    modal.style.display = "flex";
}

function np(v) {
    const input = document.getElementById("modalInput");
    input.value += v;
}

function backspace() {
    const input = document.getElementById("modalInput");
    input.value = input.value.slice(0, -1);
}

function confirmEdit() {
    if (!guardAction("confirmEdit", 250)) return;
    const val = document.getElementById("modalInput").value;
    let numVal = Number(val) || 0;

    if (isReturnMode && numVal > 0) {
        numVal = -numVal;
    }

    if (editIndex !== null && posCart[editIndex]) {
        if (editingField === 'quantity' && posCart[editIndex].unit === '斤') {
            const [j = 0, l = 0, q = 0] = val.split('.').map(Number);
            let calcQty = j + l / 16 + q / 160;
            posCart[editIndex].quantity = isReturnMode ? -calcQty : calcQty;
        } else {
            posCart[editIndex][editingField] = numVal;
        }
    }

    invalidateCheckoutRequestId();
    closeModal();
    renderCart();
    renderTabButtons();
    saveCurrentTabState();
}

function closeModal() {
    document.getElementById("editModal").style.display = 'none';
    document.getElementById("posKeypadModal").style.display = 'none';

    document.querySelector("#editModal .modalActions").style.display = 'flex';
    document.getElementById("modalInput").style.display = 'block';
    document.getElementById("modalInput").readOnly = false;
    document.getElementById("numpad").style.display = 'grid';
    document.getElementById("promoButtons").style.display = 'none';
    document.getElementById("editCloseBtn").style.display = 'none';

    const returnToggleContainer = document.getElementById("returnToggleContainer");
    if (returnToggleContainer) returnToggleContainer.style.display = 'block';
}

function openPOSKeypad(type, value = "0") {
    kpTarget = type;
    if (type === "discount") {
        document.getElementById("posKeypadTitle").innerText = "折扣金額";
    } else if (type === "cash") {
        document.getElementById("posKeypadTitle").innerText = "收現金";
    } else if (type === "expenseAmount") {
        document.getElementById("posKeypadTitle").innerText = "支出金額";
    }
    document.getElementById("posKeypadInput").value = value;
    document.getElementById("posKeypadModal").style.display = "flex";
}

function kpInput(v) {
    const input = document.getElementById("posKeypadInput");
    if (input.value === "0") input.value = "";
    input.value += v;
}

function kpBack() {
    const input = document.getElementById("posKeypadInput");
    input.value = input.value.slice(0, -1);
    if (!input.value) input.value = "0";
}

function kpConfirm() {
    if (!guardAction("kpConfirm", 250)) return;
    const v = document.getElementById("posKeypadInput").value;

    if (kpTarget === "discount") {
        document.getElementById("discount").value = v;
        invalidateCheckoutRequestId();
        saveCurrentTabState();
        renderCart();
    }

    if (kpTarget === "cash") {
        document.getElementById("cashInput").value = v;
        updateChange();
    }

    if (kpTarget === "expenseAmount") {
        document.getElementById("expenseAmount").value = v;
    }

    document.getElementById("posKeypadModal").style.display = "none";
}

let allowMinConsumeCheckout = false;
function getMinConsumeTotal() {
    const people = Number(document.getElementById("peopleCount")?.value) || 0;
    const perMin = Number(document.getElementById("minConsumeInput")?.value) || 0;
    return people * perMin;
}

document.getElementById("minConsumeInput").addEventListener("input", () => {
    invalidateCheckoutRequestId();
    saveCurrentTabState();
    renderCart();
});
document.getElementById("peopleCount").addEventListener("input", () => {
    invalidateCheckoutRequestId();
    saveCurrentTabState();
    renderCart();
});
document.getElementById("salesInput")?.addEventListener("input", saveCurrentTabState);

// 停止使用稅免功能，一律鎖定為「免稅」
function setTax() {
    currentTax = "免稅";
    const taxIncludedBtn = document.getElementById("taxIncluded");
    const taxExemptBtn = document.getElementById("taxExempt");
    if (taxIncludedBtn) {
        taxIncludedBtn.classList.remove("active");
        taxIncludedBtn.disabled = true;
        taxIncludedBtn.style.display = "none";
    }
    if (taxExemptBtn) {
        taxExemptBtn.classList.add("active");
        taxExemptBtn.disabled = true;
    }
    invalidateCheckoutRequestId();
    renderCart();
}

window.addEventListener("DOMContentLoaded", () => {
    setTax("免稅");
    renderTabButtons();
    getIP(); // 🚀 打開頁面就在背景預抓 IP
    updateExpenseNoteOptions();
});

function formatDiscountRate(rate) {
    let d = rate * 100;
    let s = d.toString();
    if (d % 10 === 0) {
        s = (d / 10).toString();
    }
    return s + "折";
}

function calcDiscountedSubtotal(item) {
    let sub = item.quantity * item.price;
    if (!item.isCorkage && item.discount) {
        switch (item.discount.type) {
            case "第二件減10": sub -= Math.floor(Math.abs(item.quantity) / 2) * 10 * (item.quantity < 0 ? -1 : 1); break;
            case "買二送一": sub -= Math.floor(Math.abs(item.quantity) / 3) * item.price * (item.quantity < 0 ? -1 : 1); break;
            case "買一送一": sub -= Math.floor(Math.abs(item.quantity) / 2) * item.price * (item.quantity < 0 ? -1 : 1); break;
            case "第二件6折": sub -= Math.floor(Math.abs(item.quantity) / 2) * item.price * 0.4 * (item.quantity < 0 ? -1 : 1); break;
            case "折扣": sub *= item.discount.rate; break;
        }
    }
    return Math.round(sub);
}

async function sendCheckoutToSheet(requestId) {
    const now = new Date();
    const productMap = new Map((products || []).map(p => [p["商品名稱"], p]));

    const payload = {
        action: "checkout",
        requestId: requestId, // ⭐ 傳給後端冪等防重
        orderDate: now.toLocaleDateString("zh-TW"),
        orderTime: now.toLocaleTimeString("zh-TW", { hour12: false }),
        checkoutDateTime: now.toLocaleString("zh-TW", { hour12: false }),

        storeName: document.getElementById("storeInfo").innerText.split("（")[0],
        storeCode: POS_STORE,

        salesName: document.getElementById("salesInput")?.value || "",
        peopleCount: Number(document.getElementById("peopleCount")?.value) || 0,

        taxStatus: "免稅",
        totalAmount: parseNumber(document.getElementById("posTotal").innerText),
        taxAmount: 0,
        paymentMethod: document.getElementById("posPayment").value,
        discount: Number(document.getElementById("discount").value) || 0,
        cashReceive: Number(document.getElementById("cashInput").value) || 0,
        change: Number(document.getElementById("changeOut").innerText) || 0,

        items: (posCart || []).map(it => {
            const discountedSubtotal = calcDiscountedSubtotal(it);
            let promoText = "";
            if (!it.isCorkage && it.discount) {
                promoText = it.discount.type === "折扣" ? formatDiscountRate(it.discount.rate) : it.discount.type;
            }

            const matched = productMap.get(it.name);
            return {
                category: matched ? matched["類別"] : "",
                name: it.name,
                quantity: it.quantity,
                price: it.price,
                subtotal: discountedSubtotal,
                promo: promoText
            };
        })
    };

    function addMonths(date, months) {
        const d = new Date(date);
        d.setMonth(d.getMonth() + months);
        return d.toLocaleDateString("zh-TW");
    }

    const storedItems = (posCart || [])
        .filter(it => it.isStored)
        .map(it => {
            const product = productMap.get(it.name);
            const nowDate = new Date();
            return {
                customerName: document.getElementById("customerName")?.value || "",
                customerPhone: document.getElementById("customerPhone")?.value || "",
                storeCode: payload.storeCode,
                storeName: payload.storeName,
                productName: it.name,
                totalQty: it.quantity,
                remainQty: it.quantity,
                unit: it.unit,
                storeDate: nowDate.toLocaleDateString("zh-TW"),
                expireDate: product && product["存酒期限"]
                    ? addMonths(nowDate, Number(product["存酒期限"]))
                    : addMonths(nowDate, 2)
            };
        });

    payload.storedItems = storedItems;

    const res = await fetch(API_URL, {
        method: "POST",
        body: JSON.stringify(payload)
    });
    const result = await res.json();
    if (!result || result.status !== "success") {
        throw new Error((result && result.message) || "結帳寫入失敗");
    }
    return result;
}

document.getElementById("posCheckout").onclick = function () {
    const checkoutBtn = document.getElementById("posCheckout");
    if (isCheckoutSubmitting || checkoutBtn.disabled) return;
    if (!guardAction("checkoutClick", 500)) return;

    const paymentMethod = document.getElementById("posPayment").value;
    if (!paymentMethod) {
        alert("請先選擇付款方式！");
        return;
    }

    if (posCart.length === 0) {
        alert("❌ 購物車不可為空，請至少加入一筆商品！");
        return;
    }

    isCheckoutSubmitting = true;
    const originalText = checkoutBtn.innerText;
    checkoutBtn.disabled = true;
    checkoutBtn.classList.add("is-submitting");
    checkoutBtn.innerText = "結帳/退款處理中...";

    if (!pendingCheckoutRequestId) {
        pendingCheckoutRequestId = generateRequestId();
    }

    startCheckoutFlow(checkoutBtn, originalText, pendingCheckoutRequestId);
};

async function startCheckoutFlow(checkoutBtn, originalText, requestId) {
    try {
        const result = await sendCheckoutToSheet(requestId);
        pendingCheckoutRequestId = null;

        alert(result.duplicate ? "訂單已成功送出（未重複寫入）！" : "結帳 / 退貨退款完成！");

        posCart = [];
        openTabs[activeTabName] = { cart: [], people: 1, minConsume: 400, sales: "", discount: "" };

        if (document.getElementById("discount")) document.getElementById("discount").value = "";
        if (document.getElementById("cashInput")) document.getElementById("cashInput").value = "";
        if (document.getElementById("changeOut")) document.getElementById("changeOut").innerText = "0";
        if (document.getElementById("peopleCount")) document.getElementById("peopleCount").value = "1";
        if (document.getElementById("customerName")) document.getElementById("customerName").value = "";
        if (document.getElementById("customerPhone")) document.getElementById("customerPhone").value = "";
        if (document.getElementById("salesInput")) document.getElementById("salesInput").value = "";

        renderCart();
        renderTabButtons();
        updateTodaySales();

        document.querySelector('#paymentButtons .payBtn[data-pay="現金"]')?.click();
    } catch (error) {
        console.error("交易處理過程中發生錯誤：", error);
        alert("處理失敗，請重試。");
    } finally {
        setTimeout(() => {
            isCheckoutSubmitting = false;
            checkoutBtn.innerText = originalText;
            checkoutBtn.disabled = false;
            checkoutBtn.classList.remove("is-submitting");
        }, 400);
    }
}

// =========================
// ===== 💸 支出管理相關功能 =====
// =========================
const EXPENSE_NOTE_MAP = {
    "食材費": ["菜錢", "檸檬", "雞蛋"],
    "設備維修": ["製冰機", "換濾心", "消防"],
    "代班薪資": ["廚房薪水"],
    "雜支零用": ["廚房雜貨","垃圾費", "其他", "鉆板"]
};

function updateExpenseNoteOptions() {
    const categoryEl = document.getElementById("expenseCategory");
    const selectEl = document.getElementById("expenseNoteSelect");
    const noteInput = document.getElementById("expenseNote");
    if (!categoryEl || !selectEl || !noteInput) return;

    const items = EXPENSE_NOTE_MAP[categoryEl.value] || [];
    selectEl.innerHTML = "";

    const defaultOpt = document.createElement("option");
    defaultOpt.value = "";
    defaultOpt.textContent = "-- 請選擇品項說明（或於下方自行輸入）--";
    selectEl.appendChild(defaultOpt);

    items.forEach(item => {
        const opt = document.createElement("option");
        opt.value = item;
        opt.textContent = item;
        selectEl.appendChild(opt);
    });

    const customOpt = document.createElement("option");
    customOpt.value = "__custom__";
    customOpt.textContent = "✏️ 自行輸入其他說明";
    selectEl.appendChild(customOpt);

    noteInput.value = "";
    noteInput.placeholder = items.length
        ? `支出備註 / 品項說明（例：${items.join("、")}）`
        : "支出備註 / 品項說明";
}

function applyExpenseNotePreset() {
    const selectEl = document.getElementById("expenseNoteSelect");
    const noteInput = document.getElementById("expenseNote");
    if (!selectEl || !noteInput) return;

    if (selectEl.value === "__custom__") {
        noteInput.value = "";
        noteInput.focus();
    } else if (selectEl.value !== "") {
        noteInput.value = selectEl.value;
    }
}

function openExpenseModal() {
    if (!guardAction("openExpenseModal", 300)) return;
    const expenseModal = document.getElementById("expenseModal");
    if (expenseModal) {
        expenseModal.style.display = "flex";
    } else {
        console.warn("找不到 #expenseModal 元素");
        return;
    }
    // 原本是 "進貨成本"
    document.getElementById("expenseCategory").value = "食材費";
    document.getElementById("expenseAmount").value = "";
    updateExpenseNoteOptions();
    loadExpenses();
}

function closeExpenseModal() {
    const expenseModal = document.getElementById("expenseModal");
    if (expenseModal) {
        expenseModal.style.display = "none";
    }
}

async function submitExpense() {
    const submitBtn = document.querySelector("#expenseModal button[onclick*='submitExpense']");
    if (isExpenseSubmitting || (submitBtn && submitBtn.disabled)) return;

   const category = document.getElementById("expenseCategory")?.value || "食材費";
    const amount = document.getElementById("expenseAmount")?.value.trim() || "";
    const note = document.getElementById("expenseNote")?.value.trim() || "";

    if (!amount || Number(amount) <= 0) {
        alert("⚠️ 請輸入有效的支出金額！");
        return;
    }

    isExpenseSubmitting = true;
    const originalText = submitBtn ? submitBtn.innerText : "";
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.classList.add("is-submitting");
        submitBtn.innerText = "記帳送出中...";
    }

    try {
        const storeName = document.getElementById("storeInfo")?.innerText.split("（")[0] || "";
        const operator = document.getElementById("salesInput")?.value || "";

        const res = await fetch(`${API_URL}?action=addExpense`, {
            method: "POST",
            body: JSON.stringify({
                requestId: generateRequestId(),
                category: category,
                amount: Number(amount),
                note: note,
                storeCode: POS_STORE,
                storeName: storeName,
                operator: operator
            })
        });

        const result = await res.json();

        if (result && result.status === "success") {
            alert(`✅ 支出記帳成功！${result.expenseId ? "\n單號：" + result.expenseId : ""}`);
            document.getElementById("expenseAmount").value = "";
            updateExpenseNoteOptions();
            loadExpenses();
            updateTodaySales();
        } else {
            alert((result && result.message) || "記帳失敗");
        }
    } catch (e) {
        console.error("送出支出失敗：", e);
        alert("⚠️ 網路異常，記帳失敗");
    } finally {
        isExpenseSubmitting = false;
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.classList.remove("is-submitting");
            submitBtn.innerText = originalText;
        }
    }
}

async function loadExpenses() {
    const list = document.getElementById("expenseList");
    if (!list) return;

    list.innerHTML = `<div class="empty" style="color:#777; text-align:center; padding:20px;">載入中...</div>`;
    try {
        const res = await fetch(`${API_URL}?action=getExpenses&storeCode=${encodeURIComponent(POS_STORE)}`);
        const result = await res.json();

        let expenseData = [];
        if (result && Array.isArray(result.data)) {
            expenseData = result.data;
        } else if (Array.isArray(result)) {
            expenseData = result;
        }

        if (expenseData.length === 0) {
            list.innerHTML = `<div class="empty" style="color:#777; text-align:center; padding:20px;">目前沒有支出紀錄</div>`;
            return;
        }

        list.innerHTML = expenseData.map(item => `
      <div class="customer-card" style="padding:12px; background:#222235; border-radius:10px; display:flex; justify-content:space-between; align-items:center;">
        <div>
          <div style="font-weight:bold; font-size:0.95rem; color:#ff4d6d;">
            $${formatNumber(item.amount)} 
            <span style="font-size:0.8rem; color:#aaa; font-weight:normal; margin-left:6px;">[${item.category}]</span>
          </div>
          <div class="customer-card-info" style="color:#888; font-size:0.8rem; margin-top:4px;">
            ${item.note ? item.note + " • " : ""}經手：${item.operator || "未填"} • <span style="color:#777;">${item.date}</span>
          </div>
        </div>
      </div>
    `).join("");
    } catch (e) {
        console.error("載入支出紀錄失敗：", e);
        list.innerHTML = `<div class="empty" style="color:#777; text-align:center; padding:20px;">載入支出紀錄失敗</div>`;
    }
}

const checkSongBtn = document.getElementById('checkSongBtn');
if (checkSongBtn) {
    checkSongBtn.addEventListener('click', () => {
        if (!guardAction("checkSongBtn", 500)) return;
        window.open('https://excdl.github.io/songs/', '_blank');
    });
}


