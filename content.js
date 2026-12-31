// Content script chạy ở MỌI frame của trang Nhanh.vn.
//  - COLLECT_MESSAGES: tìm & trả về N tin nhắn chat gần nhất (kèm người gửi, vai trò)
//                      và khối "xác nhận đơn" nếu có.
//  - FILL_FORM: điền dữ liệu đã trích xuất vào form đơn hàng.

// GUARD chống nạp trùng: manifest inject sẵn (all_frames) + background có thể
// executeScript lại -> nạp 2 lần gây "Identifier already declared". Chặn tại đây.
if (window.__dsFillContentLoaded) {
  console.log("[DS-Fill] content.js đã nạp trước đó -> bỏ qua lần nạp này.");
} else {
  window.__dsFillContentLoaded = true;

/* ============== LOG ============== */

const FRAME_TAG = (() => {
  const isTop = window.top === window.self;
  let url = "";
  try { url = location.href; } catch (_) { url = "(cross-origin)"; }
  const short = url.replace(/^https?:\/\//, "").slice(0, 60);
  return `[DS-Fill ${isTop ? "TOP" : "iframe"}:${short}]`;
})();

function log(...args) {
  console.log(FRAME_TAG, ...args);
}

log("content script đã nạp.");

/* ============== TỰ TIẾP TỤC BUSINESS AGENT ============== */
// Khi mở box chat, nếu Vpage hiển thị nút "Tiếp tục" của BizAI/Business Agent,
// tự click một lần để Agent tiếp tục trả lời. Theo dõi DOM vì nút có thể xuất hiện
// trễ sau khi hội thoại được tải.
let _bizAiContinueButton = null;
let _bizAiAutoContinueEnabled = false;
chrome.storage.local.get({ bizAiAutoContinue: false }, (cfg) => {
  _bizAiAutoContinueEnabled = cfg.bizAiAutoContinue === true;
  if (_bizAiAutoContinueEnabled) clickBizAiContinueIfPresent();
});
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes.bizAiAutoContinue) return;
  _bizAiAutoContinueEnabled = changes.bizAiAutoContinue.newValue !== false;
  if (!_bizAiAutoContinueEnabled) _bizAiContinueButton = null;
  else clickBizAiContinueIfPresent();
});

function clickBizAiContinueIfPresent() {
  if (!_bizAiAutoContinueEnabled) return;
  const buttons = Array.from(document.querySelectorAll(".btn-bizai-continue"))
    .filter((el) => {
      const text = textOf(el);
      return el.isConnected
        && el.getClientRects().length > 0
        && /tiếp tục/i.test(text);
    });

  const button = buttons[0] || null;
  if (!button) {
    _bizAiContinueButton = null;
    return;
  }
  // Không click liên tục khi Angular chưa kịp ẩn/cập nhật nút sau lần click.
  if (_bizAiContinueButton === button) return;

  _bizAiContinueButton = button;
  log('BizAI: phát hiện nút "Tiếp tục", tự click để Agent tiếp tục trả lời.');
  button.click();
}

const _bizAiContinueObserver = new MutationObserver(() => clickBizAiContinueIfPresent());
_bizAiContinueObserver.observe(document.documentElement, {
  childList: true,
  subtree: true,
  characterData: true,
  attributes: true
});
// Kiểm tra định kỳ để nhận biết trường hợp nút được tái sử dụng khi chuyển box.
setInterval(clickBizAiContinueIfPresent, 800);
clickBizAiContinueIfPresent();

/* ============== NẠP SCRIPT VÀO MAIN WORLD (để thao tác AutoNumeric) ============== */

let injectReady = false;
(function injectMainWorld() {
  try {
    const s = document.createElement("script");
    s.src = chrome.runtime.getURL("inject.js");
    s.onload = () => { injectReady = true; s.remove(); log("inject.js đã nạp."); };
    (document.head || document.documentElement).appendChild(s);
  } catch (e) {
    log("Không nạp được inject.js:", e.message);
  }
})();

let _dsSeq = 0;
const _dsPending = new Map();
window.addEventListener("message", (ev) => {
  const msg = ev.data;
  if (!msg || msg.source !== "dsfill-inject" || msg.type !== "SET_NUMERIC_RESULT") return;
  const cb = _dsPending.get(msg.id);
  if (cb) { _dsPending.delete(msg.id); cb(msg); }
});

// Nhờ inject (main world) set giá trị ô numeric. Trả {ok, value}.
function setNumericViaInject(el, value, timeout = 1500) {
  return new Promise((resolve) => {
    if (!injectReady) { resolve({ ok: false, reason: "inject-not-ready" }); return; }
    const marker = "dsfill-" + (++_dsSeq);
    el.setAttribute("data-dsfill", marker);
    const id = marker;
    const timer = setTimeout(() => {
      _dsPending.delete(id);
      el.removeAttribute("data-dsfill");
      resolve({ ok: false, reason: "timeout" });
    }, timeout);
    _dsPending.set(id, (res) => {
      clearTimeout(timer);
      el.removeAttribute("data-dsfill");
      resolve(res);
    });
    window.postMessage({ source: "dsfill-content", type: "SET_NUMERIC", id, marker, value }, "*");
  });
}

/* ============== TIỆN ÍCH ============== */

function textOf(el) {
  return (el?.innerText || el?.textContent || "").replace(/\u00a0/g, " ").trim();
}

function setNativeValue(el, value) {
  const proto = el instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
}

function fireFocusBlur(el) {
  el.dispatchEvent(new Event("focus", { bubbles: true }));
  el.dispatchEvent(new Event("blur", { bubbles: true }));
}

// Đóng autocomplete khách hàng bằng cách click thật sang ô SĐT.
// Trên form Nhanh.vn, Escape không đóng ổn định; click sang ô SĐT mới
// đóng dropdown. Không click vào bất kỳ suggestion nào để tránh chọn nhầm hồ sơ.
async function dismissCustomerAutocomplete(nameInput) {
  await sleep(300); // chờ debounce tìm kiếm và danh sách suggest render
  const results = () => Array.from(document.querySelectorAll("ul.search-result"))
    .filter(el => el.isConnected && el.getClientRects().length > 0
      && getComputedStyle(el).visibility !== "hidden"
      && getComputedStyle(el).display !== "none");

  const before = results();
  const phoneInput = findByPlaceholder("Điện thoại", "Số điện thoại", "SĐT");
  if (!phoneInput) {
    log("CHẶN điền đơn: không tìm thấy ô SĐT để đóng autocomplete khách hàng an toàn.", {
      lists: before.length
    });
    throw new Error("Không tìm thấy ô SĐT để đóng danh sách khách hàng; dừng để tránh chọn nhầm hồ sơ.");
  }

  // Click thật trực tiếp vào ô SĐT theo đúng thao tác người dùng đã xác nhận.
  // Không blur()/Escape trước vì Nhanh.vn có thể vẫn giữ dropdown hoặc chọn item.
  log(`Autocomplete khách hàng: click thật sang ô SĐT để đóng dropdown (đang mở=${before.length > 0}).`);
  await realClick(phoneInput);
  await sleep(350);

  const after = results();
  if (after.length) {
    log("CHẶN điền đơn: autocomplete khách hàng vẫn mở sau khi click ô SĐT.", {
      lists: after.length,
      items: after.flatMap(list => Array.from(list.querySelectorAll("li"))
        .map(li => textOf(li))).slice(0, 10)
    });
    throw new Error("Danh sách khách hàng chưa đóng sau khi click ô SĐT; dừng để tránh chọn nhầm hồ sơ cũ.");
  }

  log(before.length
    ? "Đã đóng autocomplete khách hàng bằng click thật sang ô SĐT."
    : "Không có autocomplete khách hàng hiển thị; đã click sang ô SĐT.");
  return true;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Ô input đã có giá trị thực sự (khác rỗng/khoảng trắng/0 placeholder) chưa?
function hasValue(el) {
  if (!el) return false;
  const v = (el.value || "").trim();
  return v.length > 0;
}

/* ============== ĐỌC TIN NHẮN CHAT ============== */

// Chọn text thuần của 1 tin nhắn (bỏ nội dung bài quảng cáo, nút, ảnh).
function extractItemText(item) {
  const parts = [];

  // V2: nội dung tin nhắn nằm trong .message-surface .raw.
  item.querySelectorAll(".message-surface .raw").forEach((raw) => {
    if (raw.closest("app-post-layout")) return;
    const t = textOf(raw);
    if (t && !parts.includes(t)) parts.push(t);
  });

  // V1 fallback: bong bóng text thường.
  item.querySelectorAll(".c-msg-item-text .raw, .atm .raw").forEach((raw) => {
    if (raw.closest("app-post-layout")) return;
    const t = textOf(raw);
    if (t && !parts.includes(t)) parts.push(t);
  });

  return parts.join("\n").trim();
}

// V2 PSID là customerId; CID là khóa hội thoại, không dùng thay thế cho nhau.
function getV2ConversationContext() {
  const avatar = document.querySelector("img.conv-avatar-img");
  const avatarSrc = avatar?.getAttribute("src") || "";
  const psid = avatarSrc.match(/[?&]psid=(\\d+)/i)?.[1] || "";
  let cid = "";
  try { cid = new URL(location.href).searchParams.get("cid") || ""; } catch (_) {}
  const nameEl = document.querySelector(".conv-toolbar .name .copy");
  return {
    version: document.querySelector(".conv-toolbar") ? "v2" : "v1",
    customerName: textOf(nameEl),
    customerNameTitle: nameEl?.getAttribute("title") || "",
    customerId: psid,
    psid,
    cid,
    url: location.href
  };
}

// Trả về danh sách {sender, role, text} theo thứ tự thời gian (cũ -> mới).
function readAllMessages() {
  const items = Array.from(document.querySelectorAll(".c-msg-item"));
  const result = [];

  for (const item of items) {
    const bubble = item.querySelector(".c-msg");
    const surface = item.querySelector(".message-surface");
    if (!bubble && !surface) continue;

    // V2 xác định chiều gửi ngay trên message-surface (text-bubble-outgoing).
    // V1 vẫn dùng class right trên .c-msg.
    const isOutgoing = !!(
      surface?.classList.contains("text-bubble-outgoing") ||
      surface?.classList.contains("message-outgoing") ||
      bubble?.classList.contains("right") ||
      item.querySelector(".message-surface.text-bubble-outgoing")
    );
    const role = isOutgoing ? "shop" : "customer";
    const sender = textOf(item.querySelector(".msg-info-aside span.fw-semibold, b.n.copy")) || "";
    const time = textOf(item.querySelector(".msg-info-aside span.text-nowrap")) || "";
    const isAdPost = !!item.querySelector("app-post-layout");

    // Ưu tiên nội dung raw của V2/V1 để không lẫn tên người gửi, thời gian
    // và menu thao tác (Chọn tin nhắn/Ghim/Tải xuống) trong .c-msg.
    const extractedText = extractItemText(item);
    const fallbackText = textOf(bubble || surface);
    const text = extractedText || (isAdPost
      ? textOf(item.querySelector(".post-content .txt p"))
      : fallbackText);

    if (!text) continue;
    if (/Chọn tin nhắn/i.test(text) && /Sao chép/i.test(text) && /Ghim/i.test(text)) continue;
    if (/^You took over this chat/i.test(text)) continue;
    if (/^Khách nhắn tin từ quảng cáo/i.test(text)) continue;

    result.push({
      sender,
      role,
      text,
      time,
      messageId: item.id || "",
      isAdPost
    });
  }
  return result;
}

// Một đoạn text có phải khối "xác nhận đơn" không?
// Nhận 3 format:
//  - "[XÁC NHẬN ĐƠN HÀNG ...]" (có SĐT + Sản phẩm)
//  - "Em gửi đơn...: Mã đơn hàng ... Số điện thoại ..."
//  - Khối tóm tắt của "Business Agent": có SĐT + Sản phẩm (có thể không có tên người nhận,
//    và địa chỉ có thể ghi "Địa chỉ" hoặc "Địa chỉ giao hàng").
function isOrderConfirmation(t) {
  if (!t) return false;
  // Tin tổng kết/xác nhận có nhãn "Địa chỉ giao" không được chọn làm template đơn hàng.
  if (/Địa chỉ\s+giao\b/i.test(t)) return false;
  if (/XÁC NHẬN ĐƠN HÀNG/i.test(t) && /(Số điện thoại|Điện thoại|SĐT)/i.test(t)) return true;
  if (/Mã đơn hàng/i.test(t) && /(Số điện thoại|Điện thoại|SĐT)/i.test(t)) return true;
  // Khối tóm tắt Business Agent: cần có SĐT + nhãn "Sản phẩm" và dấu hiệu
  // sản phẩm. Hỗ trợ cả dòng thường "2 x ..." lẫn combo như
  // "Combo 3 túi ... 250g x 3 túi (750g)".
  if (/(Số điện thoại|Điện thoại|SĐT)/i.test(t) &&
      /Sản ?phẩm\s*:/i.test(t) &&
      (/\d+\s*x\s*\S/i.test(t) ||
       /\bcombo\s+\d+\s*(?:túi|goi|hộp|hop|combo|phần|phan)\b/i.test(t))) return true;
  // Business Agent có thể liệt kê từng sản phẩm kèm giá, không ghi số lượng.
  if (/(Số điện thoại|Điện thoại|SĐT)/i.test(t) &&
      /Sản ?phẩm\s*:/i.test(t) &&
      /(?:^|\n)\s*[^\n]{3,}\s[-–]\s*\d{4,}\s*(?:VND|VNĐ|đ)\b/im.test(t)) return true;
  return false;
}

// Tìm tin "xác nhận đơn" GẦN NHẤT.
function findOrderConfirmation(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isOrderConfirmation(messages[i].text)) return messages[i].text;
  }
  return "";
}

// Tìm tin "xác nhận đơn" do CHÍNH MÌNH (SHOP) gửi, CHỈ xét trong N tin GẦN NHẤT
// (từ dưới lên). Dùng cho thông báo Telegram: chỉ báo khi 1 trong N tin cuối
// bên SHOP đúng định dạng khối đơn hàng. Trả về text đầy đủ hoặc "".
function findShopOrderMessage(messages, lastN = 3) {
  // Chỉ lấy N tin cuối cùng của hội thoại.
  const recent = messages.slice(-lastN);
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i];
    if (m.role !== "shop" || !isOrderConfirmation(m.text)) continue;
    // Trả cả template có tracking để background.js xét thứ tự tin nhắn mới nhất -> cũ nhất.
    return m.text;
  }
  return "";
}

function collectMessages(msgCount) {
  const all = readAllMessages();
  if (!all.length) return { messages: [], orderConfirmation: "" };

  const recent = all.slice(-msgCount).map((m) => `(${m.role === "shop" ? "SHOP" : "KHÁCH"}) ${m.sender}: ${m.text}`);
  return {
    messages: recent,
    orderConfirmation: findOrderConfirmation(all),
    conversation: getV2ConversationContext()
  };
}

/* ============== ĐIỀN FORM ĐƠN HÀNG ============== */

function findByPlaceholder(...keywords) {
  const inputs = Array.from(document.querySelectorAll("input, textarea"));
  for (const kw of keywords) {
    const low = kw.toLowerCase();
    const hits = inputs.filter((el) => (el.placeholder || "").toLowerCase().includes(low));
    // Ưu tiên ô đang hiển thị và không aria-hidden (Nhanh.vn có thể render input phụ).
    const visible = hits.filter((el) => el.isConnected && el.getClientRects().length > 0 && !el.disabled);
    const accessible = visible.find((el) => el.getAttribute("aria-hidden") !== "true");
    if (accessible) return accessible;
    if (visible.length) return visible[0];
    if (hits.length) return hits[0];
  }
  return null;
}

// Nhận diện form tạo đơn theo component cũ hoặc tổ hợp phần tử đặc trưng.
// crmadd2 có thể thay đổi tên component giữa các phiên bản; không dùng riêng
// placeholder Tên/SĐT vì trang chat cũng có các ô tương tự.
function hasOrderForm() {
  const knownComponent = document.querySelector(
    "app-crmadd-v2, app-crmadd-new, app-customer-crm-component, app-product-crm-component"
  );
  if (knownComponent) return true;

  const productInput = document.querySelector(
    "app-c-product-suggestion input[type='text'], app-c-suggestion-product input[type='text']"
  ) || Array.from(document.querySelectorAll("label")).some((label) => {
    if (!/tìm sản phẩm/i.test(textOf(label))) return false;
    const wrap = label.closest(".form-floating") || label.parentElement;
    return !!wrap?.querySelector("input[type='text'], input:not([type])");
  });

  const customerField = !!(
    findByPlaceholder("Tên")
    || findByPlaceholder("Điện thoại", "Số điện thoại", "SĐT")
    || findByPlaceholder("Địa chỉ")
  );

  return !!(productInput && customerField);
}

function getOrderFormDiagnostic() {
  const components = Array.from(document.querySelectorAll(
    "app-crmadd-v2, app-crmadd-new, app-customer-crm-component, app-product-crm-component, app-c-product-suggestion, app-c-suggestion-product"
  )).map((el) => el.tagName.toLowerCase());
  const inputs = Array.from(document.querySelectorAll("input, textarea"))
    .filter((el) => el.getClientRects().length > 0)
    .slice(0, 30)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      type: el.type || "",
      placeholder: el.placeholder || "",
      ariaLabel: el.getAttribute("aria-label") || ""
    }));
  return {
    href: location.href,
    readyState: document.readyState,
    hasOrderForm: hasOrderForm(),
    components: [...new Set(components)],
    visibleInputs: inputs,
    bodyText: (document.body?.innerText || "").replace(/\\s+/g, " ").slice(0, 500)
  };
}

// Frame này có phải là iframe tạo đơn (crmadd) không?
function isOrderFrame() {
  let href = "";
  try { href = location.href; } catch (_) {}
  return /crmadd/i.test(href) || hasOrderForm();
}

// Ưu tiên đóng mọi nút có class btn-close (không phụ thuộc aria-label
// là "Close", "Đóng" hay ngôn ngữ khác) trước các thao tác tự động.
async function closeVisibleNoticeCloseButtons(timeout = 300) {
  const started = Date.now();
  const clickedButtons = new WeakSet();
  let totalClosed = 0;

  // Quét ngay lập tức và thêm vài lượt ngắn để bắt popup vừa render.
  do {
    const buttons = Array.from(document.querySelectorAll('button.btn-close, .btn-close'))
      .filter((el) => el.isConnected && el.getClientRects().length > 0 && !el.disabled && !clickedButtons.has(el));

    for (const button of buttons) {
      clickedButtons.add(button);
      button.click();
      totalClosed++;
      log('Đã đóng popup .btn-close trước thao tác tự động:', {
        tag: button.tagName,
        ariaLabel: button.getAttribute("aria-label") || ""
      });
    }
    if (Date.now() - started >= timeout) break;
    await sleep(100);
  } while (Date.now() - started < timeout);

  if (totalClosed) log(`Đã click đóng ${totalClosed} phần tử .btn-close.`);
  return totalClosed;
}

// Không tự chạy vòng chờ khi iframe vừa tải; background chủ động đóng
// popup ngay trước từng thao tác quét/đọc/click/điền/lưu.

// Click riêng tab điều hướng "Đơn hàng" dạng Angular Material tab (mat-tab-label / role=tab).
// Dùng khớp CHÍNH XÁC text để không nhầm với các mục menu khác.
function clickOrderTabStrict() {
  // V2: tab nằm trong nav-tabs-underline, không phải mat-tab.
  const v2Tabs = Array.from(document.querySelectorAll(
    ".right-panel-tabs-nav .nav-link"
  ));

  const v2OrderTab = v2Tabs.find(
    el => textOf(el).toLowerCase() === "đơn hàng"
  );

  if (v2OrderTab) {
    const already = v2OrderTab.classList.contains("active");

    log(`clickOrderTabStrict [V2]: thấy tab 'Đơn hàng', active=${already}`);

    if (!already) {
      v2OrderTab.click();
      log("clickOrderTabStrict [V2]: đã click tab Đơn hàng.");
    }

    return true;
  }

  // V1 fallback: Angular Material tab.
  const v1Tabs = Array.from(document.querySelectorAll(
    ".mat-tab-label, [role='tab']"
  ));

  for (const el of v1Tabs) {
    const content = el.querySelector(".mat-tab-label-content") || el;

    if (textOf(content).toLowerCase() === "đơn hàng") {
      const already = el.getAttribute("aria-selected") === "true"
        || el.classList.contains("mat-tab-label-active");

      log(`clickOrderTabStrict [V1]: thấy tab 'Đơn hàng', active=${already}`);

      if (!already) {
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        el.click();
      }

      return true;
    }
  }

  // Chỉ log lỗi ở top frame để tránh log nhiễu từ iframe tạo đơn.
  if (window.top === window.self) {
    log("clickOrderTabStrict: không tìm thấy tab 'Đơn hàng' (V1/V2).");
  }

  return false;
}

// Chờ tới khi form đơn hàng xuất hiện (tối đa ~timeout ms).
async function waitForOrderForm(timeout = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (hasOrderForm()) return true;
    await sleep(200);
  }
  return hasOrderForm();
}

// Chờ nút Lưu được enable sau khi Vpage tải xong dữ liệu (đặc biệt hãng vận chuyển).
async function clickSaveButton(timeout = 45000) {
  const started = Date.now();
  let lastState = "";
  while (Date.now() - started < timeout) {
    const candidates = Array.from(document.querySelectorAll(
      "button.btn-success, button, [role='button'], input[type='button'], input[type='submit']"
    )).filter((el) => el.offsetParent !== null);
    const button = candidates.find((el) => {
      const label = (el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "")
        .replace(/\s+/g, " ").trim();
      return /(?:^|\s)(?:\(F9\)\s*)?Lưu(?:\s|$)/i.test(label) || /\(F9\)\s*Lưu/i.test(label);
    });
    if (button) {
      const disabled = !!button.disabled
        || button.getAttribute("aria-disabled") === "true"
        || button.classList.contains("disabled");
      const state = disabled ? "disabled" : "enabled";
      if (state !== lastState) {
        log(`Webhook auto-save: nút Lưu đang ${state}; chờ dữ liệu form/hãng vận chuyển...`);
        lastState = state;
      }
      if (!disabled) {
        if (!(await verifyShippingFeeBeforeSave())) {
          log("CHẶN LƯU ĐƠN: phí ship đã thay đổi sau xác minh; không click nút Lưu.");
          return false;
        }
        log("Webhook auto-save: click nút Lưu:", (button.innerText || button.textContent || "").trim());
        button.click();
        log("Webhook auto-save: đã click Lưu; chờ đúng 3 giây rồi kết thúc lên đơn tự động.");
        await sleep(3000);
        return true;
      }
    } else if (lastState !== "missing") {
      log("Webhook auto-save: chưa thấy nút Lưu; tiếp tục chờ form tải...");
      lastState = "missing";
    }
    await sleep(300);
  }
  log(`Webhook auto-save: nút Lưu không enable sau ${timeout / 1000} giây; hủy đóng như thành công.`);
  return false;
}

async function fillForm(data) {
  window.__dsFillRunSeq = (Number(window.__dsFillRunSeq) || 0) + 1;
  const fillRunId = `${Date.now()}#${window.__dsFillRunSeq}`;
  window.__dsActiveFillRunId = fillRunId;
  window.__dsOrderReadyToSave = false;
  window.__dsShippingFeeExpected = null;
  log(`[FILL_RUN ${fillRunId}] BẮT ĐẦU fillForm; mode=${data?.mode || "manual"}; discount=${data?.discount ?? data?.chiết_khấu ?? "(không có)"}`);
  log(`[FILL_RUN ${fillRunId}] FILL_FORM nhận dữ liệu:`, JSON.stringify(data));

  // Chỉ xử lý ở frame tạo đơn. Trang chat sẽ bị bỏ qua để không điền nhầm.
  if (!isOrderFrame()) {
    log("KẾT: frame này KHÔNG phải frame tạo đơn -> bỏ qua.");
    return { filled: false, info: "Không phải frame tạo đơn." };
  }

  // Trước khi điền form, ưu tiên đóng popup/nút .btn-close đang che giao diện.
  await closeVisibleNoticeCloseButtons(300);

  // Chờ form render (phòng khi iframe vừa được hiển thị).
  if (!hasOrderForm()) {
    log("Form chưa sẵn sàng -> chờ render...");
    const appeared = await waitForOrderForm(20000);
    log("Chờ form tạo đơn:", appeared ? "đã render" : "hết thời gian", JSON.stringify(getOrderFormDiagnostic()));
  }

  if (!hasOrderForm()) {
    log("KẾT: frame này không có form đơn hàng.");
    return { filled: false, info: "Frame tạo đơn nhưng form chưa render." };
  }
  // Mặc định KHÔNG bật "Tự vận chuyển": chỉ bật khi khách yêu cầu.
  // Ép về trạng thái bỏ chọn mỗi lần tự điền đơn để tránh kế thừa trạng thái cũ của form.
  const transformerCheckbox = document.querySelector('#useTransformer[type="checkbox"]');
  if (transformerCheckbox) {
    if (transformerCheckbox.checked) {
      transformerCheckbox.checked = false;
      transformerCheckbox.dispatchEvent(new Event("input", { bubbles: true }));
      transformerCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
      log('Mặc định bỏ chọn "Tự vận chuyển" (chỉ bật khi khách yêu cầu).');
    } else {
      log('Ô "Tự vận chuyển" đã bỏ chọn.');
    }
  } else {
    log('Không tìm thấy checkbox #useTransformer; không thể đặt mặc định Tự vận chuyển.');
  }

  log("Form đơn hàng đã sẵn sàng. Chờ API nạp dữ liệu khách...");
  // Chờ thêm để API load thông tin khách (tên/sđt/địa chỉ) xong,
  // tránh đọc nhầm ô trống rồi điền đè.
  await sleep(1500);

  const done = [];

  if (data.preservePhone || data.preserveAddress || data.preserveCustomerFields) {
    log(`-> Giữ trường hồ sơ theo template: preservePhone=${!!data.preservePhone}, preserveAddress=${!!data.preserveAddress}.`);
  }
  if (!data.preserveCustomerFields && data.name) {
    const el = findByPlaceholder("Tên");
    log("Tìm ô 'Tên':", el ? "OK" : "KHÔNG THẤY");
    if (el) {
      const incomingName = String(data.name || "").replace(/\s+/g, " ").trim();
      const existingName = String(el.value || "").replace(/\s+/g, " ").trim();
      const normalizedIncoming = normalize(incomingName);
      const normalizedExisting = normalize(existingName);
      // Nhanh.vn có thể tự nạp họ tên đầy đủ từ hồ sơ khách (vd. "Nguyễn Vương"),
      // trong khi template chốt đơn chỉ chứa tên cuối ("Vương"). Nếu tên template
      // là một cụm từ độc lập nằm trong tên đang có, giữ nguyên tên đầy đủ đã nạp.
      const existingHasIncomingName = !!normalizedIncoming
        && !!normalizedExisting
        && (` ${normalizedExisting} `).includes(` ${normalizedIncoming} `);
      if (existingHasIncomingName) {
        log(`-> GIỮ tên khách đã load từ hồ sơ: "${existingName}" có chứa tên template "${incomingName}".`);
        // Dù giữ tên đầy đủ, vẫn phải đóng autocomplete trước khi rời ô Tên
        // để không vô tình chọn một hồ sơ khác có tên gần giống.
        await sleep(3000);
        await dismissCustomerAutocomplete(el);
        const phoneInputAfterName = findByPlaceholder("Điện thoại", "Số điện thoại", "SĐT");
        if (phoneInputAfterName) phoneInputAfterName.focus();
      } else {
        log(`-> GHI ĐÈ tên khách: giá trị cũ="${existingName}", giá trị mới="${incomingName}".`);
        setNativeValue(el, incomingName);

        // Nhanh.vn cần thời gian xử lý tên và cập nhật autocomplete khách hàng.
        // Thử chờ đủ 3 giây, sau đó chuyển focus thẳng sang ô SĐT (không click
        // vào bất kỳ dòng suggest nào). Không blur ô Tên ngay sau khi nhập.
        log("-> Đã nhập tên; chờ 3 giây để Nhanh.vn xử lý autocomplete...");
        await sleep(3000);
        // Không để blur ô Tên khi danh sách khách hàng cũ còn mở:
        // Nhanh.vn có thể tự chọn suggestion đầu tiên (vd. "Tâm Nguyễn")
        // rồi nạp lại SĐT/địa chỉ của hồ sơ cũ.
        await dismissCustomerAutocomplete(el);
        const phoneInputAfterName = findByPlaceholder("Điện thoại", "Số điện thoại", "SĐT");
        if (phoneInputAfterName) {
          phoneInputAfterName.focus();
          await sleep(300);
          log("-> Đã chuyển focus sang ô SĐT sau khi xác nhận autocomplete khách hàng đã đóng.");
        } else {
          log("CẢNH BÁO: Không tìm thấy ô SĐT để chuyển focus sau khi nhập tên.");
        }
        done.push("tên");
      }
    }
  }
  if (!data.preservePhone && !data.preserveCustomerFields && data.phone) {
    const el = findByPlaceholder("Điện thoại", "Số điện thoại", "SĐT");
    log("Tìm ô 'Điện thoại':", el ? "OK" : "KHÔNG THẤY");
    if (el) {
      const incomingPhone = String(data.phone).replace(/\D/g, "");
      const existingPhone = String(el.value || "").replace(/\D/g, "");
      if (existingPhone === incomingPhone) {
        log(`-> GIỮ SĐT hiện tại: "${existingPhone}" trùng với dữ liệu mới, bỏ qua cập nhật.`);
      } else {
        log(`-> CẬP NHẬT SĐT: giá trị cũ="${el.value || ""}", giá trị mới="${incomingPhone}".`);
        setNativeValue(el, incomingPhone);
        fireFocusBlur(el);
        done.push("sđt");
      }
    }
  }
  // "Địa chỉ: cũ" nghĩa là giữ nguyên địa chỉ hồ sơ, KHÔNG được tiếp tục
  // tạo/lưu đơn nếu Nhanh.vn vẫn chỉ hiển thị placeholder địa chỉ mặc định.
  // reloadPreservedCustomerAddress sẽ thử chuyển sang cấp còn lại và chờ API 3 giây.
  if (data.preserveAddress || data.preserveCustomerFields) {
    const addressReloaded = await reloadPreservedCustomerAddress();
    if (!addressReloaded) {
      window.__dsOrderReadyToSave = false;
      const addressInput = findAddressRegionInput();
      const toggle = findTwoLevelToggle();
      const placeholder = addressInput?.getAttribute("placeholder") || "(không có input)";
      const mode = toggle?.cb ? (toggle.cb.checked ? "2 cấp" : "3 cấp") : "không xác định";
      log("CHẶN LƯU ĐƠN: template ghi Địa chỉ: cũ nhưng hồ sơ khách chưa nạp địa chỉ sau khi thử chuyển cấp.", {
        placeholder,
        mode,
        value: addressInput?.value || ""
      });
      throw new Error("Địa chỉ khách ghi 'cũ' nhưng Nhanh.vn chưa nạp được địa chỉ hồ sơ (vẫn là placeholder mặc định). Đã dừng lưu để tránh tạo đơn thiếu địa chỉ.");
    }
  }

  // Chỉ tra cứu/chọn lại địa giới khi khác dữ liệu đang có.
  if (!data.preserveAddress && !data.preserveCustomerFields && (data.addressRegion || data.addressRegion2 || data.address)) {
    const regionInput = findAddressRegionInput();
    const currentRegion = getRegionDisplayText(regionInput);
    if (data.addressRegion && sameRegionSelection(currentRegion, data.addressRegion)) {
      log(`-> GIỮ địa chỉ hành chính hiện tại: "${currentRegion}" trùng dữ liệu mới, bỏ qua tra cứu.`);
    } else {
      log(`-> CẬP NHẬT địa chỉ hành chính: cũ="${currentRegion}", mới="${data.addressRegion}" -> bắt đầu chọn lại.`);
      _regionSelectedFromUniqueSuggestion = false;
      let okRegion = await fillAddressRegion(data.addressRegion, data.addressRegion2);
      // Ghi nhận chế độ tìm kiếm THỰC TẾ, không suy ra từ số thành phần đầu vào.
      let searchedTwoLevel = window.__dsLastAddressSearchModeTwoLevel === true;
      let verifiedRegion = getRegionDisplayText(findAddressRegionInput());
      // Điều kiện bắt buộc: chỉ có đúng 1 gợi ý và đã click chọn thành công
      // thì chấp nhận ngay, tuyệt đối không verify/fallback chọn lại.
      // Dù chỉ có 1 gợi ý, vẫn phải kiểm tra placeholder có đúng số cấp.
      // Không chấp nhận kết quả thiếu cấp hoặc thừa cấp chỉ vì click thành công.
      const levelVerified = hasExpectedRegionLevel(findAddressRegionInput(), data.addressRegion);
      let verified = okRegion && levelVerified && (
        _regionSelectedFromUniqueSuggestion || sameRegionSelection(verifiedRegion, data.addressRegion)
      );
      const requestedRegionParts = String(data.addressRegion || "")
        .split(/[,，]/).map(part => part.trim()).filter(Boolean);
      const selectedRegionParts = String(verifiedRegion || "")
        .split(/[,，]/).map(part => part.trim()).filter(Boolean);
      // Nếu đầu vào yêu cầu 3 cấp nhưng Nhanh.vn chỉ nhận/chọn ra 2 thành phần,
      // không coi đó là kết quả hoàn chỉnh và chuyển thẳng qua Gemini chuẩn hóa.
      // Nếu thực tế đã tìm ở chế độ 3 cấp nhưng Nhanh.vn chỉ chọn ra 2 thành phần,
      // bắt buộc chuẩn hóa qua Gemini, kể cả addressRegion đầu vào chỉ có 2 thành phần.
      const needsGeminiNormalization = okRegion
        && !searchedTwoLevel
        && selectedRegionParts.length === 2;
      if (needsGeminiNormalization) {
        log(`Địa chỉ yêu cầu 3 cấp nhưng Nhanh.vn chỉ chọn được 2 thành phần "${verifiedRegion}" -> gọi Gemini chuẩn hóa địa chỉ trước khi tiếp tục.`);
      }
      log(`Chọn địa chỉ hành chính lần 1: chọn=${okRegion}, đúngSốCấp=${levelVerified}, xác minh=${verified}, chuẩnHóaGemini=${needsGeminiNormalization}, hiển thị="${verifiedRegion}"`);
      if (!verified && !_regionSelectedFromUniqueSuggestion && !needsGeminiNormalization) {
        log("Địa chỉ hành chính chưa khớp sau lần 1; thử chọn lại một lần nữa.");
        _regionSelectedFromUniqueSuggestion = false;
        okRegion = await fillAddressRegion(data.addressRegion, data.addressRegion2);
        searchedTwoLevel = window.__dsLastAddressSearchModeTwoLevel === true;
        verifiedRegion = getRegionDisplayText(findAddressRegionInput());
        const retryLevelVerified = hasExpectedRegionLevel(findAddressRegionInput(), data.addressRegion);
        verified = okRegion && retryLevelVerified && (
          _regionSelectedFromUniqueSuggestion || sameRegionSelection(verifiedRegion, data.addressRegion)
        );
        log(`Chọn địa chỉ hành chính lần 2: chọn=${okRegion}, đúngSốCấp=${retryLevelVerified}, xác minh=${verified}, duy nhất=${_regionSelectedFromUniqueSuggestion}, hiển thị="${verifiedRegion}"`);
      }
      if (!verified || needsGeminiNormalization) {
        // Gọi Gemini khi lựa chọn 3 cấp bị rút còn 2 thành phần, kể cả khi Nhanh.vn
        // báo click thành công; các trường hợp khác giữ fallback khi chọn/xác minh thất bại.
        const rawAddress = [data.address, data.addressRegion, data.addressRegion2]
          .map(value => String(value || "").trim())
          .filter(Boolean)
          .join(", ");
        log("Địa giới không khớp sau các lần thử hiện tại -> gọi Gemini tra cứu địa chỉ dự phòng.");
        let gemini;
        try {
          gemini = await chrome.runtime.sendMessage({
            type: "GEMINI_ADDRESS_RESOLVE",
            address: rawAddress,
            addressRegion: data.addressRegion,
            addressRegion2: data.addressRegion2
          });
        } catch (error) {
          throw new Error(`Không thể gọi Gemini để xác minh địa chỉ: ${error?.message || error}`);
        }
        if (!gemini?.ok || !gemini.addressRegion || !gemini.addressRegion2) {
          throw new Error(`Gemini không xác minh được địa chỉ. ${gemini?.error || "Không có kết quả địa giới hợp lệ."} Dừng để tránh lưu sai địa chỉ.`);
        }

        log(`Gemini đề xuất địa giới: 3 cấp="${gemini.addressRegion}", 2 cấp="${gemini.addressRegion2}". Ưu tiên thử toàn bộ option của addressRegion trước; chỉ khi thất bại mới chuyển sang 2 cấp.`);
        data.addressRegion = gemini.addressRegion;
        data.addressRegion2 = gemini.addressRegion2;

        // BƯỚC 1: giữ nguyên chế độ hiện tại (3 cấp), thử tất cả query/options
        // được buildRegionQueries tạo ra cho addressRegion của Gemini.
        const geminiRegionInput = findAddressRegionInput();
        if (!geminiRegionInput) throw new Error("Không tìm thấy ô địa giới để thử addressRegion Gemini.");
        setNativeValue(geminiRegionInput, "");
        geminiRegionInput.dispatchEvent(new Event("input", { bubbles: true }));
        _regionSelectedFromUniqueSuggestion = false;
        await sleep(300);
        await realClick(geminiRegionInput);
        await sleep(400);
        okRegion = await fillAddressRegion(gemini.addressRegion, "");
        verifiedRegion = getRegionDisplayText(findAddressRegionInput());
        const geminiLevel3Verified = hasExpectedRegionLevel(findAddressRegionInput(), gemini.addressRegion);
        verified = okRegion && geminiLevel3Verified && (
          _regionSelectedFromUniqueSuggestion || sameRegionSelection(verifiedRegion, gemini.addressRegion)
        );
        log(`Gemini addressRegion 3 cấp: chọn=${okRegion}, đúng3Cấp=${geminiLevel3Verified}, xác minh=${verified}, hiển thị="${verifiedRegion}"`);

        // BƯỚC 2: chỉ khi tất cả option 3 cấp đều không chọn/xác minh được,
        // mới bật checkbox 2 cấp và thử addressRegion2.
        if (!verified) {
          log("Tất cả option addressRegion 3 cấp của Gemini đều thất bại -> mới chuyển sang addressRegion2.");
          const level2Input = findAddressRegionInput();
          if (!level2Input) throw new Error("Không tìm thấy ô địa giới để thử addressRegion2 của Gemini.");
          setNativeValue(level2Input, "");
          level2Input.dispatchEvent(new Event("input", { bubbles: true }));
          _regionSelectedFromUniqueSuggestion = false;

          const switchedToLevel2 = await setTwoLevelAddress(true);
          if (!switchedToLevel2) {
            throw new Error("Không thể bật checkbox 'Địa chỉ 2 cấp' sau khi các option addressRegion 3 cấp đều thất bại.");
          }
          await sleep(3000);
          log(`Gemini fallback: đã bật Địa chỉ 2 cấp; thử addressRegion2="${gemini.addressRegion2}".`);
          await realClick(level2Input);
          await sleep(500);
          okRegion = await fillAddressRegion(gemini.addressRegion2, "");
          verifiedRegion = getRegionDisplayText(level2Input);
          const geminiLevel2Verified = hasExpectedRegionLevel(level2Input, gemini.addressRegion2);
          verified = okRegion && geminiLevel2Verified && (
            _regionSelectedFromUniqueSuggestion || sameRegionSelection(verifiedRegion, gemini.addressRegion2)
          );
          log(`Gemini addressRegion2: đãChuyểnToggle=${switchedToLevel2}, chọn=${okRegion}, đúng2Cấp=${geminiLevel2Verified}, xác minh=${verified}, hiển thị="${verifiedRegion}"`);
        }
      }

      if (verified) {
        // Toggle đã được đặt đúng chế độ TRƯỚC khi tìm kiếm trong fillAddressRegion().
        // Khi Nhanh.vn đã nhận và xác minh lựa chọn địa giới thành công thì giữ nguyên
        // trạng thái đó; không thao tác toggle lần nữa vì component có thể đã render lại.
        const selectedParts = String(verifiedRegion || getRegionDisplayText(findAddressRegionInput()) || "")
          .split(/[,，]/).map(part => part.trim()).filter(Boolean);
        log(`Địa giới đã chọn thành công: sốCấp=${selectedParts.length}; giữ nguyên trạng thái toggle đã thiết lập trước khi tìm kiếm.`);
        done.push(selectedParts.length === 2 ? "địa giới 2 cấp" : "địa giới 3 cấp");
      } else {
        throw new Error(`Địa chỉ hành chính chưa khớp dữ liệu khách/Gemini. Gemini hoặc dữ liệu đầu vào="${data.addressRegion}", form hiển thị="${verifiedRegion}". Dừng để tránh lưu sai địa chỉ.`);
      }
    }
  }

  // Chỉ cập nhật địa chỉ chi tiết khi nội dung thực sự khác.
  if (!data.preserveAddress && !data.preserveCustomerFields && data.address) {
    const el = findAddressDetailInput();
    log("Tìm ô 'Địa chỉ chi tiết':", el ? "OK" : "KHÔNG THẤY");
    if (el) {
      const incomingAddress = String(data.address)
        .replace(/,\s*(?:vi[eệ]t\s*nam)\s*$/iu, "")
        .trim();
      const existingAddress = String(el.value || "").replace(/,\s*(?:vi[eệ]t\s*nam)\s*$/iu, "").trim();
      if (normalize(existingAddress) === normalize(incomingAddress)) {
        log(`-> GIỮ địa chỉ chi tiết hiện tại: "${existingAddress}" trùng dữ liệu mới, bỏ qua cập nhật.`);
      } else {
        log(`-> CẬP NHẬT địa chỉ chi tiết: giá trị cũ="${existingAddress}", giá trị mới="${incomingAddress}".`);
        setNativeValue(el, incomingAddress);
        fireFocusBlur(el);
        done.push("địa chỉ");
      }
    }
  }
  if (data.note) {
    const el = findByPlaceholder("Ghi chú khách hàng", "Ghi chú");
    if (el) { setNativeValue(el, data.note); fireFocusBlur(el); done.push("ghi chú"); }
  }

  // Sản phẩm (phải thêm TRƯỚC để hệ thống có cân nặng -> tính được hãng vận chuyển).
  let productInfo = "";
  if (Array.isArray(data.products) && data.products.length) {
    log(`Bắt đầu thêm ${data.products.length} sản phẩm...`);
    const added = await addProducts(data.products);
    productInfo = ` | SP thêm: ${added}/${data.products.length}`;
    log(`Kết quả thêm sản phẩm: ${added}/${data.products.length}`);
  }

  if (Array.isArray(data.products) && data.products.length) {
    const productCheck = verifyRequestedProducts(data.products);
    if (!productCheck.ok) {
      window.__dsOrderReadyToSave = false;
      log(`CHẶN LƯU ĐƠN: ${productCheck.reason}`);
      throw new Error(`Dừng lưu để tránh tạo đơn sai: ${productCheck.reason}`);
    }
    log("VERIFY sản phẩm thành công:", productCheck.reason);
  } else {
    window.__dsOrderReadyToSave = false;
    throw new Error("Dừng lưu: dữ liệu không có danh sách sản phẩm hợp lệ.");
  }
  // Chốt an toàn: xác minh SĐT cuối cùng ngay trước khi cho phép lưu.
  // Nếu autocomplete/hồ sơ cũ ghi đè sau bước nhập, tuyệt đối không lưu đơn.
  if (!data.preservePhone && !data.preserveCustomerFields && data.phone) {
    const phoneInput = findByPlaceholder("Điện thoại", "Số điện thoại", "SĐT");
    const expectedPhone = String(data.phone).replace(/\\D/g, "");
    const actualPhone = String(phoneInput?.value || "").replace(/\\D/g, "");
    if (!phoneInput || actualPhone !== expectedPhone) {
      window.__dsOrderReadyToSave = false;
      log("CHẶN LƯU ĐƠN: SĐT trên form không khớp template.", {
        expectedPhone, actualPhone: actualPhone || "(trống)"
      });
      throw new Error(`SĐT trên form không khớp template (mong muốn ${expectedPhone}, thực tế ${actualPhone || "(trống)"}); dừng để tránh tạo đơn sai khách.`);
    }
    log(`VERIFY SĐT thành công trước khi lưu: ${actualPhone}`);
  }

  window.__dsOrderReadyToSave = true;

  // THỨ TỰ webhook: Sản phẩm -> Mã KM -> Chiết khấu -> chờ 4s
  // -> Phí ship -> chờ 4s -> chọn trạng thái và tự động Lưu.

  // 1) Mã khuyến mại HVC (theo địa chỉ HCM/ngoại tỉnh).
  if (data.promoCode) {
    const okPromo = await selectPromoCode(data.promoCode);
    log(`-> chọn mã KM "${data.promoCode}" = ${okPromo}`);
    if (okPromo) done.push("mã KM");
  }

  // 2) Chiết khấu trước phí ship theo thứ tự yêu cầu.
  const discount = computeDiscount(data);
  {
    const productsTotal = (data.products || []).reduce(
      (s, p) => s + ((Number(p.overridePrice) > 0 ? Number(p.overridePrice) : (Number(p.price) || 0))
        * (Number(p.quantity) || 1)), 0);
    log(`Chiết khấu: tổngHàngTheoGiáChốt=${productsTotal} + ship=${Number(data.shippingFee) || 0}`
      + ` - COD=${Number(data.totalCOD) || 0} = ${discount}`
      + (Number(data.discount) ? ` (discount gốc=${data.discount})` : ""));
  }

  log(`[FILL_RUN ${fillRunId}] BẮT ĐẦU xử lý chiết khấu; giá trị parse=${discount}; kiểu dữ liệu=${typeof discount}`);
  if (discount > 0) {
    const unitCash = ensureDiscountUnitCash();
    log(`[FILL_RUN ${fillRunId}] Đơn vị chiết khấu tiền mặt ($) sẵn sàng=${unitCash}`);
    await sleep(500);

    let el = findDiscountInput();
    log(`[FILL_RUN ${fillRunId}] Tìm ô Chiết khấu: ${el ? "OK" : "KHÔNG THẤY"}; selector/input=${el?.outerHTML?.slice(0, 300) || "(null)"}`);
    if (el) {
      log(`[FILL_RUN ${fillRunId}] LẦN NHẬP 1: bắt đầu setNumericByPaste; giá trị trước nhập="${el.value}"`);
      let okDc = await setNumericByPaste(el, discount);
      log(`[FILL_RUN ${fillRunId}] LẦN NHẬP 1: kết thúc setNumericByPaste; thao tác=${okDc}`);
      await sleep(700);
      el = findDiscountInput();
      let actual = el ? readNumber(el.value) : NaN;
      log(`[FILL_RUN ${fillRunId}] XÁC MINH SAU LẦN 1: mong muốn=${discount}, thực tế=${actual}, input="${el?.value ?? "(null)"}"`);

      if (actual !== Number(discount) && el) {
        log(`[FILL_RUN ${fillRunId}] ĐIỀU KIỆN RETRY ĐÚNG: actual ${actual} !== expected ${Number(discount)}; chuẩn bị nhập chiết khấu lần 2.`);
        log(`[FILL_RUN ${fillRunId}] LẦN NHẬP 2: bắt đầu setNumericByPaste; giá trị trước nhập="${el.value}"`);
        okDc = await setNumericByPaste(el, discount);
        log(`[FILL_RUN ${fillRunId}] LẦN NHẬP 2: kết thúc setNumericByPaste; thao tác=${okDc}`);
        await sleep(900);
        el = findDiscountInput();
        actual = el ? readNumber(el.value) : NaN;
        log(`[FILL_RUN ${fillRunId}] XÁC MINH SAU LẦN 2: mong muốn=${discount}, thực tế=${actual}, input="${el?.value ?? "(null)"}"`);
      } else {
        log(`[FILL_RUN ${fillRunId}] KHÔNG RETRY: giá trị sau lần 1 đã đúng hoặc input không còn tồn tại.`);
      }

      const verified = actual === Number(discount);
      log(`[FILL_RUN ${fillRunId}] KẾT QUẢ CHIẾT KHẤU: mong muốn=${discount}, thực tế=${actual}, thao tác cuối=${okDc}, xác minh cuối=${verified}`);
      if (verified) done.push("chiết khấu");
      else log(`[FILL_RUN ${fillRunId}] CẢNH BÁO: ô Chiết khấu không giữ được giá trị mong muốn; cần kiểm tra form trước khi lưu.`);
    }
  } else {
    log(`[FILL_RUN ${fillRunId}] Chiết khấu bằng 0 hoặc không có dữ liệu; bỏ qua nhập chiết khấu.`);
  }
  log(`[FILL_RUN ${fillRunId}] KẾT THÚC khối xử lý chiết khấu; chuẩn bị out-focus ô chiết khấu.`);

  // Nhanh.vn chỉ bắt đầu tải/cập nhật hãng vận chuyển sau khi ô Chiết khấu mất focus.
  // Phát change + blur/focusout trước, rồi mới chờ đúng 2 giây cho API/render.
  if (discount > 0) {
    const discountInputToBlur = findDiscountInput();
    if (discountInputToBlur) {
      discountInputToBlur.dispatchEvent(new Event("change", { bubbles: true }));
      discountInputToBlur.blur();
      discountInputToBlur.dispatchEvent(new FocusEvent("focusout", {
        bubbles: true,
        relatedTarget: null
      }));
      log(`[FILL_RUN ${fillRunId}] Đã out-focus ô Chiết khấu; value="${discountInputToBlur.value}".`);
    } else {
      log(`[FILL_RUN ${fillRunId}] Không tìm thấy ô Chiết khấu để out-focus; tiếp tục chờ form cập nhật.`);
    }
  }
  log("Chờ 2 giây SAU KHI out-focus ô Chiết khấu để Nhanh.vn tải hãng vận chuyển...");
  await sleep(2000);

  // 3) Phí ship: CHỈ set sau khi hãng vận chuyển (carrier) đã load.
  if (data.shippingFee !== undefined && data.shippingFee !== null && data.shippingFee !== "") {
    const okFee = await setShippingFeeWithRetry(data.shippingFee);
    if (!okFee) {
      window.__dsOrderReadyToSave = false;
      throw new Error(`Không thể xác minh phí ship ${data.shippingFee} sau 3 lần nhập; đã chặn lưu đơn để tránh sai tổng tiền.`);
    }
    window.__dsShippingFeeExpected = Number(data.shippingFee);
    done.push("phí ship");
  }

  // Chờ thêm 4 giây sau khi nhập phí ship để mọi tính toán hoàn tất trước khi Lưu.
  log("Webhook: chờ 4 giây sau khi nhập phí ship trước khi tiếp tục/lưu đơn...");
  await sleep(4000);

  // Webhook lấy trạng thái từ cấu hình; mặc định "Mới" để kiểm thử an toàn.
  if (data.mode === "webhook" || data.mode === "webhook-precheck" || data.mode === "test") {
    const cfg = await chrome.storage.local.get({ autoOrderStatus: "Mới" });
    // Test thủ công luôn chọn "Mới", không bao giờ tự lưu.
    const requestedStatus = data.mode === "test" ? "Mới" : (cfg.autoOrderStatus === "Đã xác nhận" ? "Đã xác nhận" : "Mới");
    const okStatus = setOrderStatus(requestedStatus);
    log(`-> ${data.mode}: chọn trạng thái '${requestedStatus}' = ${okStatus}`);
    if (okStatus) done.push(`trạng thái ${requestedStatus}`);
    if (!okStatus) throw new Error(`${data.mode}: không chọn được trạng thái '${requestedStatus}'; không lưu đơn.`);

    const cfgSubmit = await chrome.storage.local.get({ autoSubmitOrder: false });
    if (data.mode === "test") {
      log("Manual test: đã điền form nhưng KHÔNG bấm Lưu.");
      done.push("test — chưa lưu");
    } else if (data.mode === "webhook-precheck") {
      log("Auto-save guard: form đã điền, chưa bấm Lưu; chờ background xác minh hội thoại.");
      done.push("chờ xác minh hội thoại — chưa lưu");
    } else if (cfgSubmit.autoSubmitOrder) {
      const saved = await clickSaveButton(45000);
      if (!saved) {
        log("Webhook: không bấm được nút Lưu; sẽ báo background tự đóng tab sau 15 giây.");
        return {
          filled: true,
          info: "Đã điền form nhưng không bấm được nút Lưu; tab sẽ tự đóng sau 15 giây.",
          reviewRequired: false,
          submitted: false,
          saveFailed: true
        };
      }
      done.push("lưu");
      // clickSaveButton đã chờ 3 giây sau khi click Lưu trước khi cho phép đóng tab.    } else {
      log("Webhook: chế độ kiểm thử — đã điền form nhưng KHÔNG bấm Lưu; giữ tab mở để kiểm tra.");
      done.push("chưa lưu (chế độ kiểm thử)");
    }
  } else {
    const okStatus = setOrderStatus("Đã xác nhận");
    log(`-> chọn trạng thái 'Đã xác nhận' = ${okStatus}`);
    if (okStatus) done.push("trạng thái");
  }

  log("KẾT: đã điền:", done.join(", "), productInfo);
  return {
    filled: done.length > 0 || productInfo !== "",
    info: "Đã điền: " + (done.join(", ") || "(trống)") + productInfo,
    reviewRequired: data.mode === "webhook" && !((await chrome.storage.local.get({ autoSubmitOrder: false })).autoSubmitOrder),
    submitted: data.mode === "webhook" && !!((await chrome.storage.local.get({ autoSubmitOrder: false })).autoSubmitOrder)
  };
}

// Tính chiết khấu theo giá chốt thực tế, kể cả khi khác giá catalog.
// totalCOD là tổng cuối đã gồm phí ship:
// chiết khấu = tổng tiền hàng theo giá chốt + phí ship - COD.
// Nếu giá trích từ đơn khác catalog, dùng overridePrice (giá sẽ được cập nhật trên dòng sản phẩm).

function computeDiscount(data) {
  const productsTotal = (data.products || []).reduce((s, p) => {
    // overridePrice là giá chốt cần ghi đè lên catalog khi hai giá khác nhau.
    const price = Number(p.overridePrice) > 0
      ? Number(p.overridePrice)
      : (Number(p.price) || 0);
    const qty = Number(p.quantity) || 1;
    return s + price * qty;
  }, 0);

  const ship = Number(data.shippingFee) || 0;
  const cod = Number(data.totalCOD) || 0;

  // totalCOD trong khối xác nhận là tổng cuối đã gồm phí ship:
  // chiết khấu = tổng hàng theo giá chốt + phí ship - COD.
  if (productsTotal > 0 && cod > 0) {
    const dc = productsTotal + ship - cod;
    return dc > 0 ? dc : 0;
  }

  // Dự phòng khi thiếu tổng hàng hoặc COD.
  const parsed = Number(data.discount) || 0;
  return parsed > 0 ? parsed : 0;
}

// Ô "Chiết khấu" - placeholder "Chiết khấu".
function findDiscountInput() {
  const el = document.querySelector("app-payment-crm-component input[placeholder='Chiết khấu']");
  if (el) return el;
  return findByPlaceholder("Chiết khấu");
}

// Đơn vị chiết khấu luôn dùng tiền mặt ($), không dùng phần trăm (%).
// Chỉ tác động dropdown có đúng hai option cash/percent trong khu vực thanh toán.
function ensureDiscountUnitCash() {
  const discountInput = findDiscountInput();
  const paymentComponent = discountInput?.closest("app-payment-crm-component")
    || document.querySelector("app-payment-crm-component");
  const candidates = Array.from(
    (paymentComponent || document).querySelectorAll("select")
  );
  const unitSelect = candidates.find((select) => {
    const values = Array.from(select.options || []).map((option) => option.value);
    return values.includes("cash") && values.includes("percent");
  });

  if (!unitSelect) {
    log("Không tìm thấy dropdown đơn vị chiết khấu ($/%).");
    return false;
  }

  if (unitSelect.value === "cash") {
    log("Đơn vị chiết khấu đã là $, giữ nguyên.");
    return true;
  }

  const cashOption = Array.from(unitSelect.options || []).find((option) => option.value === "cash");
  if (!cashOption) {
    log("Dropdown đơn vị chiết khấu không có option cash.");
    return false;
  }

  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  if (setter) setter.call(unitSelect, "cash");
  else unitSelect.value = "cash";
  unitSelect.dispatchEvent(new Event("input", { bubbles: true }));
  unitSelect.dispatchEvent(new Event("change", { bubbles: true }));
  log("Đã đổi đơn vị chiết khấu từ % sang $.");
  return unitSelect.value === "cash";
}

// Chọn mã khuyến mại HVC khớp với tên (hoặc một phần tên) cấu hình.
async function selectPromoCode(promoName) {
  const trigger = findPromoTrigger();
  if (!trigger) { log("selectPromoCode: không thấy ô 'Mã khuyến mại'."); return false; }
  log("selectPromoCode: click mở dropdown mã KM...");

  // Click mở dropdown (ô fakeInput readonly).
  simulateClick(trigger);
  await sleep(500);

  // Chờ dropdown + danh sách mã xuất hiện (gọi API, virtual scroll).
  const start = Date.now();
  while (Date.now() - start < 5000) {
    if (document.querySelector(".dropOptions.promotionalCode, .dropOptions")) break;
    await sleep(250);
  }
  await sleep(1200);

  // Gõ vào ô tìm trong dropdown để lọc còn ĐÚNG 1 mã (để select-all chọn đúng).
  const searchInput = document.querySelector(".dropOptions.promotionalCode input.handelQuery, .dropOptions input.handelQuery");
  if (searchInput) {
    // Thử lần lượt các khóa từ ĐẶC TRƯNG NHẤT -> chung, dừng khi còn 1 kết quả.
    const keys = buildPromoQueries(promoName);
    for (const key of keys) {
      log(`selectPromoCode: gõ lọc "${key}"`);
      searchInput.focus();
      setNativeValue(searchInput, "");
      await sleep(200);
      setNativeValue(searchInput, key);
      searchInput.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "a" }));
      await sleep(1200);
      const n = getPromoItems().length;
      log(`-> còn ${n} mã sau lọc "${key}"`);
      if (n === 1) break;        // lọc chính xác về 1 mã -> dừng
      if (n >= 1 && key === keys[keys.length - 1]) break;
    }
  }

  let items = getPromoItems();
  log(`selectPromoCode: ${items.length} mã KM hiển thị`, items.slice(0, 8).map((i) => promoItemName(i)));
  if (!items.length) { log("selectPromoCode: chưa có mã KM nào."); return false; }

  // Sau khi gõ lọc, danh sách đã rút gọn -> ưu tiên khớp chính xác;
  // nếu không có khớp rõ thì CHỌN MỤC ĐẦU TIÊN (first) vì đã lọc đúng.
  const target = normalize(promoName);
  const tWords = target.split(" ").filter(Boolean);
  let best = null, bestScore = -1;
  for (const it of items) {
    const nameText = normalize(promoItemName(it));
    let score = 0;
    for (const w of tWords) if (w.length >= 2 && nameText.includes(w)) score++;
    if (nameText === target) score += 50;
    else if (nameText.includes(target)) score += 20;
    if (score > bestScore) { bestScore = score; best = it; }
  }

  // Nếu không khớp đủ mạnh -> lấy mục đầu tiên của danh sách đã lọc.
  if (!best || bestScore < 1) {
    best = items[0];
    log(`selectPromoCode: không khớp rõ -> chọn mục ĐẦU TIÊN "${promoItemName(best)}".`);
  } else {
    log(`selectPromoCode: khớp "${promoItemName(best)}" (score ${bestScore}).`);
  }

  // 'best' là .item. Trạng thái chọn = icon 'ph-check-square' / span.checked.
  if (isPromoChecked(best)) {
    log("selectPromoCode: mã đã được chọn sẵn.");
  } else {
    const itemEl = best.classList.contains("item") ? best : (best.closest(".item") || best);
    // Thử lần lượt NHIỀU cách, log trạng thái sau mỗi cách để biết cái nào ăn.
    const ticked = await tryTickPromo(itemEl);
    log(`selectPromoCode: tick sau khi thử các cách = ${ticked}`);
  }

  const ok = getPromoItems().length ? isPromoChecked(getPromoItems()[0]) : false;
  log(`selectPromoCode: trước khi đóng, tick = ${ok}`);

  // Đóng dropdown bằng CLICK THẬT ra vùng trống (để component ÁP DỤNG mã).
  // Click vào một điểm trống phía trên dropdown (ví dụ vùng tiêu đề "Vận chuyển").
  await realClickOutside();
  await sleep(700);

  log(`selectPromoCode: KẾT chọn = ${ok}`);
  return ok;
}

// Tick 1 mục mã KM bằng CLICK THẬT (chrome.debugger) vì synthetic click không ăn.
async function tryTickPromo(itemEl) {
  // Click thật vào .d-opt-left (vùng chứa icon + tên) - nơi người dùng bấm.
  const optLeft = itemEl.querySelector(".d-opt-left") || itemEl;
  log("tryTickPromo: dùng CLICK THẬT (debugger) vào .d-opt-left.");
  const clicked = await realClick(optLeft);
  await sleep(600);
  if (isPromoChecked(itemEl)) { log("tryTickPromo: ✅ đã tick (click thật)."); return true; }

  // Thử click thật vào icon nếu .d-opt-left chưa ăn.
  const icon = itemEl.querySelector("i.icon-check-d-select");
  if (icon) {
    log("tryTickPromo: thử CLICK THẬT vào icon.");
    await realClick(icon);
    await sleep(600);
    if (isPromoChecked(itemEl)) { log("tryTickPromo: ✅ đã tick (icon)."); return true; }
  }

  log(`tryTickPromo: ❌ vẫn chưa tick (clicked=${clicked}).`);
  return false;
}

// Đóng dropdown mã KM mà KHÔNG bấm nhầm vào mã (gây bỏ tick).
// Ưu tiên: nhấn Escape. Nếu chưa đóng -> click thật vào điểm XA dropdown.
async function realClickOutside() {
  // 1) Nhấn Escape trên ô tìm trong dropdown (đóng không cần click vào trang).
  const si = document.querySelector(".dropOptions.promotionalCode input.handelQuery, .dropOptions input.handelQuery");
  if (si) {
    log("realClickOutside: nhấn Escape để đóng dropdown.");
    si.focus();
    pressKey(si, "Escape", 27);
    si.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape", keyCode: 27 }));
    await sleep(500);
  }
  if (!document.querySelector(".dropOptions.promotionalCode, .dropOptions")) {
    log("realClickOutside: dropdown đã đóng bằng Escape.");
    return true;
  }

  // 2) Chưa đóng -> click thật vào điểm XA dropdown (tiêu đề "Khách hàng" ở trên cùng).
  const anchor = Array.from(document.querySelectorAll("app-customer-crm-component .tab-header h6, app-customer-crm-component .card-header, h6"))
    .find((el) => el.offsetParent !== null && /khách hàng/i.test(textOf(el)));
  if (anchor) {
    log(`realClickOutside: click thật vào "${textOf(anchor)}" (xa dropdown).`);
    await realClick(anchor);
    return true;
  }

  // 3) Dự phòng: click góc trên cùng bên trái iframe (chắc chắn xa dropdown mã KM).
  log("realClickOutside: click tọa độ góc trên.");
  await chrome.runtime.sendMessage({ type: "DEBUGGER_CLICK", x: 30, y: 30 });
  return true;
}

// Click THẬT qua chrome.debugger (isTrusted). Gửi tọa độ TRONG IFRAME;
// background cộng offset iframe (lấy từ frame top) vì iframe cross-origin.
async function realClick(el) {
  el.scrollIntoView({ block: "center", inline: "center" });
  await sleep(250);
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  log(`realClick: tọa độ trong-iframe (${Math.round(x)}, ${Math.round(y)})`);
  const res = await chrome.runtime.sendMessage({ type: "DEBUGGER_CLICK", x, y });
  return !!(res && res.ok);
}

// Click đầy đủ với tọa độ tâm phần tử (một số CDK component cần pointer thật).
function fullPointerClick(el) {
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const base = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 };
  try { el.dispatchEvent(new PointerEvent("pointerover", base)); } catch (_) {}
  try { el.dispatchEvent(new PointerEvent("pointerenter", base)); } catch (_) {}
  el.dispatchEvent(new MouseEvent("mouseover", base));
  el.dispatchEvent(new MouseEvent("mousemove", base));
  try { el.dispatchEvent(new PointerEvent("pointerdown", base)); } catch (_) {}
  el.dispatchEvent(new MouseEvent("mousedown", base));
  try { el.dispatchEvent(new PointerEvent("pointerup", base)); } catch (_) {}
  el.dispatchEvent(new MouseEvent("mouseup", base));
  el.dispatchEvent(new MouseEvent("click", base));
  if (typeof el.click === "function") el.click();
}

// Tên mã trong 1 item = <p class="fw-semibold"> (dòng đầu), KHÔNG lấy dòng mô tả.
function promoItemName(item) {
  const p = item.querySelector("p.fw-semibold, p.mb-0.fw-semibold");
  return p ? textOf(p) : textOf(item);
}

// Item đã được tick chưa? Dấu hiệu: .item có class .active, hoặc icon đổi
// từ 'ph-square' sang 'ph-check-square'/'ph-fill'.
// Trạng thái CHỌN THẬT:
//  - icon đổi 'ph-square' -> 'ph-check-square' (kèm 'ph-fill'), HOẶC
//  - <span class="checked"> xuất hiện.
// (class .active trên .item chỉ là highlight, KHÔNG phải chọn.)
function isPromoChecked(item) {
  if (!item) return false;
  const itemEl = item.classList.contains("item") ? item : (item.closest(".item") || item);
  const icon = itemEl.querySelector("i.icon-check-d-select");
  if (icon && /ph-check-square|ph-fill/.test(icon.className || "")) return true;
  if (itemEl.querySelector("span.checked")) return true;
  return false;
}

function findPromoItemByName(promoName) {
  const items = getPromoItems();
  const target = normalize(promoName);
  let best = null, bestScore = -1;
  for (const it of items) {
    const n = normalize(promoItemName(it));
    let score = 0;
    if (n === target) score = 100;
    else if (n.includes(target)) score = 50;
    else for (const w of target.split(" ")) if (w.length >= 2 && n.includes(w)) score++;
    if (score > bestScore) { bestScore = score; best = it; }
  }
  return bestScore >= 1 ? best : null;
}

// Tạo các khóa lọc mã KM từ đặc trưng nhất -> chung.
// VD "VOCMKT257_Oct_Multi 3PLsPromoted_10%" ->
//    ["3PLsPromoted_10%", "Multi 3PLsPromoted_10%", "Oct_Multi 3PLsPromoted_10%", full]
function buildPromoQueries(name) {
  const full = (name || "").trim();
  const noPrefix = full.replace(/^VOCMKT\d*_?/i, "").trim();        // "Oct_Multi 3PLsPromoted_10%"
  const afterOct = noPrefix.replace(/^Oct_?/i, "").trim();          // "Multi 3PLsPromoted_10%"
  // Lấy cụm cuối sau khoảng trắng (chứa phần % đặc trưng).
  const lastChunk = afterOct.split(/\s+/).slice(-1)[0] || afterOct; // "3PLsPromoted_10%"
  return [...new Set([lastChunk, afterOct, noPrefix, full])].filter((s) => s && s.length >= 2);
}

function findPromoTrigger() {
  // Tìm .fakeDSelect có label "Mã khuyến mại" -> lấy input.fakeInput bên trong.
  const labels = Array.from(document.querySelectorAll("label"));
  for (const lb of labels) {
    if (/^\s*mã khuyến mại\s*$/i.test(textOf(lb))) {
      const wrap = lb.closest(".fakeDSelect");
      if (wrap) {
        const input = wrap.querySelector("input.fakeInput") || wrap.querySelector("input");
        if (input) return input;
      }
    }
  }
  // Dự phòng: quét mọi fakeDSelect, chọn cái có label chứa "Mã khuyến mại".
  const fakes = Array.from(document.querySelectorAll(".fakeDSelect"));
  for (const f of fakes) {
    const lb = f.querySelector("label");
    if (lb && /mã khuyến mại/i.test(textOf(lb))) {
      const input = f.querySelector("input.fakeInput") || f.querySelector("input");
      if (input) return input;
    }
  }
  return null;
}

// Lấy các mục mã KM (.item) trong dropdown virtual-scroll.
function getPromoItems() {
  const box = document.querySelector(".dropOptions.promotionalCode, .dropOptions");
  if (!box) return [];
  const items = Array.from(box.querySelectorAll(".item"))
    .filter((el) => el.offsetParent !== null && promoItemName(el).length > 2);
  return items;
}

// Chọn trạng thái đơn hàng trong <select> (ví dụ "Đã xác nhận").
function setOrderStatus(statusText) {
  const selects = Array.from(document.querySelectorAll("select.form-select, select.form-control"));
  for (const sel of selects) {
    const opts = Array.from(sel.options || []);
    // Chỉ xét select có option "Trạng thái đơn hàng" hoặc chứa các trạng thái đã biết.
    const isStatusSelect = opts.some((o) => /trạng thái đơn hàng/i.test(o.textContent))
      || opts.some((o) => /đã xác nhận|chờ xác nhận/i.test(o.textContent));
    if (!isStatusSelect) continue;

    const match = opts.find((o) => normalize(o.textContent) === normalize(statusText))
      || opts.find((o) => normalize(o.textContent).includes(normalize(statusText)));
    if (match) {
      sel.value = match.value;
      sel.dispatchEvent(new Event("input", { bubbles: true }));
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      log(`setOrderStatus: chọn "${textOf(match)}" (value=${match.value}).`);
      return true;
    }
  }
  log("setOrderStatus: không tìm thấy select trạng thái hoặc option khớp.");
  return false;
}

// Sau khi nhập chiết khấu, Nhanh.vn có thể tải/render lại toàn bộ bảng hãng vận chuyển.
// Không chỉ dựa vào logo (logo cũ có thể còn trong DOM); chờ danh sách radio,
// label và cước phí xuất hiện đầy đủ rồi giữ nguyên liên tục một khoảng thời gian.
async function waitForCarrier(timeout = 20000, stableMs = 1800) {
  const started = Date.now();
  let lastSignature = "";
  let stableSince = 0;

  while (Date.now() - started < timeout) {
    const radios = Array.from(document.querySelectorAll('input[type="radio"][name="carrierFee1"]'))
      .filter((radio) => radio.getClientRects().length > 0);
    const entries = radios.map((radio) => {
      const label = radio.id
        ? document.querySelector(`label[for="${CSS.escape(radio.id)}"]`)
        : radio.closest("tr")?.querySelector("label");
      const row = radio.closest("tr");
      const feeText = textOf(row?.querySelector("td:last-child"));
      return { labelText: textOf(label), feeText, connected: radio.isConnected };
    });

    const complete = entries.length > 0
      && entries.every((entry) => entry.connected && entry.labelText && entry.feeText);
    if (complete) {
      // Không đưa radio.id vào signature vì Angular có thể tạo lại ID khi render.
      const signature = entries
        .map((entry) => `${normalize(entry.labelText)}|${normalize(entry.feeText)}`)
        .join("||");
      if (signature === lastSignature) {
        if (!stableSince) stableSince = Date.now();
        if (Date.now() - stableSince >= stableMs) {
          log(`Bảng hãng vận chuyển đã load ổn định: ${entries.length} lựa chọn, giữ nguyên ${stableMs}ms.`);
          return true;
        }
      } else {
        lastSignature = signature;
        stableSince = 0;
      }
    } else {
      lastSignature = "";
      stableSince = 0;
    }
    await sleep(300);
  }

  const count = document.querySelectorAll('input[type="radio"][name="carrierFee1"]').length;
  log(`Hết thời gian chờ bảng hãng vận chuyển load ổn định; số radio hiện có=${count}.`);
  return false;
}

// Tìm lại radio + label theo nội dung ở mỗi lần thao tác.
// Không lưu ID/DOM node qua các lần render vì Nhanh.vn có thể thay toàn bộ bảng.
async function selectPreferredCarrier(options = {}) {
  const cfg = await chrome.storage.local.get({ preferredCarrier: "" });
  const preferred = String(cfg.preferredCarrier || "").trim();
  if (!preferred) {
    log("Ưu tiên HVC: chưa cấu hình; giữ lựa chọn mặc định của Nhanh.vn.");
    return true;
  }

  const wanted = normalize(preferred);
  // Theo dõi riêng trạng thái áp dụng HVC ưu tiên để lần kiểm tra sau
  // không vô tình chờ thêm 10 giây nếu cấu hình không xuất hiện.
  window.__dsPreferredCarrierApplied = false;
  const getLiveMatches = () => {
    const radios = Array.from(document.querySelectorAll('input[type="radio"][name="carrierFee1"]'));
    const candidates = radios.map((radio) => {
      const cell = radio.closest("td");
      const row = radio.closest("tr");
      // Tên hãng/dịch vụ SPX nằm trong cùng ô <td>; dùng chính ô này
      // làm vùng nhận click vì click label/radio không kích hoạt handler của Nhanh.vn.
      const label = (radio.id
        ? document.querySelector(`label[for="${CSS.escape(radio.id)}"]`)
        : null) || cell?.querySelector("label") || row?.querySelector("label");
      const labelText = textOf(label);
      const cellText = textOf(cell);
      const rowText = textOf(row);
      const searchableText = [labelText, cellText, rowText].filter(Boolean).join(" ");
      return {
        radio, cell, label: label || cell || radio,
        text: labelText || cellText || rowText,
        normalized: normalize(searchableText), cellText, rowText
      };
    }).filter((item) => item.normalized);

    const exact = candidates.filter((item) => item.normalized === wanted);
    return exact.length ? exact : candidates.filter((item) => item.normalized.includes(wanted));
  };

  // Lần chọn đầu: poll tối đa 10 giây và click ngay khi cấu hình xuất hiện.
  // Lần xác minh sau cập nhật phí: không được bỏ qua nếu hãng đã chọn biến mất.
  const allowMissingSkip = options.allowMissingSkip !== false;
  const waitTimeout = allowMissingSkip ? 10000 : 1500;
  const waitStarted = Date.now();
  let matches = getLiveMatches();
  while (matches.length !== 1 && Date.now() - waitStarted < waitTimeout) {
    await sleep(250);
    matches = getLiveMatches();
  }
  if (matches.length !== 1) {
    if (allowMissingSkip) {
      log(`Ưu tiên HVC: không thấy duy nhất hãng "${preferred}" sau 10 giây; bỏ qua chọn HVC ưu tiên, giữ lựa chọn hiện tại của Nhanh.vn.`);
      return true;
    }
    log(`Ưu tiên HVC: hãng "${preferred}" không còn xuất hiện khi xác minh lại sau cập nhật phí.`);
    return false;
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    if (matches.length !== 1) {
      const liveOptions = Array.from(document.querySelectorAll('input[type="radio"][name="carrierFee1"]')).map((radio) => {
        const row = radio.closest("tr");
        const label = (radio.id
          ? document.querySelector(`label[for="${CSS.escape(radio.id)}"]`)
          : null) || row?.querySelector("label");
        return {
          checked: !!radio.checked,
          value: String(radio.value || ""),
          id: String(radio.id || ""),
          label: textOf(label),
          cell: textOf(radio.closest("td")),
          cellHTML: radio.closest("td")?.outerHTML?.slice(0, 1200) || "",
          row: textOf(row),
          rowHTML: row?.outerHTML?.slice(0, 1200) || ""
        };
      });
      log(`Ưu tiên HVC: lần ${attempt}/3, cấu hình "${preferred}" có ${matches.length === 0 ? "0 mục khớp" : matches.length + " mục khớp"}; snapshot radio hiện tại:`, liveOptions);
      if (attempt < 3) await sleep(500);
      continue;
    }

    const match = matches[0];
    if (match.radio.checked) {
      window.__dsPreferredCarrierApplied = true;
      log(`Ưu tiên HVC: radio hiện tại đã checked "${match.text}".`);
      return true;
    }

    // Cách ưu tiên: click trực tiếp ô <td> chứa hãng vận chuyển.
    log(`Ưu tiên HVC: thử cách mới — click vào ô <td> chứa "${match.text}" lần ${attempt}/3 theo cấu hình "${preferred}".`);
    const cellClicked = await realClick(match.cell || match.label || match.radio);
    if (!cellClicked) {
      log("Ưu tiên HVC: debugger không xác nhận click <td>; sẽ thử cách click cũ.");
    }

    // Chờ Nhanh.vn cập nhật trạng thái radio sau click <td>.
    await sleep(500);
    await waitForCarrier(10000, 900);
    let verifiedMatches = getLiveMatches();
    if (verifiedMatches.length === 1 && verifiedMatches[0].radio.checked) {
      window.__dsPreferredCarrierApplied = true;
      log(`Ưu tiên HVC: click <td> thành công, đã xác minh radio "${verifiedMatches[0].text}".`);
      return true;
    }

    // Fallback tương thích form/phiên bản Nhanh.vn cũ: click label liên kết radio.
    // Lấy lại DOM mới vì bảng có thể đã được Angular render lại sau lần click đầu.
    log("Ưu tiên HVC: click <td> chưa chọn được; fallback cách cũ — click label/radio.");
    const fallbackMatches = getLiveMatches();
    if (fallbackMatches.length === 1) {
      const fallback = fallbackMatches[0];
      const fallbackTarget = fallback.label || fallback.radio;
      const fallbackClicked = await realClick(fallbackTarget);
      log(`Ưu tiên HVC: fallback click ${fallback.label ? "label" : "radio"} ${fallbackClicked ? "đã gửi" : "không gửi được"}.`);
      await sleep(500);
      await waitForCarrier(10000, 900);
      verifiedMatches = getLiveMatches();
      if (verifiedMatches.length === 1 && verifiedMatches[0].radio.checked) {
        window.__dsPreferredCarrierApplied = true;
        log(`Ưu tiên HVC: fallback cách cũ thành công, đã xác minh radio "${verifiedMatches[0].text}".`);
        return true;
      }
    } else {
      log(`Ưu tiên HVC: sau click <td>, DOM thay đổi; fallback tìm thấy ${fallbackMatches.length} mục khớp, không click mù.`);
    }

    const afterRenderOptions = Array.from(document.querySelectorAll('input[type="radio"][name="carrierFee1"]')).map((radio) => {
      const row = radio.closest("tr");
      const label = (radio.id
        ? document.querySelector(`label[for="${CSS.escape(radio.id)}"]`)
        : null) || row?.querySelector("label");
      return {
        checked: !!radio.checked,
        value: String(radio.value || ""),
        id: String(radio.id || ""),
        label: textOf(label),
        row: textOf(row),
        rowHTML: row?.outerHTML?.slice(0, 1200) || ""
      };
    });
    log(`Ưu tiên HVC: sau render, radio "${match.text}" chưa checked/không còn khớp; snapshot danh sách mới:`, afterRenderOptions);
  }

  log(`Ưu tiên HVC: thấy hãng "${preferred}" nhưng không xác minh được sau 3 lần click; không tiếp tục với lựa chọn không rõ ràng.`);
  return false;
}

// Chờ input phí ship có giá trị và giữ nguyên liên tục; logo carrier đơn thuần chưa đủ.
async function waitForShippingFeeStable(timeout = 12000, stableMs = 1800) {
  const started = Date.now();
  let lastValue = null;
  let stableSince = 0;
  while (Date.now() - started < timeout) {
    const input = findShippingFeeInput();
    const value = input ? String(input.value || "").trim() : "";
    if (input && value !== "") {
      if (value === lastValue) {
        if (!stableSince) stableSince = Date.now();
        if (Date.now() - stableSince >= stableMs) {
          log(`Phí ship mặc định ổn định ${stableMs}ms: "${value}".`);
          return true;
        }
      } else {
        lastValue = value;
        stableSince = 0;
      }
    } else {
      lastValue = null;
      stableSince = 0;
    }
    await sleep(300);
  }
  log("Hết thời gian chờ phí ship ổn định.", {
    value: findShippingFeeInput()?.value || "(trống)"
  });
  return false;
}

// Nhập phí ship tối đa 3 lần (lần đầu + 2 retry), xác minh sau mỗi lần.
async function setShippingFeeWithRetry(target) {
  const expected = Number(target);
  if (!Number.isFinite(expected) || expected < 0) {
    log("CHẶN LƯU ĐƠN: phí ship không phải số hợp lệ.", target);
    return false;
  }

  log("Sau khi nhập chiết khấu: chờ Nhanh.vn tải lại bảng hãng vận chuyển (radio, tên dịch vụ, cước phí) và ổn định...");
  const carrierReady = await waitForCarrier(20000, 1800);
  if (!carrierReady) {
    log("CHẶN LƯU ĐƠN: không xác nhận được hãng vận chuyển.");
    return false;
  }
  // Chờ phí mặc định tải xong trước, sau đó mới chọn HVC ưu tiên.
  // Việc chọn HVC có thể kích hoạt API/render lại danh sách và phí vận chuyển.
  if (!(await waitForShippingFeeStable())) {
    log("CHẶN LƯU ĐƠN: phí ship mặc định chưa ổn định.");
    return false;
  }
  // Không chờ thêm ở đây: khoảng chờ 2 giây đã được đặt ngay sau thao tác
  // out-focus ô Chiết khấu, là thời điểm Nhanh.vn bắt đầu cập nhật hãng vận chuyển.
  const preferredCarrierSelected = await selectPreferredCarrier();
  if (String((await chrome.storage.local.get({ preferredCarrier: "" })).preferredCarrier || "").trim()
      && !preferredCarrierSelected) {
    log("CHẶN LƯU ĐƠN: không xác minh được HVC ưu tiên đã được chọn; không tiếp tục nhập phí ship.");
    return false;
  }
  // Chờ Nhanh.vn hoàn tất cập nhật phí sau khi đổi HVC.
  if (!(await waitForShippingFeeStable(12000, 1800))) {
    log("CHẶN LƯU ĐƠN: phí ship sau khi chọn HVC chưa ổn định.");
    return false;
  }
  // Kiểm tra lại trạng thái radio sau khi API/render hoàn tất.
  if (window.__dsPreferredCarrierApplied) {
    const stillSelected = await selectPreferredCarrier({ allowMissingSkip: false });
    if (!stillSelected) {
      log("CHẶN LƯU ĐƠN: HVC ưu tiên đã áp dụng nhưng bị Nhanh.vn bỏ chọn sau khi cập nhật phí.");
      return false;
    }
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) {
      log(`Phí ship sai; chuẩn bị Retry ${attempt - 1}/2, chờ form ổn định lại...`);
      if (!(await waitForShippingFeeStable(10000, 1200))) break;
    }

    // Tìm lại input ở mỗi lần vì Nhanh.vn có thể render lại component.
    const input = findShippingFeeInput();
    if (!input) {
      log(`Retry phí ship ${attempt}/3: không tìm thấy input.`);
      continue;
    }

    log(`Nhập phí ship lần ${attempt}/3: mong muốn=${expected}, trước nhập="${input.value}".`);
    await setNumericByPaste(input, expected);
    await sleep(1200);

    let currentInput = findShippingFeeInput();
    let actual = currentInput ? readNumber(currentInput.value) : NaN;
    log(`Xác minh phí ship lần ${attempt}/3: mong muốn=${expected}, thực tế=${actual}.`);

    // Chờ event/API bất đồng bộ có cơ hội cập nhật lại input rồi xác minh lần nữa.
    await sleep(1800);
    currentInput = findShippingFeeInput();
    actual = currentInput ? readNumber(currentInput.value) : NaN;
    log(`Xác minh ổn định sau nhập lần ${attempt}/3: mong muốn=${expected}, thực tế=${actual}.`);
    if (actual === expected) return true;
  }

  log(`CHẶN LƯU ĐƠN: phí ship vẫn không đúng sau 3 lần nhập. Mong muốn=${expected}, thực tế=${findShippingFeeInput()?.value || "(không có input)"}.`);
  return false;
}

// Kiểm tra lại ngay tại thời điểm chuẩn bị click Lưu, phòng trường hợp API ghi đè muộn.
async function verifyShippingFeeBeforeSave() {
  const expected = Number(window.__dsShippingFeeExpected);
  if (!Number.isFinite(expected)) return true;
  await sleep(700);
  const input = findShippingFeeInput();
  const actual = input ? readNumber(input.value) : NaN;
  const valid = actual === expected;
  log(`VERIFY phí ship trước Lưu: mong muốn=${expected}, thực tế=${actual}, hợp lệ=${valid}.`);
  if (!valid) window.__dsOrderReadyToSave = false;
  return valid;
}

// Ô "Phí ship báo khách" - placeholder rỗng, text nằm trong <label>.
function findShippingFeeInput() {
  const labels = Array.from(document.querySelectorAll(".form-floating label, label"));
  for (const lb of labels) {
    if (/phí ship/i.test(textOf(lb))) {
      const wrap = lb.closest(".form-floating") || lb.parentElement;
      const input = wrap?.querySelector("input");
      if (input) return input;
    }
  }
  return findByPlaceholder("Phí ship báo khách", "Phí ship");
}

// Ô địa chỉ chi tiết (số nhà/đường) nằm trong app-location-autocomplete, placeholder "Địa chỉ".
function findAddressDetailInput() {
  const el = document.querySelector("app-location-autocomplete input");
  if (el) return el;
  return findByPlaceholder("Địa chỉ");
}

// Ô địa chỉ hành chính (Tỉnh/Huyện/Xã) trong app-location-danymic: gõ rồi chọn gợi ý.
// Khi template ghi "Địa chỉ: cũ", Nhanh.vn phải tự nạp địa chỉ từ hồ sơ khách.
// Nếu input vẫn là placeholder mặc định, thử đổi cấp địa chỉ để Nhanh.vn nạp lại dữ liệu.
function isGenericAddressRegionPlaceholder(input) {
  const placeholder = String(input?.getAttribute("placeholder") || "").trim();
  const value = String(input?.value || "").trim();
  const generic = (text) => /tỉnh\s*\/\s*thành phố/i.test(text)
    && /(quận\s*\/\s*huyện|phường\s*\/\s*xã)/i.test(text);
  return generic(placeholder) && !value;
}

async function reloadPreservedCustomerAddress() {
  let input = findAddressRegionInput();
  if (!input) {
    log('Địa chỉ cũ: KHÔNG tìm thấy input trong app-location-danymic; không thể kiểm tra trạng thái load.');
    return false;
  }

  log('Địa chỉ cũ: trạng thái input trước khi kích hoạt:', {
    placeholder: input.getAttribute("placeholder") || "",
    value: input.value || "",
    display: getRegionDisplayText(input),
    visible: input.getClientRects().length > 0
  });
  if (!isGenericAddressRegionPlaceholder(input)) {
    log(`Địa chỉ cũ đã được Nhanh.vn nạp: "${getRegionDisplayText(input)}"; giữ nguyên, không switch/tra cứu/ghi đè.`);
    return true;
  }

  // Nhanh.vn chỉ khởi tạo/hiển thị phần chọn địa chỉ và toggle cấp sau khi
  // người dùng tương tác với ô địa chỉ. Vì vậy phải click thật vào input trước,
  // không chỉ tìm checkbox trong DOM rồi click toggle ngay.
  log('Địa chỉ cũ: input vẫn placeholder -> focus và CLICK THẬT vào ô địa chỉ để kích hoạt component trước khi switch cấp.');
  try {
    input.scrollIntoView({ block: "center", inline: "center" });
    input.focus();
    await sleep(150);
    await realClick(input);
  } catch (e) {
    log('Địa chỉ cũ: lỗi khi click kích hoạt ô địa chỉ:', e?.message || String(e));
  }
  await sleep(900);

  // Click input có thể làm Angular render lại app-location-danymic; luôn lấy
  // lại node input và checkbox sau khi component đã được kích hoạt.
  input = findAddressRegionInput();
  log('Địa chỉ cũ: sau click input:', {
    inputFound: !!input,
    placeholder: input?.getAttribute("placeholder") || "",
    value: input?.value || "",
    display: getRegionDisplayText(input),
    suggestions: getRegionSuggestionItems().length
  });
  if (input && !isGenericAddressRegionPlaceholder(input)) {
    log(`Địa chỉ cũ đã được Nhanh.vn nạp sau khi click ô địa chỉ: "${getRegionDisplayText(input)}"; giữ nguyên.`);
    return true;
  }

  const toggle = findTwoLevelToggle();
  if (!toggle?.cb) {
    log('Địa chỉ cũ: sau khi click ô địa chỉ, vẫn không tìm thấy checkbox "Địa chỉ 2 cấp".', {
      addressComponent: !!document.querySelector("app-location-danymic"),
      checkboxes: Array.from(document.querySelectorAll("app-location-danymic input[type='checkbox'], app-location-danymic input.form-check-input"))
        .map(cb => ({ checked: !!cb.checked, className: cb.className, visible: cb.getClientRects().length > 0, parentText: textOf(cb.parentElement).slice(0, 160) })),
      componentText: textOf(document.querySelector("app-location-danymic")).slice(0, 500)
    });
    return false;
  }
  log('Địa chỉ cũ: tìm thấy checkbox switch sau khi click input:', {
    checked: !!toggle.cb.checked,
    className: toggle.cb.className,
    clickTarget: toggle.clickEl?.tagName || "",
    clickText: textOf(toggle.clickEl).slice(0, 100),
    source: toggle.source || ""
  });

  const originalMode = !!toggle.cb.checked;
  const alternateMode = !originalMode;
  log(`Địa chỉ cũ chưa load; thử chuyển từ chế độ ${originalMode ? "2 cấp" : "3 cấp"} sang ${alternateMode ? "2 cấp" : "3 cấp"} để Nhanh.vn nạp lại hồ sơ.`);

  const switched = await setTwoLevelAddress(alternateMode);
  if (switched) {
    log(`Đã chuyển sang chế độ ${alternateMode ? "2 cấp" : "3 cấp"}; chờ 3 giây để Nhanh.vn gọi API nạp lại địa chỉ hồ sơ...`);
    await sleep(3000);
    const refreshed = findAddressRegionInput();
    if (refreshed && !isGenericAddressRegionPlaceholder(refreshed)) {
      log(`Đã nạp được địa chỉ cũ sau khi chuyển sang ${alternateMode ? "2 cấp" : "3 cấp"}: "${getRegionDisplayText(refreshed)}". Giữ nguyên dữ liệu hồ sơ.`);
      return true;
    }
    log(`Sau 3 giây ở chế độ ${alternateMode ? "2 cấp" : "3 cấp"}, địa chỉ vẫn là placeholder mặc định.`);
  }

  log('Cấp thay thế chưa nạp được địa chỉ; khôi phục chế độ ban đầu và chờ API thêm 3 giây.');
  const restoredMode = await setTwoLevelAddress(originalMode);
  if (restoredMode) await sleep(3000);
  const restored = findAddressRegionInput();
  const loaded = !!restored && !isGenericAddressRegionPlaceholder(restored);
  log(loaded
    ? `Địa chỉ cũ đã nạp sau khi khôi phục chế độ ${originalMode ? "2 cấp" : "3 cấp"}: "${getRegionDisplayText(restored)}".`
    : 'Cả hai chế độ đều chưa hiển thị địa chỉ hồ sơ; tuyệt đối không tiếp tục lưu đơn thiếu địa chỉ.');
  return loaded;
}

function findAddressRegionInput() {
  return document.querySelector("app-location-danymic input");
}

function getRegionSuggestionItems() {
  const wrap = document.querySelector("app-location-danymic .box_displaySearch, app-location-danymic .autoComplete_wrapper");
  if (!wrap) return [];
  // Gợi ý địa giới = .item-location (bỏ group_header chứa toggle).
  const items = Array.from(wrap.querySelectorAll(".item-location"))
    .filter((el) => el.offsetParent !== null && textOf(el).length > 2);
  return items;
}

// Kiểm tra Vpage đã chọn đủ cấp phường khi đang tìm theo địa chỉ 3 cấp chưa.
// Một số kết quả có vẻ được chọn thành công nhưng placeholder chỉ hiện "Quận X, Tỉnh Y".
function getRegionDisplayText(input) {
  if (!input) return "";
  const placeholder = (input.getAttribute("placeholder") || "").trim();
  // Vpage thường hiển thị địa giới đã chọn trong placeholder, còn value có thể rỗng.
  if (placeholder.includes(",")) return placeholder;
  return (input.value || placeholder).trim();
}

// Danh sách tỉnh/thành dùng để phân biệt đúng địa chỉ 2 cấp sau 01/07/2025
// với tên thành phố/quận cũ (ví dụ Thủ Đức không phải tỉnh/thành).
function normalizeProvinceKey(value) {
  let key = String(value || "")
    .toLowerCase()
    .replace(/đ/g, "d")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[.,]/g, " ")
    .replace(/[–—]/g, "-")
    .replace(/^(tinh|thanh pho|tp\.?)[ \t]+/i, "")
    .replace(/\s+/g, " ")
    .trim();

  // Alias tỉnh/thành chuẩn hóa về cùng khóa masterdata Nhanh.vn.
  const aliases = {
    "thua thien hue": "hue",
    "hue": "hue",
    "hcm": "ho chi minh",
    "tphcm": "ho chi minh",
    "sai gon": "ho chi minh",
    "ho chi minh": "ho chi minh",
    "hn": "ha noi",
    "ha noi": "ha noi",
    "dn": "da nang",
    "da nang": "da nang"
  };
  return aliases[key] || key;
}

const PRE_MERGER_PROVINCES = [
  "An Giang", "Bà Rịa - Vũng Tàu", "Bắc Giang", "Bắc Kạn", "Bạc Liêu",
  "Bắc Ninh", "Bến Tre", "Bình Định", "Bình Dương", "Bình Phước",
  "Bình Thuận", "Cà Mau", "Cần Thơ", "Cao Bằng", "Đà Nẵng", "Đắk Lắk",
  "Đắk Nông", "Điện Biên", "Đồng Nai", "Đồng Tháp", "Gia Lai", "Hà Giang",
  "Hà Nam", "Hà Nội", "Hà Tĩnh", "Hải Dương", "Hải Phòng", "Hậu Giang",
  "Hòa Bình", "Hưng Yên", "Khánh Hòa", "Kiên Giang", "Kon Tum", "Lai Châu",
  "Lạng Sơn", "Lào Cai", "Lâm Đồng", "Long An", "Nam Định", "Nghệ An",
  "Ninh Bình", "Ninh Thuận", "Phú Thọ", "Phú Yên", "Quảng Bình",
  "Quảng Nam", "Quảng Ngãi", "Quảng Ninh", "Quảng Trị", "Sóc Trăng",
  "Sơn La", "Tây Ninh", "Thái Bình", "Thái Nguyên", "Thanh Hóa",
  "Thừa Thiên Huế", "Tiền Giang", "TP. Hồ Chí Minh", "Trà Vinh",
  "Tuyên Quang", "Vĩnh Long", "Vĩnh Phúc", "Yên Bái"
].map(normalizeProvinceKey);

const POST_MERGER_PROVINCES = [
  "An Giang", "Bắc Ninh", "Cà Mau", "Cao Bằng", "Cần Thơ", "Đà Nẵng",
  "Đắk Lắk", "Điện Biên", "Đồng Nai", "Đồng Tháp", "Gia Lai", "Hà Nội",
  "Hà Tĩnh", "Hải Phòng", "Hồ Chí Minh", "Huế", "Hưng Yên", "Khánh Hòa",
  "Lai Châu", "Lâm Đồng", "Lạng Sơn", "Lào Cai", "Nghệ An", "Ninh Bình",
  "Phú Thọ", "Quảng Ngãi", "Quảng Ninh", "Quảng Trị", "Sơn La", "Tây Ninh",
  "Thái Nguyên", "Thanh Hóa", "Tuyên Quang", "Vĩnh Long"
].map(normalizeProvinceKey);

function isKnownPreMergerProvince(value) {
  return PRE_MERGER_PROVINCES.includes(normalizeProvinceKey(value));
}

function isKnownPostMergerProvince(value) {
  return POST_MERGER_PROVINCES.includes(normalizeProvinceKey(value));
}

// Xác minh theo số cấp và tỉnh/thành hợp lệ, không dựa vào trạng thái toggle UI.
function hasExpectedRegionLevel(input, expectedRegion) {
  const display = getRegionDisplayText(input);
  if (!display) return false;
  const displayParts = display.split(/[,，]/).map(s => s.trim()).filter(Boolean);
  const expectedParts = String(expectedRegion || "").split(/[,，]/).map(s => s.trim()).filter(Boolean);
  let valid = expectedParts.length >= 2 && displayParts.length === expectedParts.length;

  if (valid && expectedParts.length === 2) {
    valid = isKnownPostMergerProvince(expectedParts[1])
      && isKnownPostMergerProvince(displayParts[1])
      && sameProvinceName(expectedParts[1], displayParts[1]);
  } else if (valid && expectedParts.length === 3) {
    valid = isKnownPreMergerProvince(expectedParts[2])
      && isKnownPreMergerProvince(displayParts[2])
      && sameProvinceName(expectedParts[2], displayParts[2]);
  }

  if (!valid) {
    log(`Placeholder địa giới chưa đúng cấu trúc/tỉnh thành: hiển thị="${display}", địa chỉ yêu cầu="${expectedRegion}", số cấp yêu cầu=${expectedParts.length}, số cấp thực tế=${displayParts.length}.`);
  }
  return valid;
}
 // So sánh địa giới đã chọn với địa chỉ khách cung cấp. Bỏ tiền tố loại địa giới
 // và chuẩn hóa bí danh tỉnh/thành để "TP Thủ Đức" không lệch vì cách viết.
function normalizeAdminName(value) {
  let s = stripRegionType(value);
  // Nhanh.vn có thể trả "Ngã Sáu" thay cho "Ngã 6".
  const numberWords = {
    mot: "1", hai: "2", ba: "3", bon: "4", tu: "4",
    nam: "5", sau: "6", bay: "7", tam: "8", chin: "9", muoi: "10"
  };
  s = s.split(" ").map((word) => numberWords[word] || word).join(" ").replace(/\s+/g, " ").trim();
  // Danh mục địa giới Nhanh.vn dùng "Qui Nhơn" (không phải "Quy Nhơn").
  s = s.replace(/\bquy nhon\b/g, "qui nhon");
  return s;
}

function sameAdminUnit(a, b) {
  const na = normalizeAdminName(a);
  const nb = normalizeAdminName(b);
  return !!na && !!nb && na === nb;
}

// Chuẩn hóa chuỗi địa giới khi khách viết thiếu dấu phẩy trước tỉnh/thành.
// Ví dụ: "Thị trấn Lấp Vò, huyện Lấp Vò tỉnh Đồng Tháp"
// -> "Thị trấn Lấp Vò, huyện Lấp Vò, tỉnh Đồng Tháp".
function normalizeRegionText(value) {
  return String(value || "")
    // Cắt phần nhãn/metadata bị dính sau địa chỉ, kể cả khi xuống dòng thật.
    .replace(/(?:\r?\n|\s+-\s*)(?:hình thức(?:\s+vận chuyển|\s+thanh toán)?|phương thức(?:\s+vận chuyển|\s+thanh toán)?|ghi chú|số điện thoại|điện thoại|người nhận|tổng(?: tiền hàng| thanh toán)?|chiết khấu|phí vận chuyển)\b[\s\S]*$/i, "")
    // Chèn dấu phẩy trước cấp tỉnh/thành nếu người nhập viết liền sau huyện.
    .replace(/\s+(tỉnh|thành phố)\s+/gi, ", $1 ")
    .replace(/\s+(tp\.?)\s+(?=[A-Za-zÀ-ỹ])/gi, ", $1 ")
    .replace(/\s*,\s*/g, ", ")
    // Nhanh.vn lưu/tìm tên tỉnh không kèm tiền tố "Tỉnh".
    // Chỉ bỏ tiền tố ở đầu một cụm địa giới, giữ nguyên tên tỉnh phía sau.
    .replace(/(^|,\s*)tỉnh\s+/gi, "$1")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function sameRegionSelection(currentText, targetText) {
  const currentParts = normalizeRegionText(currentText).split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
  const targetParts = normalizeRegionText(targetText).split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
  if (!currentParts.length || !targetParts.length || currentParts.length < targetParts.length) return false;

  // Địa chỉ đầu vào đôi khi chỉ có Phường + Quận/Huyện, trong khi Nhanh.vn
  // hiển thị kết quả đầy đủ 3 cấp (Phường, Quận, Hồ Chí Minh). Khi đó chỉ
  // xác minh các cấp mà dữ liệu đầu vào thực sự cung cấp.
  const middleIsProvinceAlias = targetParts.length === 3
    && sameProvinceName(targetParts[1], targetParts[2]);
  const targetHasDistrict = targetParts.length >= 2
    && /^(quận|huyện|thị xã|thị trấn)[ ]+/i.test(targetParts[1])
    && !middleIsProvinceAlias;

  for (let i = 0; i < targetParts.length; i++) {
    // Một số dữ liệu đặt alias tỉnh/thành vào vị trí cấp giữa:
    // "Phường X, Thành phố Huế, Thừa Thiên Huế". Không coi alias này là quận.
    if (i === 1 && middleIsProvinceAlias) continue;
    const isProvince = i === targetParts.length - 1 && !targetHasDistrict;
    if (isProvince) {
      if (!sameProvinceName(currentParts[currentParts.length - 1], targetParts[i])) return false;
    } else if (!sameAdminUnit(currentParts[i], targetParts[i])) {
      return false;
    }
  }
  return true;
}

function isIncompleteThreeLevelSelection(input, regionText) {
  const parts = (regionText || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length < 3) return false;

  const display = getRegionDisplayText(input);
  if (!display || !display.includes(",")) return false;

  const expectedWard = stripRegionType(parts[0]);
  const expectedProvince = parts[parts.length - 1];
  const displayParts = display.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  const displayedProvince = displayParts[displayParts.length - 1] || "";

  // Chỉ xác định là "đã chọn thiếu phường" khi kết quả vẫn thuộc đúng tỉnh/thành đích.
  if (!sameProvinceName(displayedProvince, expectedProvince)) return false;

  const displayWard = displayParts[0] || "";
  const wardPresent = sameAdminUnit(displayWard, expectedWard)
    || normalizeAdminName(display).includes(normalizeAdminName(expectedWard));
  if (!wardPresent) {
    log(`fillAddressRegion: kết quả 3 cấp bị thiếu phường "${parts[0]}"; placeholder hiện "${display}".`);
    return true;
  }
  return false;
}

async function fillAddressRegion(region3, region2) {
  region3 = normalizeRegionText(region3);
  region2 = normalizeRegionText(region2 || region3);
  const input = findAddressRegionInput();
  if (!input) { log("fillAddressRegion: không thấy ô địa chỉ hành chính."); return false; }

  // Địa chỉ 2 cấp chỉ hợp lệ khi phần thứ hai là một trong 34 tỉnh/thành
  // sau sáp nhập. Không được coi tên thành phố/quận cũ như "Thủ Đức" là tỉnh.
  const parts3 = (region3 || "").split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  const hasDistrictKeyword = parts3.some((p) =>
    /(^|\s)(quận|huyện|thị xã|thị trấn|thành phố)(\s|$)/i.test(p));
  const hasNumberedWard = parts3.some((p) => {
    const noAccent = p.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    return /\bphuong\s*\d+\b/.test(noAccent);
  });
  const r2 = region2 || region3;

  // Quy tắc ưu tiên: "Phường/Xã + Tỉnh/Thành phố" là địa chỉ hành chính 2 cấp,
  // kể cả khi thành phần thứ hai có chữ "Thành phố". Không được nhầm từ khóa
  // "thành phố" ở cấp tỉnh/thành với quận/huyện để ép sang chế độ 3 cấp.
  const hasWardProvinceTwoLevel = parts3.length === 2
    && /^(phường|xã)\s+/i.test(parts3[0])
    && isKnownPostMergerProvince(parts3[1]);
  const looksLikeTwoLevel = parts3.length === 2
    && (!hasDistrictKeyword || hasWardProvinceTwoLevel);
  const validTwoLevelProvince = looksLikeTwoLevel && isKnownPostMergerProvince(parts3[1]);
  if (looksLikeTwoLevel && !validTwoLevelProvince) {
    log(`fillAddressRegion: từ chối cấu trúc 2 cấp vì "${parts3[1]}" không nằm trong danh sách 34 tỉnh/thành sau sáp nhập. Thủ Đức không phải tỉnh/thành.`);
    return false;
  }

  if (parts3.length === 3 && !isKnownPreMergerProvince(parts3[2])) {
    log(`fillAddressRegion: từ chối cấu trúc 3 cấp vì "${parts3[2]}" không nằm trong danh sách 63 tỉnh/thành trước sáp nhập.`);
    return false;
  }

  const forceLevel3 = !hasWardProvinceTwoLevel
    && (hasNumberedWard || hasDistrictKeyword || parts3.length >= 3);
  const isTwoLevel = validTwoLevelProvince && !forceLevel3;
  // Lưu chế độ tìm kiếm ban đầu để caller xác minh kết quả theo đúng toggle đã dùng.
  window.__dsLastAddressSearchModeTwoLevel = isTwoLevel;
  if (forceLevel3) {
    log(`fillAddressRegion: ÉP CẤP 3 (ward0x=${hasNumberedWard}, districtKw=${hasDistrictKeyword}, parts=${parts3.length}) -> chỉ tìm 3 cấp.`);
  }

  // BƯỚC 1: CLICK THẬT vào ô địa chỉ để mở + focus.
  log(`fillAddressRegion: click thật vào ô địa chỉ (2cấp=${isTwoLevel}).`);
  await realClick(input);
  await sleep(600);

  // BƯỚC 2: ÉP toggle "Địa chỉ 2 cấp" về ĐÚNG chế độ của ĐƠN HIỆN TẠI.
  // nhanh.vn giữ trạng thái toggle từ đơn trước, nên phải đồng bộ lại:
  //  - đơn 2 cấp -> BẬT toggle
  //  - đơn 3 cấp -> TẮT toggle (nếu đơn trước để bật thì giờ phải tắt).
  const toggleChanged = !(() => {
    const t = findTwoLevelToggle();
    return t && t.cb && t.cb.checked === isTwoLevel; // đã đúng sẵn?
  })();
  await setTwoLevelAddress(isTwoLevel);
  if (toggleChanged) {
    await sleep(3000); // chờ tỉnh/thành load lại sau khi đổi chế độ
    await realClick(input);
    await sleep(500);
  }

  if (isTwoLevel) {
    // ƯU TIÊN addressRegion (đầy đủ/ngữ cảnh hơn) trước addressRegion2.
    // Chỉ fallback về addressRegion2 khi truy vấn addressRegion không tìm được
    // kết quả phù hợp; tránh chọn tỉnh/thành quá rộng chỉ vì có 1 gợi ý.
    log(`fillAddressRegion: ưu tiên addressRegion trước: "${region3}"`);
    if (await tryPickRegion(input, region3)) return true;
    log(`fillAddressRegion: addressRegion không khớp -> fallback addressRegion2 "${r2}"`);
    if (await tryPickRegion(input, r2)) return true;
    return false;
  }

  // Địa chỉ 3 cấp (toggle đã TẮT ở trên): thử 3 cấp trước.
  log(`fillAddressRegion: thử 3 cấp "${region3}"`);
  if (await tryPickRegion(input, region3)) return true;
  // Nếu đã chọn được kết quả nhưng placeholder chỉ có Quận/Tỉnh (thiếu phường),
  // cho phép fallback 2 cấp kể cả khi địa chỉ ban đầu được ép tìm 3 cấp.
  // Các trường hợp ép 3 cấp khác vẫn giữ nguyên hành vi cũ nếu không có dấu hiệu thiếu phường.
  const incompleteThreeLevelSelection = isIncompleteThreeLevelSelection(input, region3);
  // Nếu 3 cấp không ra (kể cả trường hợp ép 3 cấp), luôn thử addressRegion2
  // từ Gemini khi đó là cấu trúc 2 cấp hợp lệ thuộc danh sách 34 tỉnh/thành mới.
  // Đây là fallback có xác minh, không tự suy diễn địa giới.
  const parts2 = r2.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  const validFallback2 = parts2.length === 2 && isKnownPostMergerProvince(parts2[1]);
  if (forceLevel3 && !incompleteThreeLevelSelection) {
    log("fillAddressRegion: 3 cấp không ra; không dừng sớm, kiểm tra addressRegion2 làm fallback.");
  }

  if (!validFallback2) {
    log(`fillAddressRegion: không thử 2 cấp vì addressRegion2 không hợp lệ: "${r2}".`);
    return false;
  }

  log(incompleteThreeLevelSelection
    ? "fillAddressRegion: kết quả 3 cấp thiếu phường -> BẬT 'Địa chỉ 2 cấp' để thử addressRegion2."
    : "fillAddressRegion: 3 cấp không ra -> BẬT 'Địa chỉ 2 cấp' để thử addressRegion2.");
  const toggled = await setTwoLevelAddress(true);
  if (toggled) {
    // Hàm đã chuyển sang tìm 2 cấp ở fallback; ghi nhận chế độ thực tế cuối cùng.
    window.__dsLastAddressSearchModeTwoLevel = true;
    await sleep(3000); // chờ load lại sau khi đổi chế độ
    log("fillAddressRegion: click thật lại vào ô địa chỉ (sau khi bật 2 cấp).");
    await realClick(input);
    await sleep(500);
    log(`fillAddressRegion: thử addressRegion2 "${r2}"`);
    if (await tryPickRegion(input, r2)) return true;
  }

  log("fillAddressRegion: không ra gợi ý nào (cả 3 cấp lẫn 2 cấp).");
  return false;
}

// Được bật khi đúng 1 gợi ý đã được click thành công; caller phải bỏ qua verify.
let _regionSelectedFromUniqueSuggestion = false;

// Thử gõ các biến thể query và chọn gợi ý. Trả true nếu chọn được.
async function tryPickRegion(input, regionText) {
  const variants = buildRegionQueries(regionText);
  for (const q of variants) {
    log(`tryPickRegion: gõ "${q}"`);
    input.focus();
    input.dispatchEvent(new Event("focus", { bubbles: true }));
    setNativeValue(input, "");
    await sleep(300);
    setNativeValue(input, q);
    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "a" }));
    input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "a" }));
    input.dispatchEvent(new Event("input", { bubbles: true }));

    // Chờ 1 nhịp để API kịp nhận query (debounce của nhanh.vn ~300-500ms).
    await sleep(700);

    // CHỜ gợi ý xuất hiện VÀ ỔN ĐỊNH (nội dung không đổi trong vài lần đọc liên tiếp),
    // tránh race: API của query cũ chưa về đã đánh giá nhầm. Tăng timeout chờ lâu hơn.
    const items = await waitStableSuggestions(8000);
    log(`-> ${items.length} gợi ý địa giới (ổn định)`, items.slice(0, 5).map((i) => textOf(i)));
    if (!items.length) continue;

    const best = pickBestRegion(items, regionText);
    if (!best) {
      log("tryPickRegion: không có gợi ý khớp tỉnh -> thử query khác.");
      continue;
    }
    log(`tryPickRegion: chọn "${textOf(best)}" bằng CLICK THẬT.`);
    await realClick(best);
    await sleep(900);
    const picked = hasValue(input) || getRegionSuggestionItems().length === 0;
    log(`tryPickRegion: sau click, input="${input.value}", placeholder="${input.getAttribute("placeholder") || ""}", picked=${picked}`);
    if (picked) {
      if (items.length === 1) _regionSelectedFromUniqueSuggestion = true;
      // Nếu API chỉ trả đúng 1 gợi ý hợp lệ (không phải riêng tỉnh/thành),
      // pickBestRegion đã xác nhận đây là kết quả duy nhất: chọn luôn, không
      // bắt buộc placeholder phải hiển thị đủ 3 cấp như địa chỉ đầu vào.
      if (isIncompleteThreeLevelSelection(input, regionText)) {
        log(`tryPickRegion: kết quả ${items.length === 1 ? "duy nhất" : "nhiều gợi ý"} nhưng placeholder vẫn thiếu phường/không đủ 3 cấp; KHÔNG coi là thành công, xóa lựa chọn sai và thử biến thể query tiếp theo.`);
        setNativeValue(input, "");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        _regionSelectedFromUniqueSuggestion = false;
        await sleep(250);
        continue;
      }
      return true;
    }
    simulateClick(best);
    await sleep(600);
    if (hasValue(input) || getRegionSuggestionItems().length === 0) {
      if (items.length === 1) _regionSelectedFromUniqueSuggestion = true;
      if (isIncompleteThreeLevelSelection(input, regionText)) {
        log("tryPickRegion: sau click dự phòng, placeholder vẫn thiếu phường/không đủ 3 cấp; xóa lựa chọn sai và thử biến thể query tiếp theo.");
        setNativeValue(input, "");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        _regionSelectedFromUniqueSuggestion = false;
        await sleep(250);
        continue;
      }
      return true;
    }
  }
  return false;
}

// Chờ danh sách gợi ý địa giới XUẤT HIỆN + ỔN ĐỊNH (không đổi giữa các lần đọc).
// Tránh chọn khi API của query cũ vừa trả / đang cập nhật dở.
// Tăng timeout mặc định + yêu cầu ổn định 3 nhịp để chờ gợi ý hiện chắc chắn.
async function waitStableSuggestions(timeout = 8000) {
  const start = Date.now();
  let prevKey = null;
  let stableCount = 0;
  let items = [];
  while (Date.now() - start < timeout) {
    items = getRegionSuggestionItems();
    const key = items.map((i) => textOf(i)).join("|");
    if (items.length && key === prevKey) {
      stableCount++;
      if (stableCount >= 3) return items; // ổn định 3 nhịp liên tiếp
    } else {
      stableCount = 0;
    }
    prevKey = key;
    await sleep(300);
  }
  return getRegionSuggestionItems();
}

// Tìm đúng checkbox "Địa chỉ 2 cấp". Angular có thể đặt label và
// input.form-check-input ở hai nhánh DOM khác nhau, vì vậy không giả định
// checkbox phải nằm bên trong label hoặc .group_header.
function findTwoLevelToggle() {
  const candidates = Array.from(document.querySelectorAll(
    "app-location-danymic input[type='checkbox'], app-location-danymic input.form-check-input, app-checkbox input[type='checkbox'], input[type='checkbox'].form-check-input"
  )).filter(cb => cb.isConnected && cb.getClientRects().length > 0 && !cb.disabled);

  for (const cb of candidates) {
    let node = cb;
    for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
      const labelText = textOf(node);
      if (!/địa chỉ\s*2\s*cấp/i.test(labelText)) continue;

      const explicitLabel = cb.id
        ? document.querySelector(`label[for="${CSS.escape(cb.id)}"]`)
        : null;
      const clickEl = explicitLabel
        || cb.closest("label")
        || node.querySelector("label")
        || cb.closest(".form-check")
        || cb.parentElement
        || cb;
      return { cb, clickEl, source: node.tagName.toLowerCase() };
    }
  }

  // Fallback: tìm text hiển thị trong component địa chỉ rồi lấy checkbox
  // gần nhất trong cùng component; không đụng checkbox khác của form.
  const component = document.querySelector("app-location-danymic");
  if (component) {
    const textNodes = Array.from(component.querySelectorAll("label, span, div, p"))
      .filter(el => /địa chỉ\s*2\s*cấp/i.test(textOf(el)) && textOf(el).length < 80);
    for (const label of textNodes) {
      const wrap = label.closest(".form-check, .form-group, .group_header") || label.parentElement;
      const cb = wrap?.querySelector("input[type='checkbox'], input.form-check-input")
        || wrap?.parentElement?.querySelector("input[type='checkbox'], input.form-check-input");
      if (cb && cb.getClientRects().length > 0) {
        return { cb, clickEl: label.closest("label") || label, source: "text-fallback" };
      }
    }
  }
  return null;
}

// Đặt toggle "Địa chỉ 2 cấp" về ĐÚNG trạng thái mong muốn bằng CLICK THẬT.
// desiredOn = true  -> BẬT (địa chỉ 2 cấp)
// desiredOn = false -> TẮT (địa chỉ 3 cấp)
// Quan trọng: nhanh.vn GIỮ trạng thái toggle giữa các đơn, nên phải ép đúng
// chế độ cho đơn hiện tại (bật nếu cần, TẮT nếu đang thừa). Trả true nếu
// sau cùng toggle khớp desiredOn.
async function setTwoLevelAddress(desiredOn) {
  const t = findTwoLevelToggle();
  if (!t || !t.cb) { log("setTwoLevelAddress: KHÔNG tìm thấy toggle."); return false; }

  if (t.cb.checked === desiredOn) {
    log(`setTwoLevelAddress: toggle đã đúng trạng thái (${desiredOn ? "BẬT" : "TẮT"}).`);
    return true;
  }

  // Click thật vào label/checkbox; nếu debugger click không làm Angular đổi
  // trạng thái thì dùng click() trực tiếp trên checkbox làm phương án dự phòng.
  const targets = [t.clickEl, t.cb].filter((el, i, arr) => el && arr.indexOf(el) === i);
  for (let i = 0; i < targets.length; i++) {
    log(`setTwoLevelAddress: click thật lần ${i + 1} (${targets[i].tagName}) để ${desiredOn ? "BẬT" : "TẮT"}.`);
    await realClick(targets[i]);
    await sleep(500);
    let t2 = findTwoLevelToggle();
    if (t2?.cb && t2.cb.checked === desiredOn) {
      log(`setTwoLevelAddress: ✅ đã ${desiredOn ? "BẬT" : "TẮT"} bằng click thật.`);
      return true;
    }
  }

  // Fallback click DOM (Angular checkbox vẫn nhận click/change event).
  let current = findTwoLevelToggle();
  if (current?.cb && current.cb.checked !== desiredOn) {
    log(`setTwoLevelAddress: fallback checkbox.click() để ${desiredOn ? "BẬT" : "TẮT"}.`);
    current.cb.click();
    await sleep(500);
    current = findTwoLevelToggle();
    if (current?.cb && current.cb.checked === desiredOn) {
      log(`setTwoLevelAddress: ✅ đã ${desiredOn ? "BẬT" : "TẮT"} bằng checkbox.click().`);
      return true;
    }
  }

  log(`setTwoLevelAddress: ❌ không đổi được trạng thái; hiện tại=${current?.cb ? current.cb.checked : "checkbox-missing"}, mong muốn=${desiredOn}.`);
  return false;
}

// Tương thích ngược: bật toggle (địa chỉ 2 cấp).
async function toggleTwoLevelAddress() {
  return setTwoLevelAddress(true);
}

// Tạo chuỗi tìm địa giới. ƯU TIÊN gõ KÈM LOẠI (Phường/Xã Tân Mỹ) trước,
// vì tên trùng ở nhiều tỉnh (HCM có Phường Tân Mỹ, Tuyên Quang có Xã Tân Mỹ).
function buildRegionQueries(regionText) {
  regionText = normalizeRegionText(regionText);
  const stripType = (s) => (s || "")
    .replace(/^(phường|xã|thị trấn|thị xã|quận|huyện|thành phố|tỉnh|tp\.?)\s*/i, "")
    .trim();
  const expandAdminAbbreviation = (value) => {
    let part = (value || "").trim();
    // Masterdata địa giới cũ của Nhanh.vn lưu "Thành phố Qui Nhơn".
    if (/^thành phố quy nhơn$/i.test(part)) return "Thành phố Qui Nhơn";
    // Chuẩn hóa bí danh TP.HCM trực tiếp về tên chuẩn mà Vpage sử dụng.
    if (/^tp\.?\s*(?:hcm|tphcm|hồ chí minh|ho chi minh|sài gòn|sai gon)$/i.test(part)) {
      return "Hồ Chí Minh";
    }
    // Mở rộng viết tắt địa giới chỉ trong các cụm địa chỉ hành chính.
    // Ví dụ: "p4" -> "Phường 4", "p Sài gòn" -> "Phường Sài gòn".
    // Chỉ mở rộng khi ký hiệu thực sự kết thúc ở dấu chấm, khoảng trắng
    // hoặc đứng trước số. Không được match đầu từ đầy đủ như "Phường", "Quận",
    // "Xã", "Huyện" (nếu không sẽ tạo "Phường hường", "Quận uận", ...).
    const rules = [
      [/^p(?:\.\s*|\s+|(?=\d))/i, "Phường "],
      [/^f(?:\.\s*|\s+|(?=\d))/i, "Phường "],
      [/^x(?:\.\s*|\s+|(?=\d))/i, "Xã "],
      [/^q(?:\.\s*|\s+|(?=\d))/i, "Quận "],
      [/^h(?:\.\s*|\s+|(?=\d))/i, "Huyện "],
      [/^tp(?:\.\s*|\s+|(?=\d))/i, "Thành phố "],
      [/^tx(?:\.\s*|\s+|(?=\d))/i, "Thị xã "],
      [/^tt(?:\.\s*|\s+|(?=\d))/i, "Thị trấn "]
    ];
    for (const [pattern, prefix] of rules) {
      if (pattern.test(part)) return part.replace(pattern, prefix).trim();
    }
    return part;
  };
  const parts = (regionText || "").split(",").map((s) => expandAdminAbbreviation(s)).filter(Boolean);
  // Một số danh mục địa giới của Nhanh.vn dùng chữ thay vì chữ số:
  // "Ngã 5/6/7" cần được tìm bằng "Ngã Năm/Sáu/Bảy".
  // Chỉ chuẩn hóa cụm "Ngã N" trong tên đơn vị hành chính, không sửa địa chỉ chi tiết.
  const ngaNumberWords = { "5": "Năm", "6": "Sáu", "7": "Bảy" };
  for (let i = 0; i < parts.length; i++) {
    parts[i] = parts[i].replace(/(^|\s)Ngã\s*([567])(?=\s|$)/i, (match, prefix, number) =>
      `${prefix}Ngã ${ngaNumberWords[number]}`
    );
  }
  // Địa chỉ cũ tại Quận 2 / Quận 9 (TP.HCM) nay tra cứu theo Thành phố Thủ Đức.
  // Chỉ đổi đúng cụm hành chính độc lập, không thay các phần tên đường/địa chỉ chi tiết.
  for (let i = 0; i < parts.length; i++) {
    if (/^quận\\s*[29]$/i.test(parts[i])) {
      parts[i] = "Thành phố Thủ Đức";
    }
  }
  // Nếu thiếu tỉnh/thành nhưng có đủ Phường + Quận/Huyện, thử thêm Hồ Chí Minh
  // vì nhiều địa chỉ khách ở TP.HCM thường được nhập thiếu cấp tỉnh/thành.
  const missingProvince = parts.length === 2
    && /^(quận|huyện|thị xã|thị trấn|thành phố)\s+/i.test(parts[1]);

  // Chỉ chuẩn hóa CẤP TỈNH/THÀNH PHỐ (cụm cuối cùng), không đụng
  // đến tiền tố Phường/Xã/Quận/Huyện ở các cấp địa giới bên dưới.
  // HCM/TP.HCM/TP HCM... -> "Hồ Chí Minh"; các tỉnh/thành khác cũng bỏ
  // tiền tố "Tỉnh", "Thành phố", "TP."... (vd "Tỉnh An Giang" -> "An Giang").
  if (parts.length) {
    const last = parts.length - 1;
    const provinceKey = canonicalProvince(parts[last]);
    if (provinceKey === "ho chi minh") {
      parts[last] = "Hồ Chí Minh";
    } else if (provinceKey === "ha noi") {
      parts[last] = "Hà Nội";
    } else if (provinceKey === "da nang") {
      parts[last] = "Đà Nẵng";
    } else {
      parts[last] = stripType(parts[last]);
    }
  }

  const queries = [];
  if (parts.length) {
    const first = parts[0]; // ví dụ "Phường Tân Mỹ" / "Phường 9"
    const district = parts.length >= 3 ? parts[1] : ""; // "Quận 8"
    const firstName = stripType(first);

    // 1) Phường + QUẬN để tránh nhầm phường trùng tên/số.
    if (district) queries.push(`${first} ${district}`);
    // 2) Giữ loại Phường/Xã trong từ khóa để lọc đúng loại.
    queries.push(first);
    // 3) Dự phòng bỏ tiền tố của phường/xã.
    // Không bỏ "Phường" với phường đánh số (Phường 4 -> "4"): truy vấn
    // chỉ còn số gây nhiều kết quả sai và tốn thêm một lượt chờ API.
    const isNumberedWard = /^(?:phường|xã)\\s*\\d+$/i.test(first);
    if (!isNumberedWard && firstName && firstName !== first) queries.push(firstName);

    // 4) Cụm dài nhưng tỉnh/thành đã được chuẩn hóa và bỏ tiền tố.
    queries.push(parts.join(", "));
    queries.push(parts.join(" "));
    // 5) Dự phòng cho địa chỉ thiếu tỉnh/thành (thường gặp ở TP.HCM).
    if (missingProvince) {
      queries.push(`${parts[0]} ${parts[1]} Hồ Chí Minh`);
      queries.push(`${parts[0]}, ${parts[1]}, Hồ Chí Minh`);
    }
  } else {
    queries.push(stripType(regionText));
  }
  return [...new Set(queries)].filter(Boolean);
}

// Chọn gợi ý địa giới khớp nhất. BẮT BUỘC khớp TỈNH (cụm cuối) để tránh nhầm
// phường trùng tên ở tỉnh khác. Trả null nếu không gợi ý nào đúng tỉnh.
// Bỏ tiền tố loại địa giới để so khớp tên thuần (Tỉnh/TP/Thành phố/Phường/Xã...).
function stripRegionType(s) {
  return normalize(s)
    .replace(/^(tinh|thanh pho|tp|phuong|xa|quan|huyen|thi tran|thi xa)\s+/i, "")
    .trim();
}

// Chuẩn hóa tên TỈNH về dạng chuẩn để xử lý viết tắt/bí danh:
//  "TP.HCM"/"HCM"/"Sài Gòn"/"TPHCM" -> "ho chi minh"
//  "HN"/"Hà Nội" -> "ha noi"; "Đà Nẵng"/"ĐN" -> "da nang"
// Nhờ đó "hcm" (đích) khớp được gợi ý "Hồ Chí Minh" của nhanh.vn.
function canonicalProvince(s) {
  // Dùng cùng bộ alias với danh sách masterdata; không so khớp kiểu contains.
  return normalizeProvinceKey(stripRegionType(s));
}

// Chỉ coi là cùng tỉnh/thành khi cùng khóa chuẩn hoặc alias đã khai báo.
function sameProvinceName(a, b) {
  const ca = canonicalProvince(a);
  const cb = canonicalProvince(b);
  return !!ca && !!cb && ca === cb;
}

// Chuẩn hóa QUẬN/HUYỆN để so khớp chính xác, kể cả dạng SỐ:
//  "Quận 8" -> "quan 8"; "Q8"/"q.8" -> "quan 8"; "Huyện Bình Chánh" -> "huyen binh chanh".
function normDistrict(s) {
  let x = normalize(s);
  // Gộp "q8"/"q 8"/"q.8" -> "quan 8"; tương tự huyện hiếm khi viết tắt số.
  x = x.replace(/\bq\.?\s*(\d+)\b/g, "quan $1");
  return x.trim();
}

// Lấy SỐ quận nếu có (vd "quan 8" -> "8"), để so khớp chặt quận dạng số.
function districtNumberOf(s) {
  const m = normDistrict(s).match(/\bquan\s*(\d+)\b/);
  return m ? m[1] : null;
}

function pickBestRegion(items, regionText) {
  regionText = normalizeRegionText(regionText);
  // Chỉ chọn thẳng khi có đúng 1 gợi ý nếu gợi ý đó không quá rộng.
  // Ví dụ query "Long Biên, Hà Nội" nhưng kết quả duy nhất là "Hà Nội":
  // đây chỉ là tỉnh/thành, không xác nhận được phần "Long Biên", nên phải bỏ
  // qua và để caller thử query/fallback tiếp theo.
  if (Array.isArray(items) && items.length === 1) {
    const candidateText = textOf(items[0]).trim();
    const targetParts = (regionText || "").split(",").map((s) => s.trim()).filter(Boolean);
    const candidateParts = candidateText.split(/[，,\n]/).map((s) => s.trim()).filter(Boolean);
    const candidateIsOnlyTargetProvince =
      targetParts.length >= 2 &&
      candidateParts.length === 1 &&
      sameProvinceName(candidateParts[0], targetParts[targetParts.length - 1]);
    if (candidateIsOnlyTargetProvince) {
      log(`pickBestRegion: chỉ có 1 gợi ý "${candidateText}" nhưng không xác nhận được địa giới chi tiết của "${regionText}" -> không chọn, thử query/fallback khác.`);
      return null;
    }
    log(`pickBestRegion: chỉ có 1 gợi ý -> chọn trực tiếp "${candidateText}".`);
    return items[0];
  }

  const parts = regionText.split(",").map((s) => s.trim()).filter(Boolean);
  const missingProvince = parts.length === 2
    && /^(quận|huyện|thị xã|thị trấn|thành phố)\s+/i.test(parts[1]);
  const targetWard = parts.length ? normalizeAdminName(parts[0]) : "";
  // Nếu chỉ có Phường + Quận/Huyện, coi Hồ Chí Minh là tỉnh/thành dự phòng
  // và vẫn lọc chính xác theo quận để tránh chọn nhầm phường cùng tên.
  const targetProvinceRaw = missingProvince ? "Hồ Chí Minh" : (parts.length ? parts[parts.length - 1] : "");
  const targetProvince = canonicalProvince(targetProvinceRaw);
  const targetDistrictRaw = missingProvince ? parts[1] : (parts.length >= 3 ? parts[1] : "");
  const targetDistrict = targetDistrictRaw ? normDistrict(targetDistrictRaw) : "";
  const targetDistrictNum = targetDistrictRaw ? districtNumberOf(targetDistrictRaw) : null;

  // Lấy TÊN TỈNH (cụm CUỐI) của một gợi ý, bỏ tiền tố loại. Gợi ý nhanh.vn
  // dạng "Phường X, Quận Y, Tỉnh Z" (hoặc 2 cấp "Phường X, Tỉnh Z") -> tỉnh là
  // cụm sau dấu phẩy cuối. So tỉnh với CỤM NÀY, KHÔNG so cả chuỗi để tránh
  // khớp nhầm khi tên tỉnh trùng tên phường (vd gợi ý "Phường Bình Dương,
  // Hồ Chí Minh" KHÔNG được coi là thuộc tỉnh "Bình Dương").
  const provinceOfItem = (it) => {
    // Tách theo dấu phẩy HOẶC xuống dòng (innerText đôi khi ngắt dòng thay phẩy).
    const segs = textOf(it).split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
    return segs.length ? segs[segs.length - 1] : textOf(it);
  };

  // Lọc trước: chỉ giữ gợi ý có TỈNH khớp. So bằng canonicalProvince để
  // "TP.HCM"/"hcm" khớp được gợi ý "Hồ Chí Minh".
  let candidates = items;
  if (targetProvince && targetProvince.length >= 2) {
    const sameProvince = items.filter((it) => sameProvinceName(provinceOfItem(it), targetProvinceRaw));
    if (sameProvince.length) {
      candidates = sameProvince;
    } else {
      log(`pickBestRegion: KHÔNG có gợi ý nào khớp tỉnh "${targetProvince}" (raw="${targetProvinceRaw}") -> không chọn.`);
      return null;
    }
  }

  // Nếu có QUẬN/HUYỆN đích -> lọc tiếp theo quận để tránh nhầm phường trùng số
  // ở quận khác (vd "Phường 9" có ở Quận 3, Quận 8, Phú Nhuận...).
  if (targetDistrict) {
    const sameDistrict = candidates.filter((it) => {
      const itText = normDistrict(textOf(it));
      const itNum = districtNumberOf(textOf(it));
      if (targetDistrictNum) return itNum === targetDistrictNum; // quận số: khớp chính xác
      const dName = stripRegionType(targetDistrictRaw);          // quận/huyện tên
      return dName.length >= 2 && itText.includes(dName);
    });
    if (sameDistrict.length) {
      candidates = sameDistrict;
    } else {
      log(`pickBestRegion: KHÔNG có gợi ý khớp quận/huyện "${targetDistrictRaw}" -> không chọn.`);
      return null;
    }
  }

  // Không chọn phường/thị trấn khác chỉ vì cùng tỉnh + huyện.
  // So sánh riêng cụm địa giới đầu tiên; "Ngã Sáu" tương đương "Ngã 6".
  const targetWardName = normalizeAdminName(parts[0] || "");
  const wardMatches = candidates.filter((it) => {
    const itemParts = textOf(it).split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
    return itemParts.length > 0 && normalizeAdminName(itemParts[0]) === targetWardName;
  });
  if (!wardMatches.length) {
    // Khi tỉnh + quận/huyện đã được lọc chính xác và chỉ còn đúng 1 kết quả,
    // ưu tiên chọn kết quả duy nhất thay vì bỏ qua do khác biệt định dạng tên phường.
    // Điều này xử lý các trường hợp API trả text xuống dòng/khác tiền tố "Phường".
    if (targetProvince && targetDistrict && candidates.length === 1) {
      const only = candidates[0];
      log(`pickBestRegion: tỉnh + quận/huyện đã lọc còn đúng 1 gợi ý "${textOf(only)}" -> chọn duy nhất.`);
      return only;
    }
    log(`pickBestRegion: có ${candidates.length} gợi ý cùng tỉnh/huyện nhưng không có phường/thị trấn khớp "${parts[0] || ""}" -> không chọn để tránh nhầm địa chỉ.`);
    return null;
  }
  if (wardMatches.length === 1) {
    const best = wardMatches[0];
    log(`pickBestRegion: sau khi lọc còn đúng 1 phường/xã khớp -> chọn "${textOf(best)}" (tỉnh="${targetProvince}", quận="${targetDistrictRaw}").`);
    return best;
  }
  if (wardMatches.length > 1) {
    log(`pickBestRegion: còn ${wardMatches.length} kết quả cùng khớp phường/xã "${parts[0] || ""}" -> chưa chọn, thử truy vấn rút gọn/biến thể tiếp theo.`);
    return null;
  }
  return null;
}

async function addProducts(products) {
  let count = 0;
  for (const p of products) {
    const input = findProductSearchInput();
    if (!input) {
      log("addProducts: KHÔNG tìm thấy ô '(F3) Tìm sản phẩm' -> dừng.");
      break;
    }

    const originalName = p.name || "";
    // Chuẩn hóa tên lấy từ tin nhắn khách về tên biến thể trong catalog.
    // Ví dụ "Gạo Thường (Không Cay)" -> "Gạo Thường - Không Cay".
    // Chỉ đổi cách viết biến thể đã biết, không tự bỏ thông tin vị sản phẩm.
    const fullName = normalizeIncomingProductName(originalName);
    const queries = buildProductQueries(fullName, p.search);
    log(`addProducts: gốc="${originalName}", chuẩn hóa="${fullName}" (từ khóa="${p.search || "-"}", SL ${p.quantity}), thử query:`, queries);

    let ok = false;
    for (const q of queries) {
      ok = await typeAndWait(input, q);
      log(`-> gõ "${q}", có gợi ý = ${ok}`);
      if (ok) break;
    }

    if (ok) {
      const items = getSuggestionItems();
      log(`-> ${items.length} gợi ý:`, items.map((i) => suggestionName(i)));

      const rowsBefore = countProductRows();
      const added1 = await chooseSuggestion(input, fullName, rowsBefore);
      log(`-> lần 1: chọn sản phẩm (bảng tăng dòng) = ${added1}`);

      if (added1) {
        count++;
        await sleep(500);

        const qty = Math.max(1, Number(p.quantity) || 1);
        if (qty > 1) {
          // Ưu tiên nhập trực tiếp số lượng vào ô SL như giá bán.
          // Chỉ chấp nhận nếu tổng SL của bảng (Angular model) phản ánh đúng thay đổi;
          // nếu component không cập nhật model thì trả ô về 1 rồi fallback cách thêm lại.
          const baselineTotalQty = totalQtyFromSummary();
          log(`-> thử nhập trực tiếp SL=${qty}; tổng SL trước=${baselineTotalQty}`);
          const directQtyOk = await setQuantityForProduct(fullName, qty);
          await sleep(700);
          const totalAfterDirect = totalQtyFromSummary();
          const directModelOk = directQtyOk
            && Number.isFinite(baselineTotalQty)
            && Number.isFinite(totalAfterDirect)
            && totalAfterDirect === baselineTotalQty + qty - 1;
          log(`-> nhập trực tiếp SL: inputOk=${directQtyOk}, tổng SL sau=${totalAfterDirect}, modelOk=${directModelOk}`);

          if (!directModelOk) {
            // Khôi phục số lượng 1 trước khi dùng fallback để tránh cộng trùng.
            await setQuantityForProduct(fullName, 1);
            await sleep(500);
            log(`-> ô SL không cập nhật model; fallback thêm lại sản phẩm để đạt SL=${qty}`);
            const okQty = await increaseQtyByReAdd(input, fullName, qty, p.search);
            log(`-> fallback tăng SL bằng cách thêm lại = ${okQty}`);
          }
        }

        // Chỉ ghi đè giá khi nội dung đơn có giá cụ thể khác giá catalog.
        // Thực hiện sau khi thêm/gộp đủ số lượng để tránh giá catalog ghi đè lại.
        const overridePrice = Number(p.overridePrice) || 0;
        if (overridePrice > 0) {
          await sleep(300);
          const okPrice = await setPriceForProduct(fullName, overridePrice);
          log(`-> cập nhật giá riêng ${overridePrice} cho "${fullName}" = ${okPrice}`);
        }
        await sleep(300);
      } else {
        log("-> KHÔNG thêm được sản phẩm vào bảng.");
      }
    } else {
      log("-> không có gợi ý để chọn.");
    }

    // Dọn ô tìm cho sản phẩm tiếp theo.
    try { setNativeValue(input, ""); } catch (_) {}
    await sleep(500);
  }
  return count;
}

// Tăng số lượng của 1 sản phẩm bằng cách THÊM LẠI nó cho đến khi đạt targetQty.
// Nhanh.vn tự gộp dòng trùng và tăng SL qua model (không cần set ô SL).
async function increaseQtyByReAdd(input, fullName, targetQty, search) {
  const queries = buildProductQueries(fullName, search);
  let guard = 0;

  for (let added = 1; added < targetQty && guard < targetQty + 3; guard++) {
    // Gõ lại tên để ra gợi ý.
    let ok = false;
    for (const q of queries) {
      ok = await typeAndWait(input, q);
      if (ok) break;
    }
    if (!ok) { log("increaseQtyByReAdd: không ra gợi ý, dừng."); break; }

    const before = currentQtyOf(fullName);
    // Chọn đúng một lần; click nhiều node con/cha sẽ làm Nhanh cộng SL nhiều lần.
    const best = bestSuggestionEl(fullName);
    if (best) {
      const target = best.querySelector("p.text-wrap") || best;
      log(`increaseQtyByReAdd: click-once "${suggestionName(best)}"; SL trước=${before}`);
      simulateClick(target);
    } else {
      log("increaseQtyByReAdd: không tìm thấy gợi ý phù hợp, dừng để tránh chọn nhầm.");
      break;
    }
    // Chờ SL tăng.
    const okInc = await waitQtyIncrease(fullName, before, 2500);
    const now = currentQtyOf(fullName);
    log(`increaseQtyByReAdd: SL ${before} -> ${now} (tăng=${okInc})`);
    if (now > added) added = now; else if (okInc) added++;
    else { log("increaseQtyByReAdd: SL không tăng, dừng."); break; }

    try { setNativeValue(input, ""); } catch (_) {}
    await sleep(400);
  }
  return currentQtyOf(fullName) >= targetQty;
}

// Đọc SL hiện tại của dòng sản phẩm theo tên (từ ô input SL).
function currentQtyOf(fullName) {
  const row = findProductRow(fullName);
  if (!row) return 0;
  const qtyInput = getRowQtyInput(row);
  const v = qtyInput ? readNumber(qtyInput.value) : NaN;
  return isNaN(v) ? 0 : v;
}

// Đọc TỔNG SỐ LƯỢNG từ dòng tổng (tr.text-end cuối bảng) = phản ánh MODEL thật.
// Dòng tổng dạng: <td>150</td><td>1</td><td>79.000</td> -> ô giữa là tổng SL.
function totalQtyFromSummary() {
  const sumRow = document.querySelector("table tr.text-end:last-child, app-c-table tr.text-end");
  if (!sumRow) return NaN;
  const tds = Array.from(sumRow.children).filter((c) => c.tagName === "TD");
  // Ô SL tổng thường là td thứ 2 (index 1).
  if (tds[1]) return readNumber(textOf(tds[1]));
  return NaN;
}

async function waitQtyIncrease(fullName, baseline, timeout = 2500) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (currentQtyOf(fullName) > baseline) return true;
    await sleep(150);
  }
  return currentQtyOf(fullName) > baseline;
}

// Tìm dòng sản phẩm theo tên (khớp nhất).
function findProductRow(fullName) {
  const rows = Array.from(document.querySelectorAll("tr.productItem"));
  const target = normalize(fullName);
  let best = null, bestScore = -1;
  for (const r of rows) {    const rowName = normalize(textOf(r.querySelector(".productName")));
    let score = 0;
    if (rowName === target) score = 100;
    else if (rowName.includes(target) || target.includes(rowName)) score = 50;
    else for (const w of target.split(" ")) if (w.length >= 2 && rowName.includes(w)) score++;
    if (score > bestScore) { bestScore = score; best = r; }
  }
  return bestScore >= 2 ? best : null;
}

function countProductRows() {
  return document.querySelectorAll("tr.productItem").length;
}

// Đối chiếu số lượng và đơn giá thực tế trên form với dữ liệu đơn trước khi cho phép lưu.
function verifyRequestedProducts(products) {
  if (!Array.isArray(products) || !products.length) {
    return { ok: false, reason: "Không có sản phẩm để đối chiếu." };
  }
  const expected = new Map();
  for (const p of products) {
    const name = String(p.name || "").trim();
    const key = normalize(name);
    if (!key) return { ok: false, reason: "Có sản phẩm thiếu tên." };
    const qty = Math.max(1, Number(p.quantity) || 1);
    const price = Number(p.overridePrice) > 0 ? Number(p.overridePrice) : Number(p.price) || 0;
    const old = expected.get(key);
    if (old && old.price > 0 && price > 0 && old.price !== price) {
      return { ok: false, reason: `Một sản phẩm có hai đơn giá khác nhau: ${name}.` };
    }
    expected.set(key, {
      name,
      quantity: (old?.quantity || 0) + qty,
      price: price || old?.price || 0
    });
  }

  for (const item of expected.values()) {
    const row = findProductRow(item.name);
    if (!row) return { ok: false, reason: `Không tìm thấy dòng sản phẩm "${item.name}" trên form.` };
    const qtyInput = getRowQtyInput(row);
    const tds = Array.from(row.children).filter((el) => el.tagName === "TD");
    const priceInput = tds[2]?.querySelector("input[autonumeric], input[appautonumericwrapper], input.text-end");
    const actualQty = qtyInput ? readNumber(qtyInput.value) : NaN;
    const actualPrice = priceInput ? readNumber(priceInput.value) : NaN;
    log(`VERIFY sản phẩm "${item.name}": SL yêu cầu=${item.quantity}, thực tế=${actualQty}; giá yêu cầu=${item.price || "(catalog/form)"}, thực tế=${actualPrice}`);
    if (!Number.isFinite(actualQty) || actualQty !== item.quantity) {
      return { ok: false, reason: `Sai số lượng "${item.name}": yêu cầu ${item.quantity}, form đang là ${actualQty}.` };
    }
    if (item.price > 0 && (!Number.isFinite(actualPrice) || actualPrice !== item.price)) {
      return { ok: false, reason: `Sai đơn giá "${item.name}": yêu cầu ${item.price}, form đang là ${actualPrice}.` };
    }
  }
  return { ok: true, reason: "Số lượng và đơn giá sản phẩm khớp dữ liệu đơn." };
}

// Chờ số dòng sản phẩm > baseline (tức là đã thêm được 1 dòng mới).
async function waitRowAdded(baseline, timeout = 2500) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (countProductRows() > baseline) return true;
    await sleep(150);
  }
  return countProductRows() > baseline;
}

// Thử nhiều cách chọn 1 gợi ý; trả true khi bảng tăng thêm dòng.
async function chooseSuggestion(input, targetName, rowsBefore) {
  const best = bestSuggestionEl(targetName);
  if (best && (!suggestionMatchesType(targetName, suggestionName(best))
      || !suggestionMatchesVariant(targetName, suggestionName(best))
      || !suggestionMatchesRiceType(targetName, suggestionName(best))
      || !suggestionMatchesProductIdentity(targetName, suggestionName(best)))) {
    log(`chooseSuggestion: từ chối gợi ý không khớp loại/vị "${suggestionName(best)}" cho "${targetName}"`);
    return false;
  }

  const qtyBefore = currentQtyOf(targetName);
  const waitSelected = async (timeout = 3000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (countProductRows() > rowsBefore || currentQtyOf(targetName) > qtyBefore) return true;
      await sleep(120);
    }
    return countProductRows() > rowsBefore || currentQtyOf(targetName) > qtyBefore;
  };

  if (best) {
    // Chỉ click đúng MỘT lần vào một node duy nhất. Không click lần lượt
    // các node con/cha vì click bubbling có thể thêm cùng sản phẩm nhiều lần.
    const target = best.querySelector("p.text-wrap") || best;
    log(`chooseSuggestion[click-once]: "${suggestionName(best)}"; SL trước=${qtyBefore}`);
    simulateClick(target);
    const selected = await waitSelected();
    log(`chooseSuggestion: kết quả click một lần=${selected}; SL sau=${currentQtyOf(targetName)}; số dòng=${countProductRows()}`);
    return selected;
  }

  // Chỉ dùng bàn phím khi không tìm thấy gợi ý cụ thể để click.
  const items = getSuggestionItems();
  if (items.length === 1) {
    const candidate = suggestionName(items[0]);
    if (!suggestionMatchesType(targetName, candidate)
        || !suggestionMatchesVariant(targetName, candidate)
        || !suggestionMatchesRiceType(targetName, candidate)
        || !suggestionMatchesProductIdentity(targetName, candidate)) {
      log(`chooseSuggestion[single]: BỎ QUA mục "${candidate}" vì LỆCH LOẠI với "${targetName}".`);
      return false;
    }
  }
  log("chooseSuggestion[keyboard-once]: ArrowDown + Enter");
  const idx = bestSuggestionIndex(targetName);
  for (let i = 0; i <= idx; i++) {
    pressKey(input, "ArrowDown", 40);
    await sleep(80);
  }
  pressEnter(input);
  return await waitSelected();
}

// So khớp biến thể vị cay. Đây là thuộc tính bắt buộc, không được coi
// "Không Cay", "Cay Vừa" và "Siêu Cay" là các tên gần tương đương.
function spiceVariant(name) {
  const n = normalize(name);
  if (/\bkhong cay\b/.test(n)) return "khong-cay";
  if (/\bsieu cay\b/.test(n)) return "sieu-cay";
  if (/\bcay vua\b/.test(n)) return "cay-vua";
  if (/\bit cay\b/.test(n)) return "it-cay";
  // Chỉ phân loại "cay" chung khi không có biến thể cụ thể ở trên.
  if (/\bcay\b/.test(n)) return "cay";
  return "";
}

function suggestionMatchesVariant(targetName, suggestionText) {
  const targetVariant = spiceVariant(targetName);
  if (!targetVariant) return true;
  return spiceVariant(suggestionText) === targetVariant;
}

// Phân biệt bắt buộc Gạo Lứt và Gạo Thường. Hai loại cùng có biến thể
// "Cay Vừa" nên thuật toán chấm điểm theo từ khóa có thể chọn nhầm loại.
function riceBaseType(name) {
  const n = normalize(name);
  if (/\\bgao lut\\b/.test(n)) return "gao-lut";
  if (/\\bgao thuong\\b/.test(n)) return "gao-thuong";
  return "";
}

function suggestionMatchesRiceType(targetName, suggestionText) {
  const targetType = riceBaseType(targetName);
  if (!targetType) return true;
  return riceBaseType(suggestionText) === targetType;
}

// Kiểm tra gợi ý có cùng danh tính sản phẩm, tránh trường hợp chỉ có một gợi ý
// nhưng đó là sản phẩm hoàn toàn khác (ví dụ tìm "Rong Biển Mix" lại chọn cơm cháy).
function suggestionMatchesProductIdentity(targetName, suggestionText) {
  const ignored = new Set(["com", "chay", "cay", "vua", "sieu", "khong", "it", "dai"]);
  const targetTokens = normalize(targetName).split(" ")
    .filter((w) => w.length >= 2 && !ignored.has(w) && !/^\\d+$/.test(w));
  if (!targetTokens.length) return true;
  const suggestionTokens = new Set(normalize(suggestionText).split(" "));
  return targetTokens.some((w) => suggestionTokens.has(w));
}

// Kiểm tra mục gợi ý có CÙNG LOẠI (marker kích cỡ "đại"/"siêu đại") với tên
// đích không. Tránh thêm nhầm loại 500g khi khách đặt loại thường 250g.
function suggestionMatchesType(targetName, suggestionText) {
  const t = normalize(targetName);
  const s = normalize(suggestionText);
  for (const m of ["sieu dai", "dai"]) {
    const re = new RegExp(`\\b${m}\\b`);
    if (re.test(t) !== re.test(s)) return false;
  }
  return true;
}

function pressKey(el, key, keyCode) {
  const opts = { bubbles: true, cancelable: true, key, code: key, keyCode, which: keyCode };
  el.dispatchEvent(new KeyboardEvent("keydown", opts));
  el.dispatchEvent(new KeyboardEvent("keyup", opts));
}

// Trả về phần tử gợi ý khớp nhất.
function bestSuggestionEl(targetName) {
  const items = getSuggestionItems();
  if (!items.length) return null;
  return items[bestSuggestionIndex(targetName)];
}

function bestSuggestionIndex(targetName) {
  const items = getSuggestionItems();
  const target = normalize(targetName);
  const targetWords = target.split(" ").filter(Boolean);

  // Trọng lượng trong tên mục tiêu (vd 500 trong "500gr") là ĐẶC TRƯNG quan
  // trọng -> khớp đúng số này được cộng điểm lớn, lệch bị trừ điểm.
  const targetWeight = (target.match(/\b(\d+)\s*(g|gr|gram|kg)\b/) || [])[1] || null;

  // Marker KÍCH CỠ/LOẠI của shop: "siêu đại"/"đại" = loại 500g; loại thường
  // (250g) KHÔNG có marker này. Phải phân biệt "Gạo Lứt" (250g) với
  // "ĐẠI - Gạo Lứt" (500g) dù trùng hết các từ còn lại.
  const SIZE_MARKERS = ["sieu dai", "dai"];
  const targetHasMarker = (m) => new RegExp(`\\b${m}\\b`).test(target);

  let bestIdx = 0, bestScore = -1;
  items.forEach((it, idx) => {
    const suggestion = suggestionName(it);
    const itText = normalize(suggestion);
    // Không cho phép chọn Gạo Thường thay Gạo Lứt (hoặc ngược lại).
    if (!suggestionMatchesRiceType(targetName, suggestion)
        || !suggestionMatchesVariant(targetName, suggestion)
        || !suggestionMatchesProductIdentity(targetName, suggestion)) {
      return;
    }
    let score = 0;
    for (const w of targetWords) if (w.length >= 2 && itText.includes(w)) score++;
    if (itText === target) score += 20;
    else if (itText.includes(target)) score += 10;

    // Ưu tiên khớp trọng lượng.
    if (targetWeight) {
      const itWeight = (itText.match(/\b(\d+)\s*(g|gr|gram|kg)\b/) || [])[1] || null;
      if (itWeight === targetWeight) score += 15;         // đúng trọng lượng
      else if (itWeight && itWeight !== targetWeight) score -= 15; // sai trọng lượng
    }

    // Phạt khi marker kích cỡ/loại LỆCH nhau (đích có mà mục không, hoặc ngược lại).
    for (const m of SIZE_MARKERS) {
      const tHas = targetHasMarker(m);
      const iHas = new RegExp(`\\b${m}\\b`).test(itText);
      if (tHas !== iHas) score -= 25; // lệch loại -> loại mạnh
    }

    if (score > bestScore) { bestScore = score; bestIdx = idx; }
  });
  return bestIdx;
}

function pressEnter(input) {
  const opts = { bubbles: true, cancelable: true, key: "Enter", code: "Enter", keyCode: 13, which: 13 };
  input.dispatchEvent(new KeyboardEvent("keydown", opts));
  input.dispatchEvent(new KeyboardEvent("keypress", opts));
  input.dispatchEvent(new KeyboardEvent("keyup", opts));
}

// Chuẩn hóa tên sản phẩm từ nội dung đơn về cách đặt tên của catalog.
function normalizeIncomingProductName(name) {
  let n = String(name || "").trim();

  // Chuyển các biến thể viết trong ngoặc thành hậu tố tên catalog.
  // Giữ nguyên các từ phân biệt vị; không xóa "(Không Cay)" như quy cách đóng gói.
  n = n.replace(/\b(Gạo\s+Thường|Gạo\s+Lứt)\s*\(\s*(Không\s+Cay|Siêu\s+Cay|Cay\s+Vừa)\s*\)/gi,
    (_, base, variant) => `${base} - ${variant}`);

  // Loại bỏ cụm mô tả "Siêu Chà Bông" khi đi trước tên dòng đã xác định
  // trong catalog, ví dụ "Siêu Chà Bông - Gạo Thường (Không Cay)".
  n = n.replace(/\bSiêu\s+Chà\s+Bông\s*[-–:]\s*/i, "");

  // Tên catalog dùng "Cơm cháy ..." nhưng dữ liệu đơn có thể chỉ chứa phần lõi.
  return n.replace(/\s{2,}/g, " ").trim();
}

// Tạo các chuỗi tìm kiếm sản phẩm theo thứ tự ưu tiên:
// (1) tên ĐẦY ĐỦ giữ trọng lượng "500gr" (đặc trưng phân biệt) -> khớp đúng,
// (2) bỏ tiền tố "Cơm cháy" nhưng GIỮ trọng lượng,
// (3) DỰ PHÒNG rút gọn: bỏ trọng lượng/ngoặc khi các query trên không ra.
// searchKeyword (tùy chọn): TỪ KHÓA do CATALOG khai báo, tìm ra DUY NHẤT 1
// sản phẩm. Nếu có -> ƯU TIÊN TUYỆT ĐỐI, đặt đầu danh sách; các query tự suy
// ra chỉ còn là DỰ PHÒNG khi từ khóa không ra kết quả.
function buildProductQueries(name, searchKeyword) {
  const queries = [];
  const push = (q) => { if (q && !queries.includes(q)) queries.push(q); };

  const n = (name || "").trim();

  // CHỈ bỏ ngoặc dùng cho quy cách/khối lượng như "(250g)".
  // Không được xóa mọi nội dung trong ngoặc: "(Không Cay)" là thuộc tính
  // sản phẩm quan trọng, nếu bỏ sẽ dễ chọn nhầm "Siêu Cay".
  const noPackageParen = n
    .replace(/\(\s*\d+\s*(?:g|gr|gram|kg)\s*\)/gi, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  // Ưu tiên tên đầy đủ có giữ biến thể/vị; từ khóa catalog chỉ là dự phòng
  // vì có thể là từ khóa chung không phân biệt vị.
  push(noPackageParen);
  push(noPackageParen.replace(/^c[ơo]m\s*ch[áa]y\s*/i, "").trim());

  // Biến thể bỏ dấu gạch nhưng vẫn giữ nguyên các từ phân biệt vị.
  const dashlessQueries = queries.map((q) =>
    q.replace(/[-–]/g, " ").replace(/\s{2,}/g, " ").trim()
  );
  dashlessQueries.forEach(push);

  // Dự phòng bỏ khối lượng rời; KHÔNG loại bỏ "Không Cay/Siêu Cay/Cay Vừa".
  const core = noPackageParen
    .replace(/\b\d+\s*(g|gr|gram|kg)\b/gi, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  push(core);
  push(core.replace(/^c[ơo]m\s*ch[áa]y\s*/i, "").trim());

  // Từ khóa catalog đặt sau các truy vấn giữ đủ tên và biến thể.
  if (searchKeyword && searchKeyword.trim()) push(searchKeyword.trim());

  return queries.filter((q) => q && q.length >= 2);
}

// Gõ từ khóa và chờ Suggest thực sự tải xong.
// Không click ngay khi vừa thấy một node: Angular có thể đang thay kết quả cũ bằng kết quả mới.
async function typeAndWait(input, query) {
  if (!input?.isConnected) return false;
  input.focus();
  input.dispatchEvent(new Event("focus", { bubbles: true }));

  // Xóa query cũ trước, cho component một nhịp xóa danh sách gợi ý cũ.
  setNativeValue(input, "");
  const clearStarted = Date.now();
  while (Date.now() - clearStarted < 1000 && getSuggestionItems().length) {
    await sleep(100);
  }
  await sleep(250);

  setNativeValue(input, query);
  input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "a" }));
  input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "a" }));

  const started = Date.now();
  const timeout = 8000;
  const minWait = 500; // debounce/API tối thiểu trước khi chấp nhận kết quả
  let lastFingerprint = "";
  let stableReads = 0;
  while (Date.now() - started < timeout) {
    const currentValue = String(input.value || "").trim();
    const items = getSuggestionItems();
    const fingerprint = items.map((el) => normalize(suggestionName(el))).join("|");

    if (currentValue === String(query).trim() && items.length && fingerprint) {
      if (fingerprint === lastFingerprint) stableReads++;
      else {
        lastFingerprint = fingerprint;
        stableReads = 1;
      }
      if (Date.now() - started >= minWait && stableReads >= 3) {
        log(`typeAndWait: Suggest ổn định sau ${Date.now() - started}ms, ${items.length} kết quả cho "${query}".`);
        return true;
      }
    } else {
      lastFingerprint = "";
      stableReads = 0;
    }
    await sleep(180);
  }

  const finalItems = getSuggestionItems();
  log(`typeAndWait: timeout ${timeout}ms, query="${query}", input="${input.value}", gợi ý=${finalItems.length}; không click để tránh chọn nhầm.`);
  return false;
}

function findProductSearchInput() {
  // 1) Theo component suggestion.
  let el = document.querySelector(
    "app-c-product-suggestion input[type='text'], app-c-suggestion-product input[type='text']"
  );
  if (el) { log("findProductSearchInput: tìm thấy qua app-c-product-suggestion."); return el; }

  // 2) Theo <label> chứa 'Tìm sản phẩm' (placeholder rỗng nên không dùng placeholder được).
  const labels = Array.from(document.querySelectorAll(".form-floating label, label"));
  for (const lb of labels) {
    if (/tìm sản phẩm/i.test(textOf(lb))) {
      const wrap = lb.closest(".form-floating") || lb.parentElement;
      const input = wrap?.querySelector("input[type='text'], input:not([type])");
      if (input) { log("findProductSearchInput: tìm thấy qua <label> 'Tìm sản phẩm'."); return input; }
    }
  }

  // 3) Dự phòng theo placeholder (nếu có).
  const byPh = findByPlaceholder("Tìm sản phẩm", "(F3) Tìm sản phẩm");
  log("findProductSearchInput: fallback placeholder =", byPh ? "OK" : "KHÔNG THẤY");
  return byPh;
}

// Các selector có thể chứa danh sách gợi ý sản phẩm.
const SUGGESTION_ITEM_SELECTORS = [
  "app-c-product-suggestion .search-result li",
  "app-c-suggestion-product .search-result li",
  ".search-result-suggestion-product li",
  ".autoComplete_wrapper .search-result li",
  ".search-result li",
  ".node-item"
];

// Text của các item RÁC (không phải sản phẩm) mà nhanh.vn hiển thị khi không
// có kết quả / đang tải. Phải loại ra, nếu không sẽ bị tưởng là "có gợi ý".
function isNoResultItem(el) {
  const t = normalize(textOf(el));
  return !t
    || /khong tim thay|khong co (san pham|ket qua|du lieu)|dang tai|loading|no result|empty/.test(t);
}

function getSuggestionItems() {
  for (const sel of SUGGESTION_ITEM_SELECTORS) {
    const items = Array.from(document.querySelectorAll(sel))
      .filter((el) => el.offsetParent !== null && textOf(el)) // chỉ phần tử đang hiển thị
      .filter((el) => !isNoResultItem(el));                   // bỏ "Không tìm thấy sản phẩm"
    if (items.length) return items;
  }
  return [];
}

async function waitForSuggestions(timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (getSuggestionItems().length) return true;
    await sleep(200);
  }
  return getSuggestionItems().length > 0;
}

// Chuẩn hóa text để so khớp (bỏ dấu, thường hóa).
function normalize(s) {
  return (s || "")
    .toLowerCase()
    .replace(/đ/g, "d")                 // 'đ' là ký tự riêng, NFD không tách -> xử lý trước
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Lấy riêng TÊN sản phẩm trong 1 item gợi ý (bỏ phần giá).
function suggestionName(item) {
  // Tên nằm ở <p class="... text-wrap"> (dòng tên), giá ở <p> text-end.
  const nameEl = item.querySelector("p.text-wrap")
    || item.querySelector(".flex-1 p")
    || item.querySelector("p");
  return textOf(nameEl) || textOf(item);
}

// Phát đầy đủ chuỗi sự kiện chuột lên 1 phần tử để Angular/ngb nhận click.
function simulateClick(el) {
  if (!el) return;
  const opts = { bubbles: true, cancelable: true, view: window };
  try { el.dispatchEvent(new PointerEvent("pointerdown", opts)); } catch (_) {}
  el.dispatchEvent(new MouseEvent("mousedown", opts));
  try { el.dispatchEvent(new PointerEvent("pointerup", opts)); } catch (_) {}
  el.dispatchEvent(new MouseEvent("mouseup", opts));
  // Chỉ phát MỘT click event. Không gọi thêm el.click() vì sẽ kích hoạt
  // handler lần thứ hai và có thể làm số lượng sản phẩm tăng gấp đôi.
  el.dispatchEvent(new MouseEvent("click", opts));
}

// Lấy ô SỐ LƯỢNG của một dòng sản phẩm.
// Cấu trúc: td[0]=tên+ảnh, td[1]=SỐ LƯỢNG, td[2]=giá, td[3]=actions.
function getRowQtyInput(row) {
  const tds = Array.from(row.children).filter((c) => c.tagName === "TD");

  // Ưu tiên: input autonumeric trong td thứ 2 (index 1).
  if (tds[1]) {
    const el = tds[1].querySelector("input[autonumeric], input[appautonumericwrapper], input.text-end");
    if (el) return el;
  }

  // Fallback: ô có width ~3rem.
  const inputs = Array.from(row.querySelectorAll("input[autonumeric], input[appautonumericwrapper]"));
  const byWidth = inputs.find((el) => /width:\s*3rem/i.test(el.getAttribute("style") || ""));
  if (byWidth) return byWidth;

  // Fallback cuối: input đầu tiên của dòng.
  return inputs[0] || null;
}

// Set giá bán cho đúng dòng sản phẩm. Chỉ gọi khi giá trích từ đơn khác catalog.
async function setPriceForProduct(productName, price) {
  const row = findProductRow(productName);
  if (!row) {
    log(`setPriceForProduct: không tìm thấy dòng "${productName}".`);
    return false;
  }

  const tds = Array.from(row.children).filter((el) => el.tagName === "TD");
  const priceInput = tds[2]?.querySelector("input[autonumeric], input[appautonumericwrapper], input.text-end");
  if (!priceInput) {
    log(`setPriceForProduct: không tìm thấy ô Giá trong dòng "${productName}".`);
    return false;
  }

  const currentPrice = readNumber(priceInput.value);
  if (currentPrice === Number(price)) {
    log(`setPriceForProduct: giá đã đúng ${price}.`);
    return true;
  }

  log(`setPriceForProduct: "${productName}" giá hiện tại=${priceInput.value}, giá cần đặt=${price}`);
  const ok = await setNumericByPaste(priceInput, price);
  await sleep(300);
  const verified = readNumber(priceInput.value) === Number(price);
  log(`setPriceForProduct: kết quả set=${ok}, xác minh=${verified}, giá cuối="${priceInput.value}"`);
  return ok && verified;
}

// Set số lượng cho đúng dòng chứa sản phẩm có tên khớp; nếu không tìm thấy thì dùng dòng cuối.
async function setQuantityForProduct(productName, qty) {
  const rows = Array.from(document.querySelectorAll("tr.productItem"));
  log(`setQuantityForProduct('${productName}', ${qty}): có ${rows.length} dòng sản phẩm.`);
  if (!rows.length) return false;

  const target = normalize(productName);
  let row = null;

  // Tìm dòng có tên khớp nhất.
  let bestScore = -1;
  for (const r of rows) {
    const nameEl = r.querySelector(".productName");
    const rowName = normalize(textOf(nameEl));
    let score = 0;
    if (rowName === target) score = 100;
    else if (rowName.includes(target) || target.includes(rowName)) score = 50;
    else {
      for (const w of target.split(" ")) if (w.length >= 2 && rowName.includes(w)) score++;
    }
    if (score > bestScore) { bestScore = score; row = r; }
  }

  if (!row) row = rows[rows.length - 1];
  const qtyInput = getRowQtyInput(row);
  if (!qtyInput) { log("setQuantityForProduct: không thấy ô SL trong dòng."); return false; }

  const rowName = textOf(row.querySelector(".productName"));
  log(`-> set SL=${qty} cho dòng "${rowName}". Giá trị hiện tại="${qtyInput.value}"`);
  const setOk = await setNumericByPaste(qtyInput, qty);
  if (!setOk) return false;

  // Quan trọng: VPage/Angular chỉ tính lại tổng hàng khi ô số lượng mất focus.
  // Blur ngay sau khi nhập SL để model được commit trước khi nhập chiết khấu.
  qtyInput.dispatchEvent(new Event("change", { bubbles: true }));
  qtyInput.blur();
  qtyInput.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
  await sleep(700);

  const finalQty = readNumber(qtyInput.value);
  log(`-> đã out-focus ô SL; giá trị cuối="${qtyInput.value}", xác minh=${finalQty === Number(qty)}`);
  return finalQty === Number(qty);
}

// Set giá trị cho ô numeric (chiết khấu/phí ship/số lượng) bằng PASTE,
// thử vài biến thể input và chọn cái cho ra đúng giá trị sau format.
async function setNumericByPaste(el, target) {
  const candidates = [
    String(target),                                        // "18000"
    String(target).replace(/\B(?=(\d{3})+(?!\d))/g, "."),  // "18.000"
    String(target * 10),                                   // "180000"
    String(target * 10).replace(/\B(?=(\d{3})+(?!\d))/g, ".") // "180.000"
  ];

  for (const cand of candidates) {
    log(`setNumericByPaste: thử PASTE "${cand}" (mong muốn ${target})`);
    await pasteIntoNumeric(el, cand);
    await sleep(400);

    // Mô phỏng hover để xem component format/commit ra gì.
    el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    await sleep(600);
    log(`-> sau paste+hover: value="${el.value}"`);

    if (readNumber(el.value) === Number(target)) {
      log(`setNumericByPaste: OK với input "${cand}".`);
      return true;
    }
  }
  log("setNumericByPaste: không biến thể nào ra đúng -> giữ nguyên.");
  return false;
}

// Dán 1 chuỗi vào ô numeric: focus + SELECT (bôi đen bằng el.select()) rồi paste đè.
async function pasteIntoNumeric(el, str) {
  log(`pasteIntoNumeric: focus ô (value hiện tại="${el.value}")`);
  el.focus();
  el.dispatchEvent(new Event("focus", { bubbles: true }));
  await sleep(200);

  // Bôi đen TOÀN BỘ bằng select() (chỉ ăn khi ô có sẵn giá trị).
  try { el.select(); } catch (_) {}
  try { el.setSelectionRange(0, (el.value || "").length); } catch (_) {}
  const selLen = (el.selectionEnd || 0) - (el.selectionStart || 0);
  log(`pasteIntoNumeric: đã select, selectionLength=${selLen}`);
  await sleep(150);

  // CHỈ phát paste event 1 lần (component có _onPasteFunc tự chèn).
  try {
    const dt = new DataTransfer();
    dt.setData("text/plain", str);
    const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
    el.dispatchEvent(ev);
  } catch (_) {}

  await sleep(300);

  // Fallback insertText nếu paste chưa ăn.
  if (readNumber(el.value) !== Number(str.replace(/[^\d]/g, ""))) {
    log(`pasteIntoNumeric: paste event chưa ăn (value="${el.value}") -> fallback insertText.`);
    try { el.select(); } catch (_) {}
    document.execCommand("insertText", false, str);
    await sleep(200);
  }

  // Kích hoạt event để Angular ngModel/formControl nhận giá trị (commit MODEL),
  // nhưng KHÔNG blur/mouseleave (những cái này làm xóa trắng ô).
  el.dispatchEvent(new InputEvent("input", { bubbles: true, data: str, inputType: "insertFromPaste" }));
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  // keyup giả để một số component cập nhật qua (keyup).
  el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "0", keyCode: 48 }));

  await sleep(400);
  log(`pasteIntoNumeric: KẾT value="${el.value}"`);
}

// Đọc số từ chuỗi autonumeric ("2", "2.000", "1,000"...).
function readNumber(s) {
  const d = String(s || "").replace(/[^\d]/g, "");
  return d ? parseInt(d, 10) : NaN;
}

/* ============== LẮNG NGHE MESSAGE ============== */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "COLLECT_MESSAGES") {
    sendResponse(collectMessages(msg.msgCount || 3));
    return false;
  }
  if (msg?.type === "COLLECT_SHOP_ORDER") {
    // Trả về khối đơn hàng nếu 1 trong N tin GẦN NHẤT (mặc định 3) do SHOP gửi
    // đúng định dạng đơn. Chỉ đọc N tin cuối, từ dưới lên.
    const all = readAllMessages();
    const lastN = msg.lastN || 3;
    sendResponse({ orderText: findShopOrderMessage(all, lastN) });
    return false;
  }
  if (msg?.type === "TEST_COLLECT_RECENT_MESSAGES") {
    // Chỉ dùng cho BOX TEST: đối chiếu nội dung raw của từng bubble với extractor production.
    // Không thay đổi logic đọc tin nhắn đang chạy thật.
    const items = Array.from(document.querySelectorAll(".c-msg-item"));
    const all = items.map((item) => {
      const bubble = item.querySelector(".c-msg");
      if (!bubble) return null;
      const rawText = textOf(bubble) || textOf(item);
      const extractedText = extractItemText(item);
      if (!rawText) return null;
      return {
        role: bubble.classList.contains("right") ? "shop" : "customer",
        rawText,
        extractedText,
        messageId: item.id || ""
      };
    }).filter(Boolean);
    const lastN = Math.max(1, Math.min(Number(msg.lastN) || 3, 50));
    sendResponse({ messages: all.slice(-lastN) });
    return false;
  }
  if (msg?.type === "COLLECT_RECENT_MESSAGES") {
    const all = readAllMessages();
    const lastN = Math.max(1, Math.min(Number(msg.lastN) || 3, 50));
    sendResponse({
      messages: all.slice(-lastN).map((m) => ({
        role: m.role,
        sender: m.sender || "",
        text: m.text || ""
      }))
    });
    return false;
  }
  if (msg?.type === "GET_IFRAME_OFFSET") {
    // Chạy ở frame top: tìm iframe tạo đơn (crmadd) và trả vị trí của nó.
    const ifr = document.querySelector("iframe#addOrder, iframe[src*='crmadd']");
    if (ifr) {
      const r = ifr.getBoundingClientRect();
      sendResponse({ x: r.left, y: r.top });
    } else {
      sendResponse({ x: 0, y: 0 });
    }
    return false;
  }
  if (msg?.type === "OPEN_ORDER_TAB") {
    // Đóng popup/nút .btn-close trước, sau đó mới click tab Đơn hàng tự động.
    (async () => {
      const closedBefore = await closeVisibleNoticeCloseButtons(1000);
      const clicked = clickOrderTabStrict();
      const closedAfter = await closeVisibleNoticeCloseButtons(300);
      sendResponse({ clicked, closedBefore, closedAfter });
    })().catch((e) => sendResponse({ clicked: false, error: e?.message || String(e) }));
    return true;
  }
  if (msg?.type === "FILL_FORM") {
    const data = { ...(msg.data || {}), mode: msg.mode || msg.data?.mode || "manual" };
    fillForm(data)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ filled: false, info: "Lỗi điền: " + e.message }));
    return true;
  }
  if (msg?.type === "SAVE_VERIFIED_ORDER") {
    if (!isOrderFrame() || !hasOrderForm()) {
      sendResponse({ saved: false, info: "Không phải frame form đơn hàng." });
      return false;
    }
    if (window.__dsOrderReadyToSave !== true) {
      log("CHẶN SAVE_VERIFIED_ORDER: chưa xác minh số lượng/đơn giá sản phẩm.");
      sendResponse({ saved: false, info: "Chưa xác minh sản phẩm; không cho phép lưu." });
      return false;
    }
    clickSaveButton(45000).then((saved) => sendResponse({ saved }))
      .catch((e) => sendResponse({ saved: false, info: e.message }));
    return true;
  }
});

} // end guard chống nạp trùng (window.__dsFillContentLoaded)