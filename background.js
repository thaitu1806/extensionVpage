// Service worker: điều phối luồng Tự điền.
// 1) Thu thập tin nhắn + khối xác nhận đơn từ các frame.
// 2) Nếu có khối xác nhận đơn -> parse trực tiếp (chính xác, không tốn API).
//    Ngược lại -> gọi DeepSeek phân tích hội thoại.
// 3) Gửi dữ liệu tới frame chứa form để điền.

const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";

// Chặn lên đơn nếu một trong 3 tin nhắn gần nhất có nội dung "Theo dõi vận chuyển".
function normalizeTrackingText(value = "") {
  return String(value).toLowerCase().replace(/đ/g, "d")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ").trim();
}

// Nhận diện template đơn Business Agent; chấp nhận nhãn Số điện thoại, Điện thoại hoặc SĐT.
// Hỗ trợ cả dạng mỗi dòng sản phẩm không ghi SL mà có giá ở cuối (mặc định 1 x mỗi dòng).
function isOrderTemplateMessage(value) {
  const text = String(value || "");
  // Tin xác nhận có nhãn "Địa chỉ giao" không phải template đặt hàng; bỏ qua hoàn toàn khi xét template.
  if (/Địa chỉ\s+giao\b/i.test(text)) return false;
  if (!/(Số điện thoại|Điện thoại|SĐT)\s*:/i.test(text) ||
      !/Sản ?phẩm\s*:/i.test(text)) return false;

  if ((/XÁC NHẬN ĐƠN HÀNG/i.test(text) || /Mã đơn hàng/i.test(text))) return true;
  if (/\d+\s*x\s*\S/i.test(text) ||
      /\bcombo\s+\d+\s*(?:túi|goi|hộp|hop|combo|phần|phan)\b/i.test(text)) return true;

  // Dòng sản phẩm kèm giá VND/VNĐ/đ; không yêu cầu số lượng.
  const productBlock = text.split(/Sản ?phẩm\s*:/i).slice(1).join("Sản phẩm:");
  const beforeNextField = productBlock.split(/\n\s*(?:Phí vận chuyển|Chiết khấu|Tổng|Ghi chú|Hình thức vận chuyển)\s*:/i)[0];
  return /(?:^|\n)\s*[^\n]{3,}?\s[-–]\s*\d{1,3}(?:[.,]\d{3})+\s*(?:VND|VNĐ|đ)\b/im.test(beforeNextField)
    || /(?:^|\n)\s*[^\n]{3,}?\s[-–]\s*\d{4,}\s*(?:VND|VNĐ|đ)\b/im.test(beforeNextField);
}
function hasRecentTrackingInbox(messages) {
  return (Array.isArray(messages) ? messages : []).slice(-3)
    .some((message) => normalizeTrackingText(typeof message === "string" ? message : (message?.text || "")).includes("theo doi van chuyen"));
}

// Chỉ dừng nếu dấu hiệu hậu xử lý/CSKH xuất hiện SAU template đơn hàng gần nhất.
// Tin nhắn được sắp xếp cũ -> mới. Template mới hơn có nghĩa khách vừa gửi/chốt đơn mới,
// không được để tin "đã giao thành công" ở ngay trước đó chặn nhầm đơn mới.
function hasRecentStopPhrase(messages, count = 3) {
  const limit = Math.min(Math.max(parseInt(count, 10) || 3, 1), 50);
  const recent = (Array.isArray(messages) ? messages : []).slice(-limit);
  const stopPhrases = ["theo doi van chuyen", "ma don hang", "thong bao tu bep", "tran trong"];
  let lastStopIndex = -1;
  let lastTemplateIndex = -1;
  let lastStopText = "";

  recent.forEach((message, index) => {
    const raw = typeof message === "string" ? message : (message?.text || "");
    const normalized = normalizeTrackingText(raw);

    // Một tin có đủ cấu trúc template đặt hàng không được tự coi là tin hậu xử lý,
    // kể cả khi trong nội dung có nhãn "Mã đơn hàng".
    if (isOrderTemplateMessage(raw)) {
      lastTemplateIndex = index;
      return;
    }

    if (stopPhrases.some((phrase) => normalized.includes(phrase))) {
      lastStopIndex = index;
      lastStopText = raw;
    }
  });

  if (lastStopIndex >= 0 && lastStopIndex > lastTemplateIndex) {
    blog(`hasRecentStopPhrase: phát hiện tin hậu xử lý mới hơn template trong ${recent.length} tin gần nhất: "${String(lastStopText).slice(0, 180)}".`);
    return true;
  }

  if (lastTemplateIndex >= 0 && lastStopIndex >= 0) {
    blog(`hasRecentStopPhrase: bỏ qua dấu CSKH cũ vì có template đơn hàng mới hơn (stopIndex=${lastStopIndex}, templateIndex=${lastTemplateIndex}).`);
  }
  return false;
}/* ============== PARSE KHỐI XÁC NHẬN ĐƠN ============== */
// Dạng mẫu (từ "Tin nhắn CSKH tự động"):
//   Mã đơn hàng: 869721432
//   Tên người nhận: Huỳnh Hiền
//   Số điện thoại: 0908018663
//   Địa chỉ: ... Phường Tân Sơn Nhì, , Hồ Chí Minh
//   Sản Phẩm: 1 x Cơm cháy Gạo Thường - Cay Vừa - 79,000
//             2 x Cơm cháy Gạo Thường - Siêu Cay - 79,000
//   Phí vận chuyển: 0
//   Chiết khấu: 18,000
//   Tổng: 219,000

function toNumber(s) {
  if (!s) return 0;
  const digits = String(s).replace(/[^\d]/g, "");
  return digits ? parseInt(digits, 10) : 0;
}

// Chuẩn hóa đơn vị tiền tệ trên object trích xuất.
// DeepSeek đôi khi trả "219K" -> 219 (thiếu số 0). Giá sản phẩm sau khi map
// CATALOG là VND đầy đủ (vd 79000), nên nếu một trường tiền NHỎ BẤT THƯỜNG so
// với thang nghìn thì nhân 1000 để khôi phục.
// Quy tắc: coi là tiền thật khi >= 1000; nếu 0 < giá trị < 1000 thì nhân 1000.
function normalizeMoneyFields(obj) {
  if (!obj) return obj;

  const fix = (v) => {
    const n = Number(v) || 0;
    // 0 giữ nguyên (nghĩa là không có / freeship). Chỉ sửa số lẻ < 1000.
    if (n > 0 && n < 1000) return n * 1000;
    return n;
  };

  // Giá từng sản phẩm.
  if (Array.isArray(obj.products)) {
    for (const p of obj.products) {
      if (p && p.price != null) p.price = fix(p.price);
    }
  }
  // Các trường tiền cấp đơn.
  if (obj.shippingFee != null) obj.shippingFee = fix(obj.shippingFee);
  if (obj.totalCOD != null) obj.totalCOD = fix(obj.totalCOD);
  if (obj.discount != null) obj.discount = fix(obj.discount);

  return obj;
}

// Bỏ cấp Quận 2 / Quận 9 cũ khỏi phần hành chính TP.HCM.
// Chỉ xử lý addressRegion (không đụng phần số nhà/đường) và chỉ khi địa chỉ
// có dấu hiệu thuộc TP.HCM/TP Thủ Đức để tránh xóa nhầm địa danh ở nơi khác.
function removeObsoleteHcmDistricts(region, sourceText = "") {
  if (!region) return "";
  const parts = String(region).split(",").map((part) => part.trim()).filter(Boolean);
  const normalize = (value) => String(value || "").toLowerCase()
    .replace(/đ/g, "d")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");

  // Xét cả kết quả chuẩn hóa và địa chỉ nguồn: AI có thể bỏ mất tỉnh hoặc
  // bỏ Quận 2/9 trong kết quả nhưng địa chỉ gốc vẫn xác định rõ TP.HCM.
  const allText = normalize(parts.join(" ") + " " + String(sourceText || ""));
  const isHcm = /hochiminh|tphcm|hcm|saigon|thuduc/.test(allText);
  if (!isHcm) return region;

  // Quận 2 và Quận 9 cũ hiện thuộc TP Thủ Đức.
  // Nhận đủ cách viết: Quận 2, Quan 2, Q2, Q.2, Q 2 (tương tự Quận 9).
  const isOldThuDucDistrict = (part) => {
    const value = normalize(part);
    return /^(quan|q)?[29]$/.test(value);
  };

  let replaced = false;
  const sourceHasOldDistrict = String(sourceText || "").split(",")
    .some((part) => isOldThuDucDistrict(part));
  let cleaned = parts.map((part) => {
    if (isOldThuDucDistrict(part)) {
      replaced = true;
      return "Thành Phố Thủ Đức";
    }
    return part;
  });

  // DeepSeek đôi khi nhận ra phường/tỉnh nhưng bỏ mất Quận 2/9 trong kết quả.
  // Nếu địa chỉ gốc có Quận 2/9 và kết quả chuẩn hóa xác định TP.HCM,
  // khôi phục cấp Thành Phố Thủ Đức vào giữa phường và tỉnh.
  if (sourceHasOldDistrict && !cleaned.some((part) => /^(thanhpho)?thuduc$/.test(normalize(part)))) {
    if (cleaned.length >= 2) {
      cleaned.splice(cleaned.length - 1, 0, "Thành Phố Thủ Đức");
      replaced = true;
    }
  }

  // Tránh lặp TP Thủ Đức nếu dữ liệu đã có sẵn.
  const hasThuDuc = cleaned.some((part) => /^(thanhpho)?thuduc$/.test(normalize(part)));
  const result = hasThuDuc
    ? cleaned.filter((part, index) => !(/^(thanhpho)?thuduc$/.test(normalize(part)) && index !== cleaned.findIndex((x) => /^(thanhpho)?thuduc$/.test(normalize(x)))))
    : cleaned;

  const output = result.join(", ").replace(/\s{2,}/g, " ").trim();
  if (replaced) {
    blog(`Đã chuyển địa giới Quận 2/9 cũ sang Thành Phố Thủ Đức: "${region}" -> "${output}"`);
  }
  return output;
}
function cleanAddress(addr) {
  return String(addr || "")
    .replace(/,\s*(?:vi[eệ]t\s*nam|vn)\s*$/iu, "") // bỏ quốc gia ở cuối trước khi xác định cấp địa chỉ
    .replace(/\s*,\s*,\s*/g, ", ") // bỏ dấu phẩy rỗng ", ,"
    .replace(/\s{2,}/g, " ")
    .replace(/^,|,$/g, "")
    .trim();
}

// Tách "địa chỉ đầy đủ" thành phần chi tiết (đường/nhà) và phần hành chính.
// Ví dụ: "Dc 304/10/12a tân kỳ..., Phường Tân Sơn Nhì, Hồ Chí Minh"
//   -> address = "Dc 304/10/12a tân kỳ..."
//      addressRegion = "Phường Tân Sơn Nhì, Hồ Chí Minh"
// Chuyển nội dung trong ngoặc đơn của địa chỉ sang ghi chú khách hàng,
 // thay vì làm mất thông tin chỉ đường do khách cung cấp.
function moveAddressParenthesesToNote(data) {
  if (!data || typeof data !== "object") return data;
  const notes = [];
  const cleanPart = (value) => String(value || "")
    .replace(/\(([^()]*)\)/g, (_, note) => {
      const text = String(note || "").trim();
      if (text) notes.push(text);
      return " ";
    })
    .replace(/\s*,\s*,\s*/g, ", ")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+,/g, ",")
    .replace(/,\s*$/g, "")
    .trim();
  data.address = cleanPart(data.address);
  data.addressRegion = cleanPart(data.addressRegion);
  if (notes.length) {
    const existing = String(data.note || "").trim();
    const uniqueNotes = [...new Set(notes)];
    data.note = [existing, ...uniqueNotes].filter(Boolean).join("; ");
  }
  return data;
}

// Các phường mới thuộc Quy Nhơn (Gia Lai) mặc định dùng địa chỉ hành chính 2 cấp:
// Phường Quy Nhơn, Quy Nhơn Đông/Tây/Nam/Bắc. Nếu đầu vào có 3 cấp,
// bỏ cấp trung gian và giữ nguyên tên "Quy Nhơn" (không đổi thành "Qui Nhơn").
// Các địa chỉ Quy Nhơn khác vẫn áp dụng quy tắc cũ: 3 cấp dùng "Qui Nhơn".
function normalizeAddressPlaceNames(data) {
  if (!data || typeof data !== "object") return data;
  const region3 = String(data.addressRegion || "").trim();
  const parts = region3.split(",").map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return data;

  const ward = parts[0].replace(/^(?:phường|p\.?)[ ]*/iu, "").trim();
  const normalizedWard = ward.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const quyNhonNewWards = new Set([
    "quy nhon",
    "quy nhon dong",
    "quy nhon tay",
    "quy nhon nam",
    "quy nhon bac"
  ]);

  if (quyNhonNewWards.has(normalizedWard) && parts.length >= 2) {
    data.addressRegion = [parts[0], parts[parts.length - 1]].join(", ");
    if (data.addressRegion2) data.addressRegion2 = data.addressRegion;
    blog(`Địa chỉ thuộc phường mới Quy Nhơn; tự chuyển về 2 cấp: "${data.addressRegion}".`);
    return data;
  }

  if (parts.length >= 3) {
    data.addressRegion = region3.replace(/quy\s+nh[oơ]n/giu, "Qui Nhơn");
  }
  return data;
}

// Bổ sung tỉnh/thành Hồ Chí Minh khi khách chỉ ghi Phường + Quận/Huyện
// thuộc địa bàn TP.HCM. Không tự thêm cho địa chỉ 1 cấp hoặc địa danh ngoài danh sách.
function appendMissingHcmProvince(data) {
  if (!data || typeof data !== "object") return data;
  const hcmDistricts = [
    "thanh pho thu duc", "quan 1", "quan 2", "quan 3", "quan 4", "quan 5",
    "quan 6", "quan 7", "quan 8", "quan 9", "quan 10", "quan 11", "quan 12",
    "quan binh thanh", "quan go vap", "quan phu nhuan", "quan tan binh",
    "quan tan phu", "quan binh tan", "huyen binh chanh", "huyen can gio",
    "huyen cu chi", "huyen hoc mon", "huyen nha be"
  ];
  const norm = (value) => String(value || "").toLowerCase()
    .replace(/đ/g, "d").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();

  for (const key of ["addressRegion", "addressRegion2"]) {
    const value = String(data[key] || "").trim();
    if (!value) continue;
    const parts = value.split(",").map((part) => part.trim()).filter(Boolean);
    if (parts.length !== 2) continue;
    const ward = norm(parts[0]);
    const district = norm(parts[1]);
    const hasWard = /^(phuong|xa|thi tran)\s+/.test(ward);
    const isHcmDistrict = hcmDistricts.includes(district);
    const alreadyHasProvince = /ho chi minh|tp hcm|hcm|sai gon/.test(norm(value));
    if (hasWard && isHcmDistrict && !alreadyHasProvince) {
      data[key] = value + ", Hồ Chí Minh";
      blog(`Đã bổ sung tỉnh/thành còn thiếu cho địa chỉ TP.HCM: ${key}="${data[key]}"`);
    }
  }
  return data;
}

function splitAddress(full) {
  if (!full) return { address: "", addressRegion: "" };

  // Chuẩn hóa phường/quận viết tắt có dấu phẩy:
  // "... P.5, Q.3" hoặc "... P5, Q3" -> "... Phường 5, Quận 3".
  // Chỉ khớp cụm P + số, Q + số ở cuối địa chỉ hoặc trước dấu phẩy tiếp theo.
  full = full.replace(
    /\bp\.?\s*(\d+)\s*,\s*q\.?\s*(\d+)(?=\s*(?:,|$))/i,
    "Phường $1, Quận $2"
  );

  // Tách cụm phường + quận viết liền ở cuối địa chỉ:
  // "231/83/12L đường Bá Trạc p1q8" -> "... đường Bá Trạc, Phường 1, Quận 8"
  // Hỗ trợ số bất kỳ (p1q10, p12q5), có/không có dấu chấm hoặc khoảng trắng.
  // Chỉ khớp khi cụm hành chính nằm cuối chuỗi hoặc ngay trước dấu phẩy.
  full = full.replace(
    /\s+p\.?\s*(\d+)\s*q\.?\s*(\d+)(?=\s*(?:,|$))/i,
    ", Phường $1, Quận $2"
  );

  const parts = full.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length <= 1) return { address: full, addressRegion: "" };

  // Tách phường/xã bị viết liền với số nhà/đường, ví dụ:
  // "94/7a Quang Trung xã Hóc Môn, Tp. HCM".
  const inlineWard = parts[0].match(/^(.*?)(?:\s+)((?:phường|xã|thị trấn)\s+.+)$/i);
  if (inlineWard && inlineWard[1].trim() && inlineWard[2].trim()) {
    parts[0] = inlineWard[2].trim();
    parts.unshift(inlineWard[1].trim());
  }

  // Phần hành chính CHUẨN nằm ở CUỐI, mỗi cụm bắt đầu bằng từ loại địa giới.
  const startsWithType = (p) =>
    /^(phường|xã|quận|huyện|thị trấn|thị xã|thành phố|tỉnh|tp\.?|p(?=\.)|q(?=\.)|tt\.?)(?=\s|$|[.,])/i.test(p); // KHÔNG dùng \b: "phố"/"xã" kết thúc bằng ký tự có dấu, \b không tạo ranh giới

  // Quét từ cuối lên: gom các cụm liên tiếp thuộc hành chính.
  // Cụm cuối cùng (tên tỉnh) có thể không có từ loại -> luôn tính là hành chính.
  let idx = parts.length; // vị trí bắt đầu phần hành chính
  for (let i = parts.length - 1; i >= 1; i--) {
    const isLast = i === parts.length - 1;
    if (startsWithType(parts[i]) || isLast) {
      idx = i;
    } else {
      break;
    }
  }

  // Nếu không tách được (idx vẫn ở cuối), lấy tối đa 3 cụm cuối làm hành chính.
  if (idx === parts.length) idx = Math.max(1, parts.length - 3);

  const address = parts.slice(0, idx).join(", ").trim();
  const addressRegion = parts.slice(idx).join(", ").trim();
  return { address: address || full, addressRegion };
}

// Parse khối sản phẩm, hỗ trợ:
//  "+ 2 x Cơm cháy Gạo Thường - Siêu Cay (250g)"   (format mới, không giá)
//  "1 x Cơm cháy Gạo Thường - Cay Vừa - 79,000"     (format cũ, có giá cuối)
function parseProductLines(block) {
  const products = [];
  if (!block) return products;

  // Shop đôi khi ghi số lượng ở cuối tên: "Gạo Thường (Không Cay) 250g x 3 túi".
  // Chuẩn hóa sang format catalog trước khi áp dụng bộ parser chung.
  let normalizedBlock = block.replace(
    /(?:Cơm\s*cháy\s*)?Gạo\s*Thường\s*\((Cay\s*Vừa|Siêu\s*Cay|Không\s*Cay)\)\s*\d+\s*g\s*x\s*(\d+)\s*túi\b/gi,
    (_, flavor, qty) => "\n" + qty + " x Cơm cháy Gạo Thường - " + flavor.replace(/\s+/g, " ").trim()
  );

  // Chuẩn hóa số lượng dạng "N túi ..." và combo dạng "N Combo M túi ...".
  // Ví dụ: "3 Combo 3 túi Tên SP (9 túi)" -> "9 x Tên SP".
  // Bỏ các dòng thông tin tổng hợp/metadata bị đặt nhầm bên trong khối
  // "Sản phẩm". Không giới hạn sản phẩm phải có trong CATALOG vì vẫn cần
  // giữ tương thích với tên mới hoặc sản phẩm chưa khai báo catalog.
  const isNonProductLine = (line) => {
    const value = String(line || "").trim().replace(/^[-–•]+\s*/, "");
    if (!value) return true;
    return /^(?:tổng(?: tiền hàng| thanh toán)?|thành tiền|chiết khấu|giảm giá|phí vận chuyển|phí ship|vận chuyển|hình thức(?: vận chuyển| thanh toán)?|người nhận|tên người nhận|số điện thoại|điện thoại|địa chỉ(?: giao hàng)?|ghi chú|mã đơn hàng|payment|shipping|subtotal|total|discount)\s*[:：]/i.test(value);
  };

  normalizedBlock = normalizedBlock.split(/\r?\n/).filter((line) => !isNonProductLine(line)).map((line) => {
    const value = line.trim();
    if (!value) return line;
    if (/^\+?\s*\d+\s*[x*]\s*\S/i.test(value)) return line;

    const comboMatch = value.match(/^(\d+)\s*combo\s*(\d+)\s*(túi|goi|gói|hộp|hop|phần|phan)\s+(.+)$/i);
    if (comboMatch) {
      const totalQty = parseInt(comboMatch[1], 10) * parseInt(comboMatch[2], 10);
      let productText = comboMatch[4].trim();
      productText = productText.replace(/\s*\(\s*\d+\s*(?:túi|goi|gói|hộp|hop|phần|phan)\s*\)\s*$/i, "").trim();
      return totalQty + " x " + productText;
    }

    const packMatch = value.match(/^(\d+)\s*(túi|goi|gói|hộp|hop|phần|phan)\s+(.+)$/i);
    if (packMatch) return parseInt(packMatch[1], 10) + " x " + packMatch[3].trim();

    // Mỗi dòng sản phẩm không ghi số lượng mặc định là 1 x.
    return "1 x " + value;
  }).join("\n");

  // Tách thành từng "đơn vị" bắt đầu bằng [+ optional] SL x ...
  // Dùng lookahead tới điểm bắt đầu dòng sản phẩm kế tiếp (hoặc hết chuỗi).
  const unitRe = /\+?\s*(\d+)\s*x\s*([\s\S]*?)(?=(?:\+?\s*\d+\s*x\s)|$)/gi;
  let m;
  while ((m = unitRe.exec(normalizedBlock)) !== null) {
    const qty = parseInt(m[1], 10);
    let rest = (m[2] || "").trim();
    if (!rest) continue;

    // Phòng trường hợp nội dung dán là một dòng dài: cắt phần sản phẩm ngay khi
    // gặp nhãn trường đơn tiếp theo, để giá "(60,000)" không bị xem là nằm giữa
    rest = rest.replace(/\s+(?=(?:Phí vận chuyển|Chiết khấu|Tổng(?: thanh toán)?|Ghi chú|Vận chuyển|Hình thức vận chuyển|Người nhận|Tên người nhận|Số điện thoại|Địa chỉ)\s*:)[\s\S]*$/i, "").trim();
    if (!rest) continue;

    // Nếu có " - <số tiền>" (format cũ) thì tách ra làm giá. Cho phép giá đứng
    // ở CUỐI phần tên HOẶC ngay trước dấu phân cách sản phẩm kế (; ,) để xử lý    // nhiều sản phẩm có giá nằm trên cùng một dòng.
    let price = 0;
    // Ưu tiên bắt giá ghi trong ngoặc ở bất kỳ vị trí nào của phần sản phẩm,
    // phòng trường hợp văn bản dán có ký tự/dấu câu dư ở cuối.
    const priceM = rest.match(/\(\s*(\d{1,3}(?:[.,]\d{3})+|\d{4,})\s*\)/)
      || rest.match(/\s[-–]\s*(\d{1,3}(?:[.,]\d{3})+|\d{4,})(?:\s*(?:VND|VNĐ|đ))?(?=\s|[;,]|$)/i);
    let priceExplicit = false;
    if (priceM) {
      price = toNumber(priceM[1]);
      priceExplicit = price > 0;
      rest = rest.slice(0, priceM.index).trim();
    }

    // Bỏ dấu phẩy/chấm/chấm phẩy cuối dòng thừa.
    const name = rest.replace(/[.,;]\s*$/, "").trim();
    // Phòng trường hợp metadata xuất hiện cùng dòng với số lượng hoặc bị
    // parser gom vào sau một sản phẩm hợp lệ.
    if (!name || isNonProductLine(name)) continue;
    products.push({ quantity: qty || 1, name, price, priceExplicit });
  }
  return products;
}

// Tách sản phẩm TRỰC TIẾP từ hội thoại bằng JS Regex (không qua AI).
// Mục đích: giữ NGUYÊN VĂN dòng gạo/vị cay khách-shop chốt, tránh DeepSeek tự
// "suy diễn" đổi "Thường" <-> "Lứt". Trả [{quantity,name,price}] hoặc [].
//
// messages: mảng chuỗi dạng "(SHOP) tên: nội dung" / "(KHÁCH) tên: nội dung".
// Chiến lược: duyệt từ tin MỚI NHẤT -> cũ, lấy tin ĐẦU TIÊN parse ra >=1 sản
// phẩm. Ưu tiên tin có nhiều dòng "N x ..." (danh sách chốt đơn).
function extractProductsFromMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) return [];

  // Mẫu 1 dòng sản phẩm: [+] <số> [x|X|*] <tên...>. Bắt buộc có "x/X/*" giữa
  // số và tên để tránh nhầm số điện thoại/tiền.
  const lineHasProduct = /\+?\s*\d+\s*[x*]\s*\S/i;

  for (let i = messages.length - 1; i >= 0; i--) {
    const raw = messages[i] || "";
    // Bỏ tiền tố "(SHOP) tên:" / "(KHÁCH) tên:" nếu có, lấy phần nội dung.
    const body = raw.replace(/^\s*\((?:SHOP|KHÁCH)\)[^:]*:\s*/i, "");
    if (!lineHasProduct.test(body)) continue;

    // Chuẩn hóa "*" -> "x" để parseProductLines (vốn bắt "N x ...") dùng được.
    const normalized = body.replace(/(\d+)\s*\*\s*/g, "$1 x ");
    const products = parseProductLines(normalized);
    if (products.length) return products;
  }
  return [];
}

// Địa chỉ có CẦN DeepSeek chuẩn hóa không?
// Không cần nếu addressRegion đã rõ (chứa Phường/Xã + có ít nhất 2 cụm phân tách).
function addressNeedsAI(extracted) {
  const region = extracted.addressRegion || "";
  const parts = region.split(",").map((s) => s.trim()).filter(Boolean);
  const hasWard = /(phường|xã|thị trấn)(?=\s|,|$)/i.test(region);
  const hasProvinceLike = parts.length >= 2; // có ít nhất Phường + Tỉnh

  // Phát hiện nhiều cấp hành chính bị nối liền trong cùng một cụm,
  // ví dụ "xã Lình Huỳnh huyện Hòn Đất Kiên Giang".
  // Trường hợp này không được coi là địa chỉ đã chuẩn chỉ vì có từ "xã".
  const adminType = "(?:phường|xã|thị trấn|quận|huyện|thị xã|thành phố|tỉnh)";
  const hasConcatenatedAdminLevels = parts.some((part) =>
    new RegExp(adminType + "\\s+.+\\s+" + adminType + "\\s+", "i").test(part)
  );
  const wardCount = (region.match(/\b(?:phường|xã|thị trấn)\b/gi) || []).length;
  const duplicatedWard = wardCount > 1;

  // Dấu hiệu "thập cẩm" ở phần detail: viết tắt c/c, nhiều từ không dấu chuẩn...
  const detail = extracted.address || "";
  const messy = /\bp\b|\bq\d|\bc\/c\b|\btp\b/i.test(detail) && !hasWard;

  // Cần AI nếu thiếu cấp, địa chỉ nối liền nhiều cấp, bị lặp phường/xã,
  // hoặc phần chi tiết có dấu hiệu lộn xộn.
  if (!hasWard || !hasProvinceLike || hasConcatenatedAdminLevels || duplicatedWard) return true;
  if (messy) return true;
  return false;
}

// Tạo địa chỉ 2 cấp từ 3 cấp bằng JS: bỏ cụm Quận/Huyện ở giữa, giữ Phường + Tỉnh.
function buildTwoLevelRegion(region3) {
  if (!region3) return "";
  const parts = region3.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length <= 2) return region3;
  // parts = [Phường, Quận/Huyện, ..., Tỉnh] -> giữ đầu (phường) + cuối (tỉnh).
  return [parts[0], parts[parts.length - 1]].join(", ");
}

// Chuẩn hóa bỏ dấu để so khớp tên tỉnh linh hoạt.
function normVN(s) {
  return (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

// Địa chỉ có thuộc "nhóm HCM" (HCM hoặc tỉnh lân cận cấu hình) không?
function isHcmLikeRegion(regionText, hcmProvinces) {
  const r = normVN(regionText);
  // Luôn tính HCM.
  if (/ho chi minh|tp hcm|\bhcm\b|sai gon/.test(r)) return true;
  // Các tỉnh lân cận do người dùng cấu hình (ngăn cách dấu phẩy).
  const list = (hcmProvinces || "").split(",").map((x) => normVN(x)).filter(Boolean);
  for (const prov of list) {
    if (prov && r.includes(prov)) return true;
  }
  return false;
}

function parseOrderConfirmation(text, preferLastFields = false) {
  if (!text) return null;

  // Chuẩn hóa: bỏ gạch đầu dòng "- ", chèn xuống dòng trước các nhãn đã biết.
  // Hỗ trợ cả 2 format: "[XÁC NHẬN ĐƠN HÀNG]" và "Em gửi đơn...".
  let t = text
    .replace(/\s*[-–]\s*(Số điện thoại)/gi, "\nSố điện thoại")
    .replace(/\s*[-–]\s*(Địa chỉ(?: giao hàng)?)/gi, "\n$1")
    .replace(/\s*[-–]\s*(Sản ?phẩm)/gi, "\nSản phẩm")
    .replace(/\s*[-–]\s*(Tổng tiền hàng|Tổng thanh toán|Chiết khấu|Phí vận chuyển)/gi, "\n$1")
    .replace(/\s*[-–]\s*(Hình thức thanh toán)/gi, "\nHình thức thanh toán")
    .replace(/Mã đơn hàng\s*:/i, "\nMã đơn hàng:")
    .replace(/Tên người nhận\s*:/i, "\nTên người nhận:")
    .replace(/Số điện thoại\s*:/i, "\nSố điện thoại:")
    .replace(/Địa chỉ giao hàng\s*:/i, "\nĐịa chỉ:")
    .replace(/Địa chỉ\s*:/i, "\nĐịa chỉ:")
    .replace(/Sản ?[Pp]hẩm\s*:/i, "\nSản phẩm:")
    .replace(/Tổng tiền hàng\s*:/i, "\nTổng tiền hàng:")
    .replace(/Phí vận chuyển\s*:/i, "\nPhí vận chuyển:")
    .replace(/Chiết khấu\s*:/i, "\nChiết khấu:")
    .replace(/Tổng thanh toán\s*\(COD\)\s*:/i, "\nTổng:")
    .replace(/Tổng thanh toán\s*:/i, "\nTổng:")
    .replace(/Tổng\s*:/i, "\nTổng:")
    .replace(/Hình thức thanh toán\s*:/i, "\nHình thức thanh toán:")
    .replace(/Theo dõi vận chuyển\s*:/i, "\nTheo dõi vận chuyển:")
    .replace(/Ghi chú\s*:/i, "\nGhi chú:")
    .replace(/(?<!Tên )Người nhận\s*:/i, "\nTên người nhận:")
    .replace(/(?<!Phí )Vận chuyển\s*:/i, "\nVận chuyển:");

  const grab = (label, stopLabels) => {
    // Các nhãn hiện tại là chuỗi cố định, không chứa ký tự đặc biệt của RegExp.
    // Escape backslash đúng trong JS string để RegExp nhận \s và [\s\S].
    const stop = stopLabels.join("|");
    const re = new RegExp(label + "\\s*([\\s\\S]*?)(?=\\n(?:" + stop + ")|$)", "ig");
    const matches = [...t.matchAll(re)];
    return matches.length
      ? matches[preferLastFields ? matches.length - 1 : 0][1].trim()
      : "";
  };

  const STOPS = ["Mã đơn hàng:", "Tên người nhận:", "Số điện thoại:", "Địa chỉ:",
    "Sản phẩm:", "Tổng tiền hàng:", "Phí vận chuyển:", "Chiết khấu:", "Tổng:",
    "Hình thức thanh toán:", "Vận chuyển:", "Theo dõi vận chuyển:", "Ghi chú:"];

  const name = grab("Tên người nhận:", STOPS);
  const phoneRaw = grab("Số điện thoại:", STOPS);
  const addressRaw = grab("Địa chỉ:", STOPS);
  // Nhận diện độc lập hai placeholder để một trường "cũ" không làm mất trường mới.
  const preservePhone = /^cũ$/i.test(phoneRaw.trim());
  const preserveAddress = /^cũ$/i.test(addressRaw.trim());
  const preserveCustomerFields = preservePhone && preserveAddress;
  const phone = preservePhone ? "" : (phoneRaw.match(/\d[\d\s.]{7,}/) || [""])[0].replace(/[^\d]/g, "");
  let fullAddress = cleanAddress(preserveAddress ? "" : addressRaw);
  // Bỏ SĐT bị lặp (có thể ở đầu hoặc giữa).
  if (phone) {
    fullAddress = fullAddress.replace(new RegExp(phone, "g"), " ");
  }
  fullAddress = cleanAddress(fullAddress);

  // Tách địa chỉ chi tiết (đường/nhà) và phần hành chính (Phường/Xã, Quận/Huyện, Tỉnh).
  const { address, addressRegion: rawAddressRegion } = splitAddress(fullAddress);
  const addressRegion = removeObsoleteHcmDistricts(rawAddressRegion);
  if (addressRegion !== rawAddressRegion) {
    blog(`Đã tiền xử lý địa chỉ hành chính cũ: "${rawAddressRegion}" -> "${addressRegion}"`);
  }

  const productsBlock = grab("Sản phẩm:", STOPS);
  blog("DIAG parseOrderConfirmation: productsBlock =", JSON.stringify(productsBlock));
  const products = parseProductLines(productsBlock);
  blog("DIAG parseOrderConfirmation: products =", JSON.stringify(products));

  // Các tin nhắn chat tiếp theo có thể nằm ngay sau "Tổng: 279,000"
  // và chứa SĐT. Không được gom tất cả chữ số trong cả đoạn (sẽ thành
  // 2790000939790038). Chỉ parse token tiền đầu tiên sau mỗi nhãn.
  const grabMoney = (label) => {
    const raw = grab(label, STOPS);
    const firstAmount = raw.match(/\d[\d.,]*/);
    return firstAmount ? toNumber(firstAmount[0]) : 0;
  };
  const shippingFee = grabMoney("Phí vận chuyển:");
  const discount = grabMoney("Chiết khấu:");
  const totalCOD = grabMoney("Tổng:");
  const paymentMethod = grab("Hình thức thanh toán:", STOPS);
  const rawNote = grab("Ghi chú:", STOPS);
  // "Không" nghĩa là khách không để lại ghi chú; không điền chữ này vào textarea.
  const note = /^không\s*[.!]?$/i.test(rawNote.trim()) ? "" : rawNote.trim();

  // Nếu không bắt được gì cốt lõi thì coi như thất bại.
  if (!phone && !products.length) return null;

  return {
    name,
    phone,
    address,
    addressRegion,
    preserveCustomerFields,
    preservePhone,
    preserveAddress,
    products,
    shippingFee,
    discount,
    totalCOD,
    paymentMethod,
    note,
    _source: "confirmation"
  };
}

/* ============== DEEPSEEK ============== */

function buildPrompt(messages, catalog) {
  const catalogText = catalog
    ? `\n\nDANH MỤC SẢN PHẨM CHUẨN (CATALOG) - ánh xạ tên khách/shop nói về đúng tên trong danh mục nếu khớp:\n${catalog}`
    : "";

  return `Bạn trích xuất thông tin ĐƠN HÀNG ĐÃ CHỐT từ hội thoại chat bán hàng tiếng Việt (Facebook/Zalo).
Mỗi dòng có nhãn (SHOP) hoặc (KHÁCH). Thông tin SĐT và địa chỉ thường do KHÁCH cung cấp;
sản phẩm/giá/tổng tiền thường do SHOP chốt. Lấy thông tin ở các tin GẦN NHẤT (cuối danh sách).

Trả về DUY NHẤT JSON hợp lệ (không markdown):
{
  "name": "tên khách",
  "phone": "chuỗi số điện thoại",
  "address": "địa chỉ chi tiết: số nhà, đường, tổ/ấp (KHÔNG gồm phường/xã/quận/huyện/tỉnh)",
  "addressRegion": "phần hành chính: Phường/Xã, Quận/Huyện, Tỉnh/Thành phố (địa chỉ mới sau sáp nhập nếu có)",
  "products": [ { "quantity": số, "name": "tên sản phẩm chuẩn", "price": số } ],
  "shippingFee": số,
  "totalCOD": số (tổng cuối gồm phí ship),
  "note": ""
}

Quy tắc giá sản phẩm rất quan trọng:
- price chỉ là ĐƠN GIÁ của MỘT sản phẩm, chỉ lấy khi hội thoại ghi rõ giá ngay trên cùng dòng sản phẩm hoặc gắn trực tiếp với tên sản phẩm.
- TUYỆT ĐỐI KHÔNG lấy tổng tiền đơn, tổng COD, số tiền thanh toán, hoặc tự chia tổng COD cho số lượng để suy ra price.
- Nếu chỉ có tổng đơn/COD mà không có đơn giá rõ ràng, để price = 0; extension sẽ dùng giá CATALOG.
- Ví dụ: "3 x Sản phẩm A - 73.000 VND" => quantity=3, price=73000; "Tổng: 219.000 VND" KHÔNG phải price.
Quy tắc tiền khác: '219K' hoặc '219k' = 219000; bỏ dấu phẩy/chấm phân cách; 'freeship'/'FREESHIP' => shippingFee = 0.
Nếu không chắc, để '' hoặc 0. products = [] nếu không rõ.${catalogText}

HỘI THOẠI (cũ -> mới):
${messages.join("\n")}`;
}

async function callDeepSeek({ apiToken, model, messages, catalog }) {
  const body = {
    model: model || "deepseek-chat",
    messages: [
      { role: "system", content: "Bạn chỉ trả lời bằng JSON hợp lệ." },
      { role: "user", content: buildPrompt(messages, catalog) }
    ],
    temperature: 0,
    response_format: { type: "json_object" }
  };

  const resp = await fetch(DEEPSEEK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiToken },
    body: JSON.stringify(body)  });
  if (!resp.ok) {
    const tx = await resp.text().catch(() => "");
    throw new Error(`DeepSeek API ${resp.status}: ${tx.slice(0, 200)}`);
  }
  const data = await resp.json();
  saveUsage(data?.usage, model);
  const content = data?.choices?.[0]?.message?.content || "";
  const parsed = parseJsonLoose(content);
  parsed._source = "deepseek";
  return parsed;
}

// Dùng DeepSeek chuẩn hóa địa chỉ "thập cẩm" -> cấu trúc rõ ràng.
// Trả về { detail, ward, district, province } để extension ghép linh hoạt
// (thử 3 cấp trước, 2 cấp sau).
async function normalizeAddressWithAI({ apiToken, model, rawAddress }) {
  const prompt = `Bạn chuẩn hóa địa chỉ giao hàng tiếng Việt (có thể viết tắt, lộn xộn, thiếu dấu).

Địa chỉ gốc: "${rawAddress}"

Trả về DUY NHẤT JSON:
{
  "detail": "toàn bộ phần địa chỉ không phải cấp hành chính: số nhà, đường, thôn/ấp/khu phố/tổ dân phố, tòa nhà/chung cư/ngõ/hẻm; giữ nguyên tất cả thành phần này, KHÔNG tự chuyển thôn/ấp thành xã/phường",
  "ward": "Phường/Xã/Thị trấn thực sự (ghi đầy đủ tên và tiền tố; KHÔNG lấy tên thôn/ấp/khu phố làm xã/phường)",
  "district": "Quận/Huyện/Thành phố/Thị xã thực sự; để '' nếu không xác định hoặc địa chỉ 2 cấp không có cấp này",
  "province": "Tỉnh/Thành phố trực thuộc TW"
}

QUY TẮC BẮT BUỘC:
- Bảo toàn từng thành phần địa danh trong địa chỉ gốc. Không được tự ý xóa, gộp, đổi thứ tự hoặc bỏ qua bất kỳ tên riêng nào.
- Phải phân biệt địa danh thôn/ấp/khu phố/tổ dân phố với đơn vị hành chính xã/phường. Tên địa danh đứng đầu KHÔNG mặc nhiên là xã/phường.
- Chỉ đưa một thành phần vào ward khi có căn cứ rõ ràng đó là tên đơn vị xã/phường/thị trấn; không suy luận chỉ dựa vào vị trí của nó trong chuỗi.
- Nếu một tên là thôn/ấp/khu phố/tổ dân phố thì giữ nguyên trong detail, kể cả khi nó đứng trước xã, huyện và tỉnh.
- Nếu không chắc cấp hành chính của một thành phần, không nâng nó thành xã/phường hoặc huyện; giữ tên đó trong detail và ghi rõ không xác định thay vì đoán.
- 'p'/'P.' = Phường, 'x' = Xã, 'q'/'Q.' = Quận, 'h' = Huyện, 'tp' = Thành phố, 'c/c' = chung cư, 'đ'/'đường' = đường. Chỉ áp dụng viết tắt khi ngữ cảnh đủ rõ.
- Chuẩn hóa chính tả/hoa thường nhưng phải giữ nguyên tên riêng và đầy đủ mọi thành phần.
- Chỉ dùng thông tin có trong địa chỉ gốc hoặc kiến thức địa giới đáng tin cậy; KHÔNG bịa đơn vị hành chính.
- Ví dụ bắt buộc: "Xuân Đông, Vạn Hưng, Vạn Ninh, Khánh Hòa" -> detail="Xuân Đông", ward="Xã Vạn Hưng", district="Huyện Vạn Ninh", province="Khánh Hòa". KHÔNG được trả ward="Xã Xuân Đông" hoặc bỏ "Vạn Hưng".
- Ví dụ: "84/9 Quang Trung, Lộc Thọ, Nha Trang, Khánh Hòa" -> detail="84/9 Quang Trung", ward="Phường Lộc Thọ", district="Thành phố Nha Trang", province="Khánh Hòa".
- Chỉ để district = '' khi địa chỉ gốc thực sự không nêu cấp quận/huyện/thành phố/thị xã.`;

  const resp = await fetch(DEEPSEEK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiToken },
    body: JSON.stringify({
      model: model || "deepseek-chat",
      messages: [
        { role: "system", content: "Bạn chỉ trả lời bằng JSON hợp lệ." },
        { role: "user", content: prompt }
      ],
      temperature: 0,
      response_format: { type: "json_object" }
    })
  });
  if (!resp.ok) {
    const tx = await resp.text().catch(() => "");
    throw new Error(`DeepSeek address ${resp.status}: ${tx.slice(0, 150)}`);
  }
  const data = await resp.json();
  saveUsage(data?.usage, model);
  const content = data?.choices?.[0]?.message?.content || "";
  return parseJsonLoose(content);
}

// Lưu thông tin usage của lần gọi gần nhất + cộng dồn tổng.
function saveUsage(usage, model) {
  if (!usage) return;
  chrome.storage.local.get({ usageTotal: { prompt: 0, completion: 0, total: 0, calls: 0 } }, (st) => {
    const t = st.usageTotal;
    const last = {
      model: model || "",
      prompt_tokens: usage.prompt_tokens || 0,
      completion_tokens: usage.completion_tokens || 0,
      total_tokens: usage.total_tokens || 0,
      at: new Date().toISOString()
    };
    const usageTotal = {
      prompt: t.prompt + last.prompt_tokens,
      completion: t.completion + last.completion_tokens,
      total: t.total + last.total_tokens,
      calls: t.calls + 1
    };
    chrome.storage.local.set({ lastUsage: last, usageTotal });
  });
}

// Kiểm tra token + lấy số dư tài khoản DeepSeek.
async function checkAccount(apiToken) {
  if (!apiToken) return { ok: false, error: "Chưa nhập API Token." };
  try {
    const resp = await fetch("https://api.deepseek.com/user/balance", {
      method: "GET",
      headers: { Authorization: "Bearer " + apiToken, Accept: "application/json" }
    });
    if (resp.status === 401) return { ok: false, live: false, error: "Token không hợp lệ (401)." };
    if (!resp.ok) {
      const tx = await resp.text().catch(() => "");
      return { ok: false, error: `HTTP ${resp.status}: ${tx.slice(0, 120)}` };
    }
    const data = await resp.json();
    return {
      ok: true,
      live: true,
      isAvailable: !!data.is_available,
      balances: Array.isArray(data.balance_infos) ? data.balance_infos : []
    };
  } catch (e) {
    return { ok: false, error: "Lỗi mạng: " + e.message };
  }
}

function parseJsonLoose(text) {
  try { return JSON.parse(text); }
  catch (_) {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) { try { return JSON.parse(m[0]); } catch (_) {} }
    throw new Error("Không parse được JSON từ AI: " + text.slice(0, 150));
  }
}

// CATALOG mặc định (dùng khi config trống) - đồng bộ với options.js.
// CATALOG mặc định. Mỗi dòng: "Tên hiển thị :: từ khóa tìm : giá".
// - "Tên hiển thị": tên đầy đủ để map từ hội thoại/khối xác nhận.
// - ":: từ khóa tìm" (TÙY CHỌN): TỪ KHÓA gõ vào ô tìm sản phẩm trên nhanh.vn,
//   là chuỗi tìm ra DUY NHẤT 1 sản phẩm (do shop cung cấp). Nếu có, tool CHỈ
//   gõ đúng từ khóa này, KHÔNG tự suy ra biến thể.
const DEFAULT_CATALOG = `Cơm cháy Gạo Thường - Cay Vừa :: Gạo Thường - Cay Vừa: 79000
Cơm cháy Gạo Thường - Siêu Cay :: Gạo Thường - Siêu Cay: 79000
Cơm cháy Gạo Thường - Không Cay :: Gạo Thường - Không Cay: 79000
Thường Siêu Đại 500gr - Cay Vừa :: Thường Siêu Đại 500gr - Cay Vừa: 158000
Thường Siêu Đại 500gr - Siêu Cay :: Thường Siêu Đại 500gr - Siêu Cay: 158000
Thường Siêu Đại 500gr - Không Cay :: Thường Siêu Đại 500gr - Không Cay: 158000
Cơm cháy Gạo Lứt - Cay Vừa :: Cơm cháy Gạo Lứt - Cay Vừa: 85000
Cơm cháy Gạo Lứt - Siêu Cay :: Cơm cháy Gạo Lứt - Siêu Cay: 85000
Cơm cháy Gạo Lứt - Không Cay :: Cơm cháy Gạo Lứt - Không Cay: 85000
Cơm cháy Đại - Gạo Lứt - Cay vừa :: Đại - Gạo Lứt - Cay vừa: 170000
Cơm cháy Đại - Gạo Lứt - Siêu Cay :: Đại - Gạo Lứt - Siêu Cay: 170000
Cơm cháy Đại - Gạo Lứt - Không cay :: Đại - Gạo Lứt - Không cay: 170000
Cơm cháy Gạo Thường Rong Biển Mix :: Gạo Thường Rong Biển Mix: 85000
Cơm cháy Gạo Lứt Rong Biển Mix :: Gạo Lứt Rong Biển Mix: 90000
Cơm Cháy Rong Biển chay :: Rong Biển chay: 80000
Cơm cháy chay đặc biệt :: chay đặc biệt: 90000
Cơm cháy tép hành phi :: tép hành phi: 75000
Chà Bông :: Chà Bông: 100000
Rong Biển Siêu Mè Chay :: Siêu Mè Chay: 69000
Sườn non sấy chay - 165gr :: Sườn non sấy chay: 79000`;

// Parse CATALOG text (mỗi dòng "Tên: giá") -> [{name, price}].
// Parse CATALOG text. Mỗi dòng: "Tên hiển thị [:: từ khóa tìm] : giá".
// Trả [{ name, search, price }]. 'search' = từ khóa tìm ra DUY NHẤT sản phẩm
// (nếu dòng không khai báo thì search = name).
function parseCatalog(catalog) {
  if (!catalog) return [];
  return catalog.split(/\r?\n/).map((line) => {
    let t = line.trim().replace(/^\d+[.)]\s*/, ""); // bỏ số thứ tự đầu dòng nếu có
    if (!t) return null;
    // Tách GIÁ ở cuối (sau dấu ':' hoặc '-' cuối cùng đứng trước số tiền).
    let price = 0;
    const priceM = t.match(/[:\-]\s*([\d.,]+)\s*(?:vnd|đ)?\s*$/i);
    if (priceM && /\d/.test(priceM[1])) {
      price = toNumber(priceM[1]);
      t = t.slice(0, priceM.index).trim();
    }

    // Tách TỪ KHÓA tìm (sau '::'); phần trước là tên hiển thị.
    let name = t, search = "";
    const sepIdx = t.indexOf("::");
    if (sepIdx >= 0) {
      name = t.slice(0, sepIdx).trim();
      search = t.slice(sepIdx + 2).trim();
    }
    name = name.replace(/[:\-]\s*$/, "").trim();
    if (!name) return null;
    if (!search) search = name; // không khai báo -> dùng chính tên

    return { name, search, price };
  }).filter((x) => x && x.name);
}

// Chuẩn hóa để so khớp: bỏ dấu, thường hóa, bỏ ký tự đặc biệt & trọng lượng.
// Bỏ hậu tố trọng lượng trong ngoặc ở CUỐI tên, vd "... (250g)" / "...(250 g)"
// / "... (1kg)" -> bỏ. Chỉ cắt ngoặc chứa trọng lượng, KHÔNG đụng ngoặc khác.
function stripWeightSuffix(s) {
  if (typeof s !== "string") return s;
  return s
    .replace(/\s*\(\s*\d+\s*(?:g|gr|gram|kg)\s*\)\s*$/i, "")
    .trim();
}

function normName(s) {
  return (s || "")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    // Chỉ bỏ ngoặc quy cách/khối lượng; giữ "(Cay Vừa)", "(Siêu Cay)", "(Không Cay)"
    // để mapProductsToCatalog nhận diện đúng biến thể, tránh chọn nhầm vị.
    .replace(/\(\s*\d+\s*(?:g|gr|gram|kg)\s*\)/g, " ")
    .replace(/\b\d+\s*(g|gr|gram|kg)\b/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Trích các THUỘC TÍNH PHÂN BIỆT từ tên đã chuẩn hóa (normName -> bỏ dấu).
// Đây là các đặc trưng QUAN TRỌNG để không map nhầm biến thể gần giống nhau.
function productAttrs(norm) {
  return {
    // Vị cay: phải phân biệt "khong cay" / "sieu cay" / "cay vua".
    spice: /khong cay/.test(norm) ? "khong"
      : /sieu cay/.test(norm) ? "sieu"
        : /cay vua|cay v/.test(norm) ? "vua"
          : null,
    // Dòng gạo: lứt vs thường.
    grain: /gao lut|lut/.test(norm) ? "lut"
      : /gao thuong|thuong/.test(norm) ? "thuong"
        : null,
    // Cỡ lớn 500g: "siêu đại" (Thường Siêu Đại) hoặc "đại" (Đại - Gạo Lứt).
    big: /sieu dai/.test(norm) ? "sieudai"
      : /\bdai\b/.test(norm) ? "dai"
        : null,
    // Rong biển / mix.
    rongbien: /rong bien/.test(norm),
    mix: /\bmix\b/.test(norm)
  };
}

// Ép mỗi sản phẩm về đúng tên NGUYÊN VĂN trong CATALOG bằng fuzzy match
// CÓ TRỌNG SỐ cho các thuộc tính phân biệt (vị cay, dòng gạo, cỡ, rong biển).
function mapProductsToCatalog(products, catalogList, preserveExtractedPrices = false) {
  if (!Array.isArray(products) || !catalogList.length) return products;

  const catNorm = catalogList.map((c) => {
    const norm = normName(c.name);
    return { ...c, norm, words: norm.split(" ").filter(Boolean), attrs: productAttrs(norm) };
  });

  return products.map((p) => {
    const target = normName(p.name);
    const tWords = target.split(" ").filter(Boolean);
    const tAttr = productAttrs(target);

    let best = null, bestScore = -1;
    for (const c of catNorm) {
      let score = 0;
      // Đếm từ chung 2 chiều.
      for (const w of tWords) if (w.length >= 2 && c.norm.includes(w)) score++;
      for (const w of c.words) if (w.length >= 2 && target.includes(w)) score += 0.5;
      if (c.norm === target) score += 100;

      // --- Trọng số thuộc tính phân biệt ---
      // Vị cay: khớp +8, lệch (cả hai đều xác định mà khác nhau) -20.
      if (tAttr.spice && c.attrs.spice) {
        score += tAttr.spice === c.attrs.spice ? 8 : -20;
      }
      // Dòng gạo (lứt/thường): khớp +6, lệch -15.
      if (tAttr.grain && c.attrs.grain) {
        score += tAttr.grain === c.attrs.grain ? 6 : -15;
      }
      // Cỡ lớn (đại/siêu đại) vs loại thường: lệch -15.
      if (tAttr.big !== c.attrs.big) {
        score -= 15;
      }
      // Rong biển / mix: lệch -10 mỗi đặc trưng.
      if (tAttr.rongbien !== c.attrs.rongbien) score -= 10;
      if (tAttr.mix !== c.attrs.mix) score -= 10;

      c._score = score;
      if (score > bestScore) { bestScore = score; best = c; }
    }

    // DIAG: in top 3 ứng viên theo điểm để soi vì sao chọn mục này.
    const top = [...catNorm].sort((a, b) => b._score - a._score).slice(0, 3)
      .map((c) => `${c.name}=${c._score}`).join(" | ");
    blog(`DIAG map "${p.name}" (norm="${target}") -> chọn "${best && best.name}" | top: ${top}`);

    if (best && bestScore >= 2) {
      // GIÁ: ưu tiên GIÁ CATALOG (giá niêm yết chuẩn, khớp giá nhanh.vn tự điền).
      // Giá trích từ chat (p.price) hay sai: khách/shop ghi nhầm, hoặc bị tính
      // ngược từ COD (vd COD 219k / 3 = 73k trong khi giá thật 79k) -> khiến
      // tổng tiền hàng & chiết khấu lệch. Chỉ dùng p.price khi catalog KHÔNG có giá.
      const catalogPrice = Number(best.price) || 0;
      const extractedPrice = Number(p.price) || 0;
      // Với đơn dán test thủ công, giá ghi ngay trong nội dung là giá cần kiểm thử.
      // Các luồng chat tự động vẫn ưu tiên giá CATALOG như trước.
      const price = preserveExtractedPrices && extractedPrice > 0
        ? extractedPrice
        : (catalogPrice > 0 ? catalogPrice : extractedPrice);
      if (!(preserveExtractedPrices && extractedPrice > 0)
          && catalogPrice > 0 && extractedPrice > 0 && extractedPrice !== catalogPrice) {
        blog(`DIAG giá "${best.name}": dùng GIÁ CATALOG ${catalogPrice} (bỏ giá trích ${extractedPrice}).`);
      }
      // Chỉ cho phép ghi đè giá khi có bằng chứng giá đơn được ghi RÕ trong
      // dòng sản phẩm (parser regex đánh dấu priceExplicit), hoặc dữ liệu manual-test.
      // Giá do DeepSeek suy luận từ tổng COD/tổng tiền không được xem là giá đơn.
      const hasExplicitOrderPrice = p.priceExplicit === true || preserveExtractedPrices;
      const overridePrice = hasExplicitOrderPrice
        && extractedPrice > 0
        && catalogPrice > 0
        && extractedPrice !== catalogPrice
          ? extractedPrice
          : 0;
      if (extractedPrice > 0 && extractedPrice !== catalogPrice && !hasExplicitOrderPrice) {
        blog(`DIAG bỏ qua giá AI chưa xác minh "${best.name}": AI=${extractedPrice}, catalog=${catalogPrice}; giữ giá catalog.`);
      }
      if (overridePrice) {
        blog(`DIAG giá khác catalog cho "${best.name}": catalog=${catalogPrice}, giá đơn=${overridePrice}; sẽ cập nhật ô Giá sau khi thêm sản phẩm.`);
      }
      return {
        quantity: p.quantity || 1,
        name: best.name,                       // tên NGUYÊN VĂN trong CATALOG
        search: best.search || best.name,      // TỪ KHÓA tìm ra duy nhất sản phẩm
        price,
        overridePrice
      };
    }
    return p; // không map được -> giữ nguyên
  });
}

// Có dòng sản phẩm nào là COMBO cần tách (chứa gợi ý nhiều món) không?
function productsNeedExpand(products) {
  if (!Array.isArray(products)) return false;
  return products.some((p) => {
    const n = (p.name || "");
    // Dấu hiệu combo: có "combo", hoặc có ngoặc liệt kê "(2 ... , 1 ...)", hoặc nhiều số trong ngoặc.
    return /combo/i.test(n) || /\([^)]*\d[^)]*,[^)]*\)/.test(n) || /\(\s*\d+\s*[^)]+\)/.test(n);
  });
}

// Dùng DeepSeek tách combo -> danh sách sản phẩm đơn lẻ, map tên chuẩn theo CATALOG.
async function expandProductsWithAI({ apiToken, model, products, catalog, totalCOD, shippingFee }) {
  const catalogText = catalog
    ? `\nDANH MỤC SẢN PHẨM CHUẨN (CATALOG) - BẮT BUỘC map tên sản phẩm về đúng một tên trong danh sách này:\n${catalog}\n`
    : "\n(Không có CATALOG - giữ tên mô tả rõ nhất có thể.)\n";

  const prompt = `Bạn tách các dòng sản phẩm (có thể là COMBO) thành danh sách sản phẩm ĐƠN LẺ cho đơn hàng.

Dữ liệu dòng sản phẩm gốc (JSON):
${JSON.stringify(products)}

Tổng COD = ${totalCOD || 0}, phí ship = ${shippingFee || 0}.
${catalogText}
Yêu cầu:
- Nếu một dòng là combo kiểu "1 x Combo 3 túi ... (2 Cay Vừa, 1 Không Cay)" thì tách thành từng sản phẩm đơn lẻ với đúng số lượng: 2 x <tên chuẩn Cay Vừa>, 1 x <tên chuẩn Không Cay>.
- BẮT BUỘC map mỗi vị/sản phẩm về đúng MỘT tên trong CATALOG (so khớp gần đúng, bỏ hoa thường/dấu). TUYỆT ĐỐI KHÔNG bịa tên ngoài CATALOG.
- Quy ước đặc biệt: "Siêu chà bông" hoặc "chà bông gạo thường" = dòng "Cơm cháy Gạo Thường" (chọn đúng vị Cay Vừa/Siêu Cay/Không Cay); loại 250g mặc định nếu không nói "Siêu Đại/500g".
- Giá mỗi dòng là ĐƠN GIÁ gốc theo CATALOG. Nếu không khớp được CATALOG, để price 0.
- Giữ nguyên các dòng không phải combo (vẫn map về CATALOG).

Trả về DUY NHẤT JSON:
{ "products": [ { "quantity": số, "name": "tên ĐÚNG NGUYÊN VĂN trong CATALOG", "price": số } ] }`;

  const resp = await fetch(DEEPSEEK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiToken },
    body: JSON.stringify({
      model: model || "deepseek-chat",
      messages: [
        { role: "system", content: "Bạn chỉ trả lời bằng JSON hợp lệ." },
        { role: "user", content: prompt }
      ],
      temperature: 0,
      response_format: { type: "json_object" }
    })
  });

  if (!resp.ok) {
    const tx = await resp.text().catch(() => "");
    throw new Error(`DeepSeek expand ${resp.status}: ${tx.slice(0, 150)}`);
  }
  const data = await resp.json();
  saveUsage(data?.usage, model);
  const content = data?.choices?.[0]?.message?.content || "";
  const parsed = parseJsonLoose(content);
  return Array.isArray(parsed.products) ? parsed.products : products;
}

/* ============== THU THẬP & ĐIỀN QUA CÁC FRAME ============== */

function blog(...args) {
  console.log("[DS-Fill BG]", ...args);
}

async function getFrames(tabId) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
  if (frames && frames.length) {
    blog(`Tab ${tabId} có ${frames.length} frame:`);
    frames.forEach((f) => blog(`  frameId=${f.frameId} url=${(f.url || "").slice(0, 70)}`));
    return frames.map((f) => ({ frameId: f.frameId, url: f.url || "" }));
  }
  blog("Không lấy được danh sách frame, dùng [0].");
  return [{ frameId: 0, url: "" }];
}

// Sắp xếp để frame tạo đơn (crmadd) được xử lý TRƯỚC.
function orderFramesFirst(frames) {
  return [...frames].sort((a, b) => {
    const ai = /crmadd/i.test(a.url) ? 0 : 1;
    const bi = /crmadd/i.test(b.url) ? 0 : 1;
    return ai - bi;
  });
}

async function getFrameIds(tabId) {
  return (await getFrames(tabId)).map((f) => f.frameId);
}

// Đóng popup/thông báo có nút .btn-close trên TOÀN BỘ frame của tab
// trước mọi thao tác tự động. Không chờ popup xuất hiện lâu để tránh làm chậm scanner.
async function closePopupsBeforeAction(tabId, reason = "automation action") {
  let totalClosed = 0;
  let frames = [];
  try { frames = await getFrameIds(tabId); } catch (_) { frames = [0]; }
  for (const frameId of frames) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: () => {
          const visible = (el) => !!(el && el.isConnected && el.getClientRects().length
            && !el.disabled && getComputedStyle(el).visibility !== "hidden"
            && getComputedStyle(el).display !== "none");
          const buttons = Array.from(document.querySelectorAll("button.btn-close, .btn-close"))
            .filter(visible);
          for (const button of buttons) button.click();
          return buttons.length;
        }
      });
      totalClosed += Number(results?.[0]?.result) || 0;
    } catch (e) {
      // Frame có thể vừa điều hướng; không chặn thao tác chính.
      blog(`Đóng popup .btn-close frame ${frameId} không thực hiện được: ${e?.message || e}`);
    }
  }
  if (totalClosed) blog(`Đã đóng ${totalClosed} popup .btn-close trước ${reason} (tab #${tabId}).`);
  return totalClosed;
}

// Gửi message tới 1 frame; nếu frame chưa có content script (lỗi "Receiving end
// does not exist"), tự inject content.js rồi thử lại.
async function sendToFrame(tabId, frameId, message) {
  await closePopupsBeforeAction(tabId, message?.type || "content-script action");
  try {
    return await chrome.tabs.sendMessage(tabId, message, { frameId });
  } catch (e) {
    const noReceiver = /Receiving end does not exist|Could not establish connection/i.test(e.message || "");
    if (!noReceiver) throw e;
    // Thử inject content.js vào frame rồi gửi lại.
    try {
      blog(`frame ${frameId}: chưa có content script -> inject runtime...`);
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        files: ["content.js"]
      });
      await new Promise((r) => setTimeout(r, 300));
      return await chrome.tabs.sendMessage(tabId, message, { frameId });
    } catch (e2) {
      blog(`frame ${frameId}: inject thất bại (${e2.message}).`);
      throw e2;
    }
  }
}

async function collectFromFrames(tabId, msgCount) {
  let best = { messages: [], orderConfirmation: "" };
  for (const frameId of await getFrameIds(tabId)) {
    try {
      const res = await sendToFrame(tabId, frameId, { type: "COLLECT_MESSAGES", msgCount });
      if (res && Array.isArray(res.messages)) {
        blog(`frame ${frameId}: thu được ${res.messages.length} tin, có xác nhận đơn = ${!!res.orderConfirmation}`);
        if (res.messages.length > best.messages.length) best.messages = res.messages;
        if (res.orderConfirmation && !best.orderConfirmation) best.orderConfirmation = res.orderConfirmation;
      }
    } catch (e) {
      blog(`frame ${frameId}: không phản hồi COLLECT_MESSAGES (${e.message}).`);
    }
  }
  blog(`Tổng hợp: ${best.messages.length} tin, orderConfirmation = ${best.orderConfirmation ? "CÓ" : "không"}`);
  return best;
}

// Click tab "Đơn hàng" ở bất kỳ frame nào có tab đó (chuyển từ màn Chat sang form).
async function openOrderTab(tabId) {
  let clickedAny = false;
  for (const frameId of await getFrameIds(tabId)) {
    try {
      const res = await sendToFrame(tabId, frameId, { type: "OPEN_ORDER_TAB" });
      blog(`frame ${frameId}: OPEN_ORDER_TAB -> clicked = ${res?.clicked}`);
      if (res && res.clicked) clickedAny = true;
    } catch (e) {
      blog(`frame ${frameId}: không phản hồi OPEN_ORDER_TAB.`);
    }
  }
  return clickedAny;
}

async function sendSaveToOrderFrame(tabId) {
  const frames = orderFramesFirst(await getFrames(tabId));
  for (const { frameId } of frames) {
    try {
      const res = await sendToFrame(tabId, frameId, { type: "SAVE_VERIFIED_ORDER" });
      blog(`frame ${frameId}: SAVE_VERIFIED_ORDER -> ${JSON.stringify(res)}`);
      if (res?.saved) return res;
    } catch (e) {
      blog(`frame ${frameId}: không phản hồi SAVE_VERIFIED_ORDER (${e.message}).`);
    }
  }
  return { saved: false };
}

async function fillForm(tabId, extracted, options = {}) {
  // Ưu tiên frame crmadd trước để không điền nhầm vào trang chat.
  const frames = orderFramesFirst(await getFrames(tabId));
  for (const { frameId } of frames) {
    try {
      const res = await sendToFrame(tabId, frameId, { type: "FILL_FORM", data: extracted, mode: options.mode || "manual" });
      blog(`frame ${frameId}: FILL_FORM -> ${JSON.stringify(res)}`);
      if (res && res.filled) return res;
    } catch (e) {
      blog(`frame ${frameId}: không phản hồi FILL_FORM.`);
    }
  }
  return { filled: false, info: "Không tìm thấy form đơn hàng ở frame nào." };
}

/* ============== LUỒNG CHÍNH ============== */

async function runFill(tabId, options = {}) {
  const mode = options.mode || "manual";
  const guardAttempt = Number(options._guardAttempt) || 1;
  let initialOrderTemplate = "";
  blog("=== BẮT ĐẦU RUN_FILL cho tab", tabId, "mode =", mode, "===");
  const cfg = await chrome.storage.local.get({
    apiToken: "", model: "deepseek-chat", msgCount: "3", catalog: "",
    promoHCM: "", promoOther: "", hcmProvinces: ""
  });

  const msgCount = Math.min(parseInt(cfg.msgCount, 10) || 3, 10);
  let collected = { messages: [], orderConfirmation: "" };
  let initialMessages = [];
  let extracted = null;

  // Test theo box: dùng đúng danh sách raw bubble đã được BOX TEST xác minh.
  // Chỉ điền form ở mode "test"; content.js tuyệt đối không bấm Lưu ở mode này.
  if (Array.isArray(options.testMessages)) {
    blog("BOX AUTO-ORDER TEST: dùng raw messages từ hội thoại đang test.");
    collected.messages = options.testMessages.map((m) => ({
      role: m?.role || "customer",
      sender: m?.sender || "",
      text: String(m?.text || m?.rawText || "")
    })).filter((m) => m.text.trim());
    collected.orderConfirmation = String(options.orderText || "").trim();
    if (!collected.messages.length) throw new Error("Box không có nội dung tin nhắn để phân tích.");
    if (hasRecentStopPhrase(collected.messages, msgCount)) {
      throw new Error("Tin nhắn gần nhất có dấu hiệu tracking/tin CSKH; đã dừng test, không điền form.");
    }
    initialMessages = collected.messages.map((m) => m.text);
    initialOrderTemplate = collected.orderConfirmation;
    if (collected.orderConfirmation) {
      extracted = parseOrderConfirmation(collected.orderConfirmation);
      if (!extracted) blog("BOX AUTO-ORDER TEST: parse template không thành công; sẽ thử DeepSeek nếu có API token.");
      else blog("BOX AUTO-ORDER TEST: parse template thành công.");
    }
  // Chế độ test thủ công: parse trực tiếp nội dung người dùng dán, không cần đọc chat/DeepSeek.
  } else if (options.orderText) {
    blog("Manual test: parse nội dung đơn được dán.");
    extracted = parseOrderConfirmation(options.orderText, true);
    if (!extracted) throw new Error("Không phân tích được đơn. Kiểm tra các trường Người nhận, Số điện thoại, Địa chỉ và Sản phẩm.");
    extracted._source = "manual-test";
  } else {
    blog("Thu thập chat, msgCount =", msgCount, "(cấu hình msgCount dùng cho lên đơn; tgMsgCount là cấu hình riêng của quét Telegram)");
    const collectStartedAt = Date.now();
    let collectAttempt = 0;
    while (Date.now() - collectStartedAt < 20000) {
      collectAttempt++;
      collected = await collectFromFrames(tabId, msgCount);
      if (collected.messages.length || collected.orderConfirmation) break;
      if (collectAttempt === 1 || collectAttempt % 3 === 0) {
        blog(`Chat chưa render tin nhắn; thử đọc lại lần ${collectAttempt}, đã chờ ${Math.round((Date.now() - collectStartedAt) / 1000)} giây.`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (!collected.messages.length && !collected.orderConfirmation) {
      throw new Error("Không đọc được tin nhắn chat nào sau 20 giây chờ. Vpage chưa render khung chat hoặc hội thoại chưa tải xong.");
    }
    // Chặn trước khi gọi AI hoặc mở/điền form.
    if (hasRecentStopPhrase(collected.messages, msgCount)) {
      throw new Error("Một trong 3 tin nhắn gần nhất có dấu hiệu tracking/tin CSKH của Bếp; đã hủy thao tác lên đơn.");    }
    // Lưu dấu mốc tin nhắn cuối và template đơn hàng tại thời điểm trích xuất ban đầu.
    // Dấu mốc này giúp phân biệt tin nhắn mới với hội thoại đã đọc.
    initialMessages = [...collected.messages];
    initialOrderTemplate = String(collected.orderConfirmation || "").trim();
  }

  // Gửi cho AI chỉ danh sách TÊN hiển thị (bỏ "::từ khóa" và giá) để model
  // map tên sản phẩm, tránh nhiễu bởi cú pháp nội bộ.
  const catalogRaw = (cfg.catalog && cfg.catalog.trim()) ? cfg.catalog : DEFAULT_CATALOG;
  const catalogForAI = parseCatalog(catalogRaw).map((c) => c.name).join("\n");
  // NHÁNH A: có khối "XÁC NHẬN ĐƠN HÀNG" -> parse bằng JS (nhanh, chính xác, miễn phí).
  if (!extracted && collected.orderConfirmation) {
    blog("NHÁNH A: tìm thấy khối xác nhận đơn -> parse bằng JS.");
    blog("DIAG orderConfirmation RAW =", JSON.stringify(collected.orderConfirmation));
    extracted = parseOrderConfirmation(collected.orderConfirmation);
    if (extracted) blog("Parse JS OK:", JSON.stringify(extracted));
  }

  // NHÁNH B: không có khối xác nhận -> DeepSeek phân tích hội thoại,
  // tự suy ra format xác nhận (SĐT, địa chỉ, sản phẩm, tổng COD).
  if (!extracted) {
    if (!cfg.apiToken) {
      throw new Error("Không có khối 'XÁC NHẬN ĐƠN HÀNG' và chưa cấu hình API Token DeepSeek.");
    }
    blog("NHÁNH B: không có khối xác nhận -> gọi DeepSeek phân tích hội thoại.");
    extracted = await callDeepSeek({
      apiToken: cfg.apiToken, model: cfg.model, messages: collected.messages, catalog: catalogForAI
    });
    blog("DeepSeek trả về:", JSON.stringify(extracted));

    // ƯU TIÊN REGEX: nếu tách được sản phẩm NGUYÊN VĂN từ hội thoại thì dùng
    // luôn (giữ đúng dòng gạo/vị cay khách chốt), tránh DeepSeek suy diễn sai.
    // Chỉ override khi regex ra số dòng BẰNG hoặc NHIỀU hơn AI (đủ tin cậy).
    const regexProducts = extractProductsFromMessages(collected.messages);
    if (regexProducts.length) {
      const aiCount = Array.isArray(extracted.products) ? extracted.products.length : 0;
      if (regexProducts.length >= aiCount) {
        blog(`Regex tách SP: dùng ${regexProducts.length} SP từ hội thoại (AI: ${aiCount}).`,
          JSON.stringify(regexProducts));
        extracted.products = regexProducts;
      } else {
        blog(`Regex tách SP: ${regexProducts.length} SP < AI ${aiCount} -> giữ của AI.`);
      }
    }
  }

  // Nội dung trong ngoặc đơn ở địa chỉ được giữ lại dưới dạng ghi chú khách hàng.
  moveAddressParenthesesToNote(extracted);
  blog("Dữ liệu trích xuất ban đầu (địa chỉ chưa qua bước chuẩn hóa):", JSON.stringify(extracted));

  // Nếu sản phẩm có COMBO cần tách, nhờ DeepSeek phân rã + map tên chuẩn theo CATALOG.
  if (cfg.apiToken && productsNeedExpand(extracted.products)) {
    blog("Phát hiện COMBO -> gọi DeepSeek tách sản phẩm...");
    try {
      const expanded = await expandProductsWithAI({
        apiToken: cfg.apiToken, model: cfg.model,
        products: extracted.products,
        catalog: catalogForAI, // chỉ tên hiển thị, đã làm sạch
        totalCOD: extracted.totalCOD, shippingFee: extracted.shippingFee
      });
      if (Array.isArray(expanded) && expanded.length) {
        blog("Sản phẩm sau khi tách:", JSON.stringify(expanded));
        extracted.products = expanded;
      }
    } catch (e) {
      blog("Tách combo lỗi (giữ nguyên sản phẩm gốc):", e.message);
    }
  } else if (productsNeedExpand(extracted.products)) {
    blog("CẢNH BÁO: có combo nhưng chưa cấu hình API Token -> không tách được.");
  }

  // Ép tên sản phẩm về đúng NGUYÊN VĂN trong CATALOG (dù nguồn nào) để tìm kiếm chính xác.
  // Dùng CATALOG mặc định nếu config trống.
  const catalogList = parseCatalog(cfg.catalog && cfg.catalog.trim() ? cfg.catalog : DEFAULT_CATALOG);
  if (catalogList.length && Array.isArray(extracted.products)) {
    const before = extracted.products.map((p) => `${p.quantity}x ${p.name}`).join("; ");
    extracted.products = mapProductsToCatalog(extracted.products, catalogList, extracted._source === "manual-test");
    const after = extracted.products.map((p) => `${p.quantity}x ${p.name} (${p.price})`).join("; ");
    blog(`Map CATALOG: [${before}] -> [${after}]`);
  }

  // Bỏ hậu tố trọng lượng dạng " (250g)" khỏi tên/từ khóa sản phẩm (nếu còn).
  // Catalog không chứa "(250g)" nên tên này chỉ thừa; loại bỏ để khớp & tìm chính xác.
  if (Array.isArray(extracted.products)) {
    extracted.products = extracted.products.map((p) => ({
      ...p,
      name: stripWeightSuffix(p.name),
      search: p.search != null ? stripWeightSuffix(p.search) : p.search
    }));
  }

  // Chuẩn hóa đơn vị tiền tệ: DeepSeek đôi khi rút gọn "219K" -> 219.
  // Dùng giá sản phẩm (đã lấy từ CATALOG, đơn vị VND đầy đủ) làm mốc để
  // phát hiện & khôi phục các trường tiền bị thiếu số 0 (nhân 1000).
  normalizeMoneyFields(extracted);

  // Giữ địa giới gốc để phục hồi TP Thủ Đức nếu DeepSeek/Gemini làm rơi Quận 2/9.
  const legacyDistrictSourceRegion = String(extracted.addressRegion || "");

  // Chuẩn hóa địa chỉ: THỬ JS TRƯỚC; nếu thiếu/không rõ địa giới thì dùng DeepSeek.
  // Gemini chỉ là phương án dự phòng ở content.js khi không tìm/chọn được địa giới
  // hoặc placeholder sau khi chọn không đúng số cấp.
  if (extracted.preserveAddress) {
    extracted.address = "";
    extracted.addressRegion = "";
    extracted.addressRegion2 = "";
    blog('Template ghi "Địa chỉ: cũ" -> bỏ qua DeepSeek/Gemini; content.js sẽ switch checkbox để load địa chỉ hồ sơ.');
  } else if (addressNeedsAI(extracted)) {
    const rawAddr = [extracted.address, extracted.addressRegion].filter(Boolean).join(", ");
    blog("Địa chỉ chưa chuẩn -> gọi DeepSeek chuẩn hóa:", rawAddr);
    try {
      if (!cfg.apiToken) throw new Error("Chưa cấu hình API Token DeepSeek.");
      const norm = await normalizeAddressWithAI({
        apiToken: cfg.apiToken,
        model: cfg.model,
        rawAddress: rawAddr
      });
      const ward = String(norm?.ward || "").trim();
      const district = String(norm?.district || "").trim();
      const province = String(norm?.province || "").trim();

      if (ward && province) {
        extracted.addressRegion = [ward, district, province].filter(Boolean).join(", ");
        extracted.addressRegion2 = [ward, province].join(", ");
        if (String(norm.detail || "").trim()) {
          extracted.address = String(norm.detail).trim();
        }
        blog("Chuẩn hóa địa chỉ (DeepSeek):", JSON.stringify({
          detail: extracted.address,
          addressRegion: extracted.addressRegion,
          addressRegion2: extracted.addressRegion2
        }));
      } else {
        extracted.addressRegion2 = buildTwoLevelRegion(extracted.addressRegion);
        blog("DeepSeek chưa xác định đủ Phường/Xã và Tỉnh/Thành phố; giữ nguyên kết quả JS.", JSON.stringify(norm));
      }
    } catch (e) {
      extracted.addressRegion2 = buildTwoLevelRegion(extracted.addressRegion);
      blog("DeepSeek chuẩn hóa địa chỉ lỗi (giữ nguyên dữ liệu JS):", e.message);
    }
  } else {
    extracted.addressRegion2 = buildTwoLevelRegion(extracted.addressRegion);
    blog("Địa chỉ đã chuẩn (JS). 3 cấp=" + JSON.stringify(extracted.addressRegion) +
      ", 2 cấp=" + JSON.stringify(extracted.addressRegion2));
  }

  // Gemini fallback sớm: nếu DeepSeek/JS vẫn thiếu MỘT TRONG HAI cấp địa giới,
  // tận dụng cơ chế Gemini dùng chung hiện có để chuẩn hóa cả addressRegion và addressRegion2.
  if (!extracted.preserveAddress && (!String(extracted.addressRegion || "").trim() || !String(extracted.addressRegion2 || "").trim())) {
    const geminiRawAddress = [extracted.address, extracted.addressRegion].filter(Boolean).join(", ");
    blog("Thiếu addressRegion/addressRegion2 -> gọi Gemini fallback chuẩn hóa:", geminiRawAddress);
    try {
      const geminiNorm = await resolveAddressWithGemini(
        geminiRawAddress,
        extracted.addressRegion,
        extracted.addressRegion2
      );
      extracted.addressRegion = geminiNorm.addressRegion;
      extracted.addressRegion2 = geminiNorm.addressRegion2;
      blog("Chuẩn hóa địa chỉ (Gemini fallback thành công):", JSON.stringify({
        address: extracted.address,
        addressRegion: extracted.addressRegion,
        addressRegion2: extracted.addressRegion2,
        warning: geminiNorm.warning || ""
      }));
    } catch (geminiError) {
      blog("Gemini fallback chuẩn hóa địa chỉ thất bại; giữ nguyên địa chỉ gốc:", geminiError?.message || geminiError);
    }
  }

  // Chuẩn hóa cuối cùng SAU DeepSeek/Gemini để mọi nguồn dữ liệu đều đổi
  // Quận 2/9 cũ thành Thành Phố Thủ Đức trước khi gửi sang content.js.
  const regionBeforeLegacyFix = String(extracted.addressRegion || "");
  extracted.addressRegion = removeObsoleteHcmDistricts(
    regionBeforeLegacyFix,
    legacyDistrictSourceRegion
  );
  if (extracted.addressRegion !== regionBeforeLegacyFix) {
    blog(`Chuẩn hóa cuối addressRegion (sau AI): "${regionBeforeLegacyFix}" -> "${extracted.addressRegion}"`);
  }

  // Chỉ đổi Quy Nhơn -> Qui Nhơn trong địa chỉ hành chính 3 cấp; bản 2 cấp giữ Quy Nhơn.
  normalizeAddressPlaceNames(extracted);
  appendMissingHcmProvince(extracted);

  // Xác định mã khuyến mại HVC theo địa chỉ: HCM (hoặc tỉnh lân cận cấu hình) hay ngoại tỉnh.
  const regionText = (extracted.addressRegion || "") + " " + (extracted.address || "");
  const isHCM = isHcmLikeRegion(regionText, cfg.hcmProvinces);
  const promoCode = isHCM ? (cfg.promoHCM || "") : (cfg.promoOther || "");
  if (promoCode) {
    extracted.promoCode = promoCode;
    blog(`Mã KM: địa chỉ ${isHCM ? "HCM/lân cận" : "ngoại tỉnh"} -> "${promoCode}"`);
  } else {
    blog(`Mã KM: ${isHCM ? "HCM/lân cận" : "ngoại tỉnh"} nhưng chưa cấu hình -> bỏ qua.`);
  }

  // Chuyển sang tab "Đơn hàng" (nếu đang ở màn Chat) rồi chờ form + API load (~3s).
  blog("Mở tab Đơn hàng...");
  await openOrderTab(tabId);
  blog("Chờ 3s để form load dữ liệu từ API...");
  await new Promise((r) => setTimeout(r, 3000));

  blog("Bắt đầu điền form...");
  const cfgAutoSave = await chrome.storage.local.get({ autoSubmitOrder: false });
  const guardedAutoSave = mode === "webhook" && cfgAutoSave.autoSubmitOrder === true;
  const fillMode = guardedAutoSave ? "webhook-precheck" : mode;
  const fillRes = await fillForm(tabId, extracted, { mode: fillMode });

  // Auto-save webhook: chỉ chờ 20 giây khi phát hiện tin nhắn mới.
  // Sau thời gian chờ, chỉ template đơn hàng mới/thay đổi mới kích hoạt trích xuất và điền lại.
  // Tin nhắn thông thường không làm chạy lại form. Tối đa 2 lần retry.
  if (guardedAutoSave && fillRes?.filled) {
    const sleepGuard = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const getLatestConversation = async () => {
      const result = await collectFromFrames(tabId, msgCount);
      return {
        messages: Array.isArray(result.messages) ? result.messages : [],
        orderTemplate: String(result.orderConfirmation || "").trim()
      };
    };
    const hasNewMessages = (messages, baseline) => {
      if (!messages.length) return false;
      const lastBaseline = baseline[baseline.length - 1] || "";
      const lastCurrent = messages[messages.length - 1] || "";
      if (lastCurrent === lastBaseline) return false;
      // Nếu tin cuối cũ vẫn nằm trong cửa sổ hiện tại, xác nhận có tin nằm sau nó.
      const baselineIndex = messages.lastIndexOf(lastBaseline);
      if (lastBaseline && baselineIndex >= 0) return baselineIndex < messages.length - 1;
      // Cửa sổ tin nhắn có thể đã trượt vì msgCount; khác tin cuối cũng là tin mới.
      return true;
    };
    const normalizedText = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const containsNewIdenticalTemplate = (messages, baseline, template) => {
      if (!template || !messages.length) return false;
      const lastBaseline = baseline[baseline.length - 1] || "";
      const baselineIndex = lastBaseline ? messages.lastIndexOf(lastBaseline) : -1;
      const newMessages = baselineIndex >= 0
        ? messages.slice(baselineIndex + 1)
        : (messages[messages.length - 1] !== lastBaseline ? messages.slice(-1) : []);
      const target = normalizedText(template);
      return newMessages.some((message) => {
        const raw = String(message || "");
        const separator = raw.indexOf(": ");
        const body = separator >= 0 ? raw.slice(separator + 2) : raw;
        return normalizedText(body) === target;
      });
    };

    blog(`Auto-save guard: kiểm tra tin nhắn mới trước khi lưu (lượt ${guardAttempt}/3)...`);
    let latest = await getLatestConversation();
    if (!latest.messages.length && !latest.orderTemplate) {
      return { ok: false, filled: true, reviewRequired: true, submitted: false,
        summary: "Đã điền form nhưng không đọc xác minh được hội thoại mới nhất. Không tự lưu; giữ tab mở để kiểm tra." };
    }
    if (hasRecentStopPhrase(latest.messages, msgCount)) {
      return { ok: false, filled: true, reviewRequired: true, submitted: false,
        summary: "Đã điền form nhưng tin nhắn mới nhất có dấu hiệu tracking/CSKH. Đã hủy tự lưu; giữ tab mở để kiểm tra." };
    }

    const newMessageDetected = hasNewMessages(latest.messages, initialMessages);
    if (newMessageDetected) {
      blog("Auto-save guard: phát hiện tin nhắn mới; chờ 20 giây rồi kiểm tra lại hội thoại.");
      await sleepGuard(20000);
      latest = await getLatestConversation();
      if (!latest.messages.length && !latest.orderTemplate) {
        return { ok: false, filled: true, reviewRequired: true, submitted: false,
          summary: "Sau khi chờ 20 giây không đọc xác minh được hội thoại. Không tự lưu; giữ tab mở để kiểm tra." };
      }
      if (hasRecentStopPhrase(latest.messages, msgCount)) {
        return { ok: false, filled: true, reviewRequired: true, submitted: false,
          summary: "Sau khi chờ 20 giây, tin nhắn mới nhất có dấu hiệu tracking/CSKH. Đã hủy tự lưu; giữ tab mở để kiểm tra." };
      }
    }

    const templateChanged = latest.orderTemplate !== initialOrderTemplate
      || containsNewIdenticalTemplate(latest.messages, initialMessages, latest.orderTemplate);

    if (templateChanged) {
      blog(`Auto-save guard: sau khi kiểm tra, phát hiện template đơn hàng mới/thay đổi ở lượt ${guardAttempt}/3; chạy lại luồng trích xuất và cập nhật form.`);
      if (guardAttempt >= 3) {
        // Đã dùng hết 2 lần retry: tuyệt đối không lưu, đóng tab đơn hàng.
        await detachDebugger(tabId);
        try {
          await chrome.tabs.remove(tabId);
          blog("Auto-save guard: template vẫn thay đổi sau 2 lần retry; đã đóng tab, không lưu đơn.");
        } catch (e) {
          blog("Auto-save guard: không lưu đơn; đóng tab thất bại:", e.message);
        }
        return { ok: false, filled: true, reviewRequired: true, submitted: false,
          summary: "Template đơn hàng vẫn thay đổi sau 2 lần retry. Không lưu đơn và đã đóng tab." };
      }
      return await runFill(tabId, { mode, _guardAttempt: guardAttempt + 1 });
    }

    blog(newMessageDetected
      ? "Auto-save guard: chỉ có tin nhắn thông thường, template đơn hàng không đổi; không trích xuất/điền lại, tiếp tục lưu."
      : "Auto-save guard: không có tin nhắn mới hoặc template đơn hàng thay đổi; tiếp tục lưu.");
    const saveRes = await sendSaveToOrderFrame(tabId);
    if (!saveRes?.saved) {
      return { ok: false, filled: true, reviewRequired: true, submitted: false,
        summary: "Dữ liệu đã được kiểm tra nhưng không xác nhận được thao tác Lưu. Giữ tab mở để kiểm tra." };
    }
    fillRes.submitted = true;
    fillRes.reviewRequired = false;
    fillRes.info = (fillRes.info || "") + "; đã kiểm tra hội thoại và lưu đơn";
  }

  // Gỡ debugger (nếu đã attach khi click mã KM) để tắt thanh cảnh báo.
  await detachDebugger(tabId);

  const summary = [
    "Nguồn: " + (extracted._source === "manual-test" ? "Test thủ công" : extracted._source === "confirmation" ? "Khối xác nhận đơn" : "DeepSeek AI"),
    extracted.name ? "Tên: " + extracted.name : null,
    extracted.phone ? "SĐT: " + extracted.phone : null,
    extracted.address ? "Địa chỉ: " + extracted.address : null,
    extracted.products?.length ? "SP: " + extracted.products.map(p => `${p.quantity}x ${p.name}`).join("; ") : null,
    extracted.totalCOD ? "Tổng COD: " + extracted.totalCOD : null
  ].filter(Boolean).join("\n");

  if (!fillRes.filled) {
    const info = fillRes.info || "Không điền được form.";
    return {
      ok: false,
      filled: false,
      error: info,
      reviewRequired: mode === "webhook",
      summary: summary + "\n\n(Đã trích nhưng chưa điền được form: " + info + ")"
    };
  }
  // Giữ nguyên kết quả từ iframe. fillOrderByPhone cần reviewRequired để không đóng
  // tab khi webhook chỉ điền form mà chưa được phép tự lưu.
  return {
    ok: true,
    filled: true,
    reviewRequired: !!fillRes.reviewRequired,
    submitted: !!fillRes.submitted,
    saveFailed: !!fillRes.saveFailed,
    summary: summary + "\n" + (fillRes.info || "")
  };
}

// Click chuột THẬT qua chrome.debugger (isTrusted=true) tại tọa độ (x,y) viewport tab.
async function debuggerClick(tabId, x, y) {
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, "1.3");
  } catch (e) {
    if (!/already attached/i.test(e.message || "")) {
      blog("debugger.attach lỗi:", e.message);
      return { ok: false, error: e.message };
    }
  }
  try {
    const base = { x: Math.round(x), y: Math.round(y), button: "left", clickCount: 1 };
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseMoved", ...base });
    await new Promise((r) => setTimeout(r, 60));
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mousePressed", ...base });
    await new Promise((r) => setTimeout(r, 60));
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseReleased", ...base });
    return { ok: true };
  } catch (e) {
    blog("debuggerClick lỗi:", e.message);
    return { ok: false, error: e.message };
  }
}

async function detachDebugger(tabId) {
  try { await chrome.debugger.detach({ tabId }); } catch (_) {}
}

// Lấy offset (vị trí trái/trên) của iframe crmadd2 trong trang top.
async function getIframeOffset(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: "GET_IFRAME_OFFSET" }, { frameId: 0 });
    if (res && typeof res.x === "number") return { x: res.x, y: res.y };
  } catch (e) {
    blog("getIframeOffset lỗi:", e.message);
  }
  return { x: 0, y: 0 };
}


// Khóa tuần tự để không gửi chồng nhiều yêu cầu vào cùng một cuộc trò chuyện Gemini.
let _geminiRequestQueue = Promise.resolve();

const GEMINI_ADDRESS_CONTEXT_PROMPT =
  "Bạn là trợ lý xác minh địa chỉ hành chính Việt Nam.\n" +
  "Với mỗi địa chỉ tôi gửi tiếp theo, hãy xác định chính xác:\n" +
  "- addressRegion: địa chỉ hành chính 3 cấp TRƯỚC ngày 01/07/2025, theo thứ tự Phường/Xã, Quận/Huyện/Thành phố thuộc tỉnh, Tỉnh/Thành phố.\n" +
  "- addressRegion2: địa chỉ hành chính 2 cấp SAU ngày 01/07/2025, theo thứ tự Phường/Xã mới, Tỉnh/Thành phố.\n" +
  "Tra cứu và đối chiếu nguồn đáng tin cậy; không suy đoán, không tự tạo đơn vị hành chính. Không đưa số nhà, tên đường, tòa nhà vào hai trường. Nếu không xác minh chắc chắn, để trường tương ứng là chuỗi rỗng.\n" +
  "Luôn chỉ trả về một JSON object hợp lệ, không markdown, không giải thích, đúng hai khóa:\n" +
  "{\"addressRegion\":\"\",\"addressRegion2\":\"\"}\n" +
  "Hãy ghi nhớ các quy tắc này cho những địa chỉ tiếp theo trong cuộc trò chuyện.";

async function sendGeminiMessage(tabId, message) {
  blog("Gemini đọc ngầm: bắt đầu gửi prompt", {
    tabId,
    promptLength: String(message || "").length
  });

  const injected = await chrome.scripting.executeScript({
    target: { tabId },
    args: [message],
    func: async (messageText) => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const editorSelector = 'div[contenteditable="true"][role="textbox"], rich-textarea [contenteditable="true"], [contenteditable="true"], textarea';
      let editor = null;
      for (let i = 0; i < 30 && !editor; i++) {
        editor = document.querySelector(editorSelector);
        if (!editor) await sleep(1000);
      }
      if (!editor) return {
        ok: false,
        error: "Không tìm thấy ô chat Gemini. Kiểm tra đăng nhập và thử lại.",
        diagnostic: { href: location.href, title: document.title, editorFound: false }
      };
      const responseSelector = "model-response, [data-test-id='model-response'], .model-response";
      const oldNodes = Array.from(document.querySelectorAll(responseSelector));
      const oldCount = oldNodes.length;
      const oldText = oldNodes.length ? (oldNodes[oldNodes.length - 1].innerText || "").trim() : "";

      editor.focus();
      if (editor.tagName === "TEXTAREA") {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        if (setter) setter.call(editor, messageText);
        else editor.value = messageText;
      } else {
        editor.textContent = messageText;
      }
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: messageText }));
      await sleep(700);

      const send = Array.from(document.querySelectorAll("button")).find(button => {
        const label = [button.getAttribute("aria-label"), button.getAttribute("title"), button.innerText].join(" ").toLowerCase();
        return /send message|send|gửi tin nhắn|gửi/.test(label) && !button.disabled;
      });
      if (send) send.click();
      else editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));

      // Gemini có thể đặt phần "Gemini said" trong model-response wrapper,
      // còn nội dung thật nằm ở phần tử con hoặc open shadowRoot.
      const readDeepText = root => {
        if (!root) return "";
        const chunks = [];
        const visit = node => {
          if (!node) return;
          if (node.nodeType === Node.TEXT_NODE) {
            const value = (node.nodeValue || "").trim();
            if (value) chunks.push(value);
            return;
          }
          if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
          if (node.shadowRoot) visit(node.shadowRoot);
          for (const child of Array.from(node.childNodes || [])) visit(child);
        };
        visit(root);
        return chunks.join(" ").replace(/\s+/g, " ").trim();
      };
      const getResponseSnapshot = () => {
        const nodes = Array.from(document.querySelectorAll(responseSelector));
        const candidates = nodes.map((node, index) => {
          const innerText = (node.innerText || "").trim();
          const textContent = (node.textContent || "").trim();
          const deepText = readDeepText(node);
          const values = [innerText, textContent, deepText]
            .map(value => value.replace(/\s+/g, " ").trim())
            .filter(value => value && !/^gemini said$/i.test(value));
          const bestText = values.sort((a, b) => b.length - a.length)[0] || "";
          return {
            index,
            text: bestText,
            innerText,
            textContent,
            deepText,
            html: (node.outerHTML || "").slice(0, 1800)
          };
        });
        return { nodes, candidates };
      };

      let latest = "";
      let stableCount = 0;
      let latestNodeCount = oldCount;
      let latestSnapshot = null;
      const started = Date.now();
      while (Date.now() - started < 120000) {
        await sleep(1500);
        const snapshot = getResponseSnapshot();
        const candidate = snapshot.candidates.length
          ? snapshot.candidates[snapshot.candidates.length - 1].text
          : "";
        const isNew = snapshot.nodes.length > oldCount || (candidate && candidate !== oldText);
        // Không chấp nhận nhãn trợ năng "Gemini said" là câu trả lời.
        if (isNew && candidate.length > 20 && !/^gemini said$/i.test(candidate)) {
          if (candidate === latest) stableCount++;
          else { latest = candidate; stableCount = 0; }
          latestNodeCount = snapshot.nodes.length;
          latestSnapshot = snapshot.candidates[snapshot.candidates.length - 1];
          const generating = Array.from(document.querySelectorAll("button")).some(button => {
            const label = [button.getAttribute("aria-label"), button.getAttribute("title")].join(" ").toLowerCase();
            return /stop generating|stop response|dừng/.test(label);
          });
          if (stableCount >= 2 && !generating) {
            return {
              ok: true,
              text: latest,
              diagnostic: {
                href: location.href,
                title: document.title,
                editorTag: editor.tagName,
                responseSelector,
                oldNodeCount: oldCount,
                currentNodeCount: latestNodeCount,
                responseLength: latest.length,
                stableCount,
                generating,
                responseText: latest,
                responseInnerText: latestSnapshot?.innerText || "",
                responseTextContent: latestSnapshot?.textContent || "",
                responseDeepText: latestSnapshot?.deepText || "",
                responseOuterHTML: latestSnapshot?.html || ""
              }
            };
          }
        }
      }
      const finalSnapshot = getResponseSnapshot();
      if (latest) return {
        ok: true,
        text: latest,
        warning: "Đã lấy nội dung nhưng chưa xác nhận Gemini hoàn tất.",
        diagnostic: {
          href: location.href,
          title: document.title,
          editorTag: editor.tagName,
          responseSelector,
          oldNodeCount: oldCount,
          currentNodeCount: latestNodeCount,
          responseLength: latest.length,
          stableCount,
          responseText: latest,
          responseInnerText: latestSnapshot?.innerText || "",
          responseTextContent: latestSnapshot?.textContent || "",
          responseDeepText: latestSnapshot?.deepText || "",
          responseOuterHTML: latestSnapshot?.html || ""
        }
      };
      return {
        ok: false,
        error: "Đã gửi nội dung nhưng không đọc được nội dung câu trả lời mới sau 120 giây.",
        diagnostic: {
          href: location.href,
          title: document.title,
          editorTag: editor.tagName,
          responseSelector,
          oldNodeCount: oldCount,
          currentNodeCount: finalSnapshot.nodes.length,
          lastCandidate: finalSnapshot.candidates[finalSnapshot.candidates.length - 1] || null,
          pageTextTail: (document.body?.innerText || "").slice(-3000)
        }
      };
    }
  });

  const result = injected?.[0]?.result;
  if (result?.diagnostic) {
    const diagnostic = result.diagnostic;
    blog("Gemini đọc ngầm: kết quả DOM", JSON.stringify({
      tabId,
      href: diagnostic.href,
      title: diagnostic.title,
      editorTag: diagnostic.editorTag,
      responseSelector: diagnostic.responseSelector,
      oldNodeCount: diagnostic.oldNodeCount,
      currentNodeCount: diagnostic.currentNodeCount,
      responseLength: diagnostic.responseLength,
      stableCount: diagnostic.stableCount,
      generating: diagnostic.generating,
      responseText: diagnostic.responseText,
      responseInnerText: diagnostic.responseInnerText,
      responseTextContent: diagnostic.responseTextContent,
      responseDeepText: diagnostic.responseDeepText,
      responseOuterHTML: diagnostic.responseOuterHTML,
      lastCandidate: diagnostic.lastCandidate,
      pageTextTail: diagnostic.pageTextTail
    }));
  } else {
    blog("Gemini đọc ngầm: không nhận được diagnostic từ tab", { tabId });
  }
  if (!result?.ok) throw new Error(result?.error || "Không đọc được phản hồi Gemini.");
  return { ok: true, text: result.text, warning: result.warning || "" };
}

async function getReusableGeminiTab(conversationUrl) {
  let targetUrl;
  try {
    targetUrl = new URL(String(conversationUrl || "https://gemini.google.com/app/b2af4712d4092d07"));
    if (targetUrl.protocol !== "https:" || targetUrl.hostname !== "gemini.google.com" || !targetUrl.pathname.startsWith("/app/")) {
      throw new Error("Link Gemini không hợp lệ. Hãy kiểm tra cấu hình trong Options.");
    }
  } catch (error) {
    throw new Error(error.message || "Link Gemini không hợp lệ.");
  }

  const session = await chrome.storage.session.get({
    geminiTabId: null,
    geminiContextUrl: "",
    geminiContextInitialized: false
  });
  let tab = null;
  if (session.geminiTabId && session.geminiContextUrl === targetUrl.href) {
    try {
      const candidate = await chrome.tabs.get(session.geminiTabId);
      const candidateUrl = new URL(candidate.url || "");
      if (candidateUrl.origin === targetUrl.origin && candidateUrl.pathname === targetUrl.pathname) tab = candidate;
    } catch (_) {}
  }

  if (!tab) {
    const tabs = await chrome.tabs.query({});
    tab = tabs.find(candidate => {
      try {
        const url = new URL(candidate.url || "");
        return url.origin === targetUrl.origin && url.pathname === targetUrl.pathname;
      } catch (_) { return false; }
    }) || null;
  }

  if (!tab) tab = await chrome.tabs.create({ url: targetUrl.href, active: false });

  for (let i = 0; i < 60; i++) {
    const current = await chrome.tabs.get(tab.id);
    if (current.status === "complete") { tab = current; break; }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  await new Promise(resolve => setTimeout(resolve, 1500));

  const sameContext = session.geminiTabId === tab.id &&
    session.geminiContextUrl === targetUrl.href &&
    session.geminiContextInitialized === true;
  await chrome.storage.session.set({
    geminiTabId: tab.id,
    geminiContextUrl: targetUrl.href,
    geminiContextInitialized: sameContext
  });
  return { tab, targetUrl, contextInitialized: sameContext };
}

// Gemini cần tab/window ở foreground để DOM editor và thao tác gửi prompt hoạt động ổn định.
 // Chỉ giữ focus trong lúc xử lý Gemini; nếu người dùng tự chuyển tab/window thì không giành focus lại.
async function runWithGeminiTabFocused(tab, task) {
  const targetTabId = tab?.id;
  if (!targetTabId) throw new Error("Không xác định được tab Gemini để focus.");

  let previousTab = null;
  let previousWindowId = null;
  try {
    const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    previousTab = activeTabs?.[0] || null;
    previousWindowId = previousTab?.windowId ?? null;

    const target = await chrome.tabs.get(targetTabId);
    await chrome.windows.update(target.windowId, { focused: true });
    await chrome.tabs.update(targetTabId, { active: true });

    // Đợi Chrome chuyển foreground và Gemini nhận trạng thái visible/focus.
    await new Promise(resolve => setTimeout(resolve, 800));
    const focusedTab = await chrome.tabs.get(targetTabId);
    if (!focusedTab.active) {
      throw new Error("Không thể focus tab Gemini. Vui lòng kiểm tra cửa sổ Chrome.");
    }

    blog("Gemini focus: đã chuyển sang tab Gemini", {
      tabId: targetTabId,
      windowId: focusedTab.windowId,
      previousTabId: previousTab?.id ?? null
    });
    return await task();
  } finally {
    if (previousTab?.id != null && previousWindowId != null) {
      try {
        const lastFocusedWindow = await chrome.windows.getLastFocused();
        const activeInGeminiWindow = await chrome.tabs.query({
          active: true,
          windowId: tab?.windowId
        });
        const stillOnGemini = lastFocusedWindow?.id === tab?.windowId &&
          activeInGeminiWindow?.[0]?.id === targetTabId;

        // Chỉ khôi phục nếu người dùng chưa chủ động chuyển sang tab/window khác.
        if (stillOnGemini) {
          await chrome.windows.update(previousWindowId, { focused: true });
          await chrome.tabs.update(previousTab.id, { active: true });
          blog("Gemini focus: đã khôi phục tab trước đó", {
            tabId: previousTab.id,
            windowId: previousWindowId
          });
        } else {
          blog("Gemini focus: không khôi phục vì người dùng đã chuyển tab/window");
        }
      } catch (restoreError) {
        blog("Gemini focus: không khôi phục được tab trước đó", restoreError?.message || restoreError);
      }
    }
  }
}

async function testAddressWithGemini(rawMessage, conversationUrl = "https://gemini.google.com/app/b2af4712d4092d07") {
  const message = String(rawMessage || "").trim();
  if (!message) throw new Error("Nội dung gửi Gemini không được để trống.");
  if (message.length > 4000) throw new Error("Nội dung gửi Gemini quá dài (tối đa 4.000 ký tự).");

  const run = _geminiRequestQueue.then(async () => {
    const { tab, targetUrl } = await getReusableGeminiTab(conversationUrl);
    return await runWithGeminiTabFocused(tab, async () => {
      // Bắt buộc reload sau khi active: tab Gemini để lâu có thể trắng/treo DOM.
      blog("Gemini: tab đã active; reload trang để khôi phục giao diện trước khi gửi prompt.", tab.id);
      await chrome.tabs.reload(tab.id);
      const reloaded = await waitTabComplete(tab.id, 45000);
      if (!reloaded) throw new Error("Gemini reload quá 45 giây; không gửi prompt khi trang chưa tải xong.");
      await new Promise(resolve => setTimeout(resolve, 2500));
      await chrome.storage.session.set({
        geminiTabId: tab.id,
        geminiContextUrl: targetUrl.href,
        geminiContextInitialized: false
      });

      // Reload làm mất trạng thái context ở phía trang; khởi tạo lại chỉ dẫn trước
      // khi gửi địa chỉ thực tế, nhưng vẫn giữ nguyên conversation URL đã cấu hình.
      blog("Khởi tạo lại context Gemini sau reload:", tab.id);
      await sendGeminiMessage(tab.id, GEMINI_ADDRESS_CONTEXT_PROMPT);
      await chrome.storage.session.set({
        geminiTabId: tab.id,
        geminiContextUrl: targetUrl.href,
        geminiContextInitialized: true
      });
      blog("Gemini: gửi yêu cầu chuẩn hóa trên trang vừa reload.", tab.id);
      return await sendGeminiMessage(tab.id, message);
    });
  });
  _geminiRequestQueue = run.catch(() => {});
  return run;
}

// Dùng Gemini làm phương án dự phòng khi form Nhanh.vn không tìm/chọn được địa giới.
async function resolveAddressWithGemini(address, knownRegion3, knownRegion2) {
  const rawAddress = String(address || "").trim();
  if (!rawAddress) throw new Error("Không có địa chỉ gốc để Gemini tra cứu.");

  const prompt =
    "Hãy tra cứu địa chỉ hành chính sau theo đúng quy tắc đã thống nhất trong cuộc trò chuyện. " +
    "Trả về duy nhất JSON hợp lệ với đúng hai khóa addressRegion và addressRegion2; không markdown, không giải thích.\n" +
    "Địa chỉ cần tra cứu: \"" + rawAddress + "\"\n" +
    "Địa giới 3 cấp đã trích xuất (có thể sai/thiếu): \"" + String(knownRegion3 || "").trim() + "\"\n" +
    "Địa giới 2 cấp đã trích xuất (có thể sai/thiếu): \"" + String(knownRegion2 || "").trim() + "\"";

  const cfg = await new Promise(resolve => chrome.storage.local.get({
    geminiAddressFallbackEnabled: true,
    geminiConversationUrl: "https://gemini.google.com/app/b2af4712d4092d07"
  }, resolve));
  if (cfg.geminiAddressFallbackEnabled === false) {
    throw new Error("Gemini fallback đang tắt trong cấu hình extension.");
  }
  const result = await testAddressWithGemini(prompt, cfg.geminiConversationUrl);
  const match = String(result.text || "").match(/\{[\s\S]*\}/);
  if (!match) throw new Error("Gemini không trả về JSON địa chỉ hợp lệ.");

  let parsed;
  try { parsed = JSON.parse(match[0]); }
  catch { throw new Error("Không phân tích được JSON địa chỉ do Gemini trả về."); }

  const addressRegion = String(parsed.addressRegion || "").trim();
  const addressRegion2 = String(parsed.addressRegion2 || "").trim();
  if (!addressRegion || !addressRegion2) {
    throw new Error("Gemini chưa xác minh đủ địa giới 3 cấp và 2 cấp; không tự đoán địa chỉ.");
  }
  if (addressRegion.length > 180 || addressRegion2.length > 120) {
    throw new Error("Kết quả địa giới từ Gemini không hợp lệ (quá dài).");
  }
  return { ok: true, addressRegion, addressRegion2, warning: result.warning || "" };
}

// Test chuẩn hóa địa chỉ có tra cứu Internet bằng DeepSeek Responses API.
async function testAddressWithDeepSeekWebSearch(apiToken, rawAddress) {
  const address = String(rawAddress || "").trim();
  if (!apiToken) throw new Error("Thiếu API Key DeepSeek.");
  if (!address) throw new Error("Địa chỉ không được để trống.");
  if (address.length > 500) throw new Error("Địa chỉ quá dài (tối đa 500 ký tự).");

  const prompt = `Bạn là hệ thống chuẩn hóa địa chỉ Việt Nam. Hãy sử dụng công cụ web_search để tra cứu và đối chiếu địa giới hành chính chính thức, ưu tiên nguồn của cơ quan nhà nước.

Nhiệm vụ: xác định địa chỉ theo đơn vị hành chính TRƯỚC và SAU đợt sáp nhập đơn vị hành chính năm 2025.

Địa chỉ cần chuẩn hóa:
"${address}"

Quy tắc:
- "before": địa chỉ hành chính 3 cấp trước sáp nhập, theo thứ tự Phường/Xã, Quận/Huyện/Thành phố thuộc tỉnh, Tỉnh/Thành phố trực thuộc TW. Chỉ gồm các cấp xác định được; không tự bịa.
- "after": địa chỉ hành chính 2 cấp hiện hành sau sáp nhập, theo thứ tự Phường/Xã mới, Tỉnh/Thành phố trực thuộc TW.
- Giữ nguyên phần số nhà, tên đường/tòa nhà ở ngoài hai trường này; không đưa phần chi tiết vào JSON.
- Phải tra cứu Internet để xác minh tên đơn vị hành chính và quan hệ sáp nhập; không suy đoán chỉ dựa trên tên gần giống.
- Nếu không xác định chắc chắn một trường, để giá trị trường đó là chuỗi rỗng "".
- Chỉ trả về đúng một JSON object thuần, không markdown, không giải thích, không thêm trường khác:
{"before":"","after":""}`;

  const response = await fetch("https://api.deepseek.com/responses", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + apiToken
    },
    body: JSON.stringify({
      model: "deepseek-v4-pro",
      instructions: "Tuân thủ yêu cầu đầu ra JSON. Bắt buộc sử dụng web_search để kiểm chứng thông tin địa giới hành chính.",
      input: prompt,
      tools: [{ type: "web_search" }],
      tool_choice: "required",
      max_output_tokens: 500,
      reasoning: { effort: "none" }
    })
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error("DeepSeek Responses API HTTP " + response.status + ": " + detail.slice(0, 500));
  }

  const payload = await response.json();
  const textContent = (Array.isArray(payload.output) ? payload.output : [])
    .filter(item => item?.type === "message")
    .flatMap(item => Array.isArray(item.content) ? item.content : [])
    .filter(part => part?.type === "output_text")
    .map(part => part.text || "")
    .join("\n")
    .trim();

  if (!textContent) {
    const toolUse = payload.usage?.server_tool_use;
    throw new Error("DeepSeek không trả nội dung JSON." + (toolUse ? " Web search: " + JSON.stringify(toolUse) : ""));
  }

  const cleaned = textContent
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first < 0 || last <= first) throw new Error("Không tìm thấy JSON hợp lệ trong phản hồi: " + cleaned.slice(0, 400));

  let data;
  try { data = JSON.parse(cleaned.slice(first, last + 1)); }
  catch (_) { throw new Error("DeepSeek trả JSON không hợp lệ: " + cleaned.slice(0, 400)); }

  if (typeof data.before !== "string" || typeof data.after !== "string") {
    throw new Error('JSON không đúng cấu trúc yêu cầu {"before":"", "after":""}.');
  }
  return { data: { before: data.before, after: data.after }, usage: payload.usage || null, model: payload.model || "deepseek-v4-pro" };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "RUN_FILL") {
    runFill(msg.tabId)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg?.type === "TEST_VPAGE_CONVERSATION") {
    (async () => {
      const tabId = Number(msg.tabId);
      if (!Number.isInteger(tabId)) throw new Error("tabId không hợp lệ.");
      const cfg = await chrome.storage.local.get({ tgMsgCount: 3, workerUrl: "", autoFillEnabled: false, autoOrderOnNotify: false, autoSubmitOrder: false });
      const lastN = Math.min(Math.max(parseInt(cfg.tgMsgCount, 10) || 3, 1), 20);
      blog("========== [VPage BOX TEST] BẮT ĐẦU ==========");
      blog(`[BOX TEST] tabId=${tabId}; lấy ${lastN} tin cuối; CHẾ ĐỘ CHỈ ĐỌC, không gửi Telegram/không tạo đơn/không lưu.`);
      // VPage có thể báo tab complete trước khi Angular/API tải xong nội dung hội thoại.
      // Chờ tối đa 20 giây, thử đọc lại mỗi 1 giây; chỉ tiếp tục phân tích khi có tin.
      let recentMessages = [];
      const waitStartedAt = Date.now();
      let attempt = 0;
      while (!recentMessages.length && Date.now() - waitStartedAt < 20000) {
        attempt += 1;
        recentMessages = await getRecentConversationMessages(tabId, lastN);
        if (recentMessages.length) break;
        blog(`[BOX TEST] Lần thử ${attempt}: chưa có tin nhắn; chờ thêm 1 giây...`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      blog(`[BOX TEST] Đọc được ${recentMessages.length}/${lastN} tin sau ${Math.round((Date.now() - waitStartedAt) / 1000)} giây chờ.`);
      recentMessages.forEach((m, index) => {
        const rawText = String(m?.rawText || m?.text || "");        const extractedText = String(m?.extractedText || "");
        const normalized = normalizeTrackingText(rawText);
        const trackingLink = /https?:\/\/(?:www\.)?nhanh\.vn\/tracking(?:[/?#]|$)/i.test(rawText);
        const trackingWords = ["theo doi van chuyen", "ma don hang", "thong bao tu bep", "tran trong"].filter(x => normalized.includes(x));
        const isTracking = trackingWords.length > 0 || trackingLink || /\btracking\b/i.test(rawText);
        const isTemplate = (/XÁC NHẬN ĐƠN HÀNG/i.test(rawText) && /(Số điện thoại|Điện thoại|SĐT)/i.test(rawText))
          || (/Mã đơn hàng/i.test(rawText) && /(Số điện thoại|Điện thoại|SĐT)/i.test(rawText))
          || (/(Số điện thoại|Điện thoại|SĐT)/i.test(rawText) && /Sản ?phẩm\s*:/i.test(rawText)
            && (/\d+\s*x\s*\S/i.test(rawText) || /\bcombo\s+\d+\s*(?:túi|goi|hộp|hop|combo|phần|phan)\b/i.test(rawText)));
        blog(`[BOX TEST] #${index+1} role=${m?.role||"?"} tracking=${isTracking} [${trackingWords.join(",")}] link=${trackingLink} template=${isTemplate} text="${rawText.replace(/\s+/g," ").slice(0,500)}"`);
      });
      if (!recentMessages.length) throw new Error("Không đọc được tin nhắn. Kiểm tra URL đã mở đúng hội thoại và chat đã tải xong.");
      const latestMessage = recentMessages[recentMessages.length - 1];
      if (isLatestUndeliveredMessage(latestMessage)) {
        blog("[BOX TEST] Nhánh giao hàng thất bại: production sẽ đọc link tracking/số bưu tá và gửi tin nhắn cho khách. TEST chỉ mô phỏng, không thực hiện.");
        return { ok: true, summary: "Nhánh giao hàng thất bại; đã mô phỏng, không gửi tin." };
      }
      let latestOrderSignal = "";
      let testOrderText = "";
      for (let i = recentMessages.length - 1; i >= 0; i--) {
        const m = recentMessages[i];
        if (m?.role !== "shop") continue;
        const t = String(m.rawText || m.text || "");
        const n = normalizeTrackingText(t);
        const hasTrackingLink = /https?:\/\/(?:www\.)?nhanh\.vn\/tracking(?:[/?#]|$)/i.test(t);
        const isTracking = n.includes("theo doi van chuyen") || n.includes("ma don hang")
          || n.includes("thong bao tu bep") || n.includes("tran trong") || /\btracking\b/i.test(t) || hasTrackingLink;
        if (isTracking) { latestOrderSignal = "tracking"; blog(`[BOX TEST] Duyệt ngược: gặp tin SHOP hậu xử lý tại index ${i+1}; DỪNG.`); break; }
        const isTemplate = (/XÁC NHẬN ĐƠN HÀNG/i.test(t) && /(Số điện thoại|Điện thoại|SĐT)/i.test(t))
          || (/Mã đơn hàng/i.test(t) && /(Số điện thoại|Điện thoại|SĐT)/i.test(t))
          || (/(Số điện thoại|Điện thoại|SĐT)/i.test(t) && /Sản ?phẩm\s*:/i.test(t)
            && (/\d+\s*x\s*\S/i.test(t) || /\bcombo\s+\d+\s*(?:túi|goi|hộp|hop|combo|phần|phan)\b/i.test(t)));
        if (isTemplate) { latestOrderSignal = "template"; testOrderText = t; blog(`[BOX TEST] Duyệt ngược: gặp TEMPLATE tại index ${i+1}; DỪNG, dùng đúng raw text của tin này để parse.`); break; }
      }
      blog(`[BOX TEST] latestOrderSignal=${latestOrderSignal || "none"}`);
      if (latestOrderSignal === "tracking") {
        blog("[BOX TEST] KẾT QUẢ: SKIP_NOTIFY_AND_AUTO_ORDER.");
        return { ok: true, summary: "Có tracking/mã đơn mới hơn template: bỏ qua notify và tự lên đơn." };
      }
      const orderText = latestOrderSignal === "template" ? testOrderText : "";
      blog(`[BOX TEST] COLLECT_SHOP_ORDER: ${orderText ? "có nội dung ("+orderText.length+" ký tự)" : "RỖNG"}`);
      if (!orderText) {
        const contact = findCustomerContactMessage(recentMessages);
        if (!contact) {
          blog("[BOX TEST] KẾT QUẢ: không template, không tìm thấy tin khách có cả SĐT + địa chỉ => KHÔNG notify.");
          return { ok: true, summary: "Không có template hoặc fallback contact đủ điều kiện." };
        }
        const fallbackKey = "contact:" + contact.phone;
        const st = await chrome.storage.local.get({ tgNotified: {} });
        const wasNotified = !!(st.tgNotified || {})[fallbackKey];
        blog(`[BOX TEST] FALLBACK: phone=${contact.phone}; dedup=${wasNotified ? "ĐÃ TỪNG GỬI -> SKIP" : "chưa gửi -> dự kiến notify"}.`);
        blog("[BOX TEST] Không gửi Telegram trong test.");
        return { ok: true, summary: wasNotified ? "Fallback bị chặn do đã notify số điện thoại." : "Đủ điều kiện fallback notify; không gửi thật." };
      }
      const parsed = parseOrderConfirmation(orderText);
      blog("[BOX TEST] PARSE RESULT: " + JSON.stringify(parsed));
      const phone = parsed?.phone || "";
      const conversationUrl = await getTelegramConversationLink(tabId, { name: "BOX TEST" });
      const cidMatch = String(conversationUrl || "").match(/[?&]cid=(\d+_\d+)/);
      const cid = cidMatch?.[1] || "";
      const orderUrl = conversationUrl === "__V2_NO_CID__" ? "" : (conversationUrl || (phone
        ? `https://vpage.nhanh.vn/app/conversation?customerName=${encodeURIComponent(phone)}`
        : ""));
      const hasWorker = !!cfg.workerUrl;
      blog(`[BOX TEST] TELEGRAM: dự kiến notify đơn chuẩn; CID=${cid || "(không có)"}; phone=${phone || "(trống)"}; nút Lên đơn=${phone && hasWorker ? "HIỆN" : "ẨN"}; nút Mở hội thoại=${orderUrl ? "HIỆN" : "ẨN"}.`);
      const canAutoOrder = cfg.autoOrderOnNotify && cfg.autoFillEnabled && (cid || (conversationUrl !== "__V2_NO_CID__" && !cid && phone));
      blog(`[BOX TEST] AUTO ORDER GATES: autoOrderOnNotify=${!!cfg.autoOrderOnNotify}; autoFillEnabled=${!!cfg.autoFillEnabled}; CID=${cid || "(trống)"}; kết quả=${canAutoOrder ? (cid ? "ĐỦ ĐIỀU KIỆN gọi fillOrderByCID" : "V1 đủ điều kiện gọi fillOrderByPhone") : "KHÔNG kích hoạt (thiếu CID V2 hoặc dữ liệu V1)"}.`);
      if (cfg.autoSubmitOrder) blog("[BOX TEST] autoSubmitOrder đang bật; TEST tuyệt đối không submit.");
      blog("[BOX TEST] KẾT THÚC: không gọi tgSend/processScanNotification/fillOrderByPhone; không thay đổi storage.");
      return { ok: true, summary: "Đã mô phỏng luồng template/parse/notify/auto-order trong console; không phát sinh thao tác thật." };
    })().then(sendResponse).catch(e => { blog("[BOX TEST] LỖI: " + (e?.stack || e?.message || e)); sendResponse({ ok: false, error: e.message }); });
    return true;
  }
  if (msg?.type === "TEST_VPAGE_AUTO_ORDER") {
    (async () => {
      const tabId = Number(msg.tabId);
      if (!Number.isInteger(tabId)) throw new Error("tabId không hợp lệ.");
      const cfg = await chrome.storage.local.get({
        autoSubmitOrder: false,
        autoSendTrackingLink: false,
        msgCount: "3"
      });
      if (cfg.autoSubmitOrder !== true) {
        throw new Error("Hãy bật 'Tự động bấm Lưu/gửi đơn' trong Cấu hình trước khi chạy test.");
      }
      if (cfg.autoSendTrackingLink !== true) {
        throw new Error("Hãy bật 'Tự động gửi link Theo dõi vận chuyển' trong Cấu hình trước khi chạy test.");
      }

      blog("========== [VPage FULL AUTO-ORDER TEST] BẮT ĐẦU ==========");
      blog("[FULL TEST] Chế độ thực tế: sẽ trích xuất, điền, LƯU ĐƠN THẬT và gửi link tracking vào đúng hội thoại.");
      let fullTestSucceeded = false;
      try {
        const lastN = Math.min(Math.max(parseInt(cfg.msgCount, 10) || 3, 1), 10);
        let recentMessages = [];
        let previousSignature = "";
        let stableCount = 0;
        const startedAt = Date.now();
        // VPage có thể mở khung chat trước nhưng bubble vẫn đang tải.
        // Chỉ tiếp tục khi có nội dung thật và kết quả ổn định qua 3 lần đọc liên tiếp.
        while (Date.now() - startedAt < 45000) {
          const current = await getRecentConversationMessages(tabId, lastN);
          // Dùng role + nội dung để so sánh; messageId của bubble có thể thay đổi khi VPage render lại.
          // Tin "." / "..." vẫn là message thực tế, nên không được dùng độ dài text để kết luận chat chưa tải.
          const signature = current.map((m) => `${m.role || ""}:${String(m.text || "").replace(/\s+/g, " ").trim()}`).join("|");
          const hasMessages = current.length > 0;
          if (hasMessages && signature && signature === previousSignature) stableCount++;
          else stableCount = hasMessages ? 1 : 0;
          previousSignature = signature;
          recentMessages = current;
          blog(`[FULL TEST] Đang chờ chat tải ổn định: số tin=${current.length}; ổn định=${stableCount}/3; đã chờ=${Math.round((Date.now() - startedAt) / 1000)}s.`);
          if (stableCount >= 3) break;
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
        if (stableCount < 3 || !recentMessages.length) {
          throw new Error("Khung chat chưa tải xong hoặc nội dung chưa ổn định sau 45 giây. Giữ tab mở để kiểm tra, không chạy AutoFill.");
        }

        recentMessages.forEach((m, i) => blog(
          `[FULL TEST] #${i + 1} role=${m.role || "?"} text="${String(m.text || "").replace(/\s+/g, " ").slice(0, 400)}"`
        ));
        const latestMessage = recentMessages[recentMessages.length - 1];
        if (isLatestUndeliveredMessage(latestMessage)) {
          throw new Error("Tin nhắn mới nhất là thông báo giao hàng thất bại; dừng để tránh tạo đơn trùng.");
        }

        let signal = "";
        for (let i = recentMessages.length - 1; i >= 0; i--) {
          const m = recentMessages[i];
          if (m?.role !== "shop") continue;
          const t = String(m.text || "");
          const n = normalizeTrackingText(t);
          const tracking = n.includes("theo doi van chuyen") || n.includes("ma don hang")
            || n.includes("thong bao tu bep")
            || n.includes("tran trong") || /\btracking\b/i.test(t)
            || /https?:\/\/(?:www\.)?nhanh\.vn\/tracking(?:[/?#]|$)/i.test(t);
          if (tracking) { signal = "tracking"; break; }
          const template = (/XÁC NHẬN ĐƠN HÀNG/i.test(t) && /(Số điện thoại|Điện thoại|SĐT)/i.test(t))
            || (/Mã đơn hàng/i.test(t) && /(Số điện thoại|Điện thoại|SĐT)/i.test(t))
            || (/(Số điện thoại|Điện thoại|SĐT)/i.test(t) && /Sản ?phẩm\s*:/i.test(t)
              && (/\d+\s*x\s*\S/i.test(t) || /\bcombo\s+\d+\s*(?:túi|goi|hộp|hop|combo|phần|phan)\b/i.test(t)));
          if (template) { signal = "template"; break; }
        }
        if (signal === "tracking") throw new Error("Đã có tin tracking/hậu xử lý mới hơn; không tạo đơn trùng.");
        if (signal !== "template") throw new Error("Không tìm thấy mẫu xác nhận đơn hợp lệ trong các tin nhắn gần nhất.");

        blog("[FULL TEST] Đã xác định có template đơn hợp lệ. Chạy đúng runFill(mode=webhook) để điền và tự lưu.");
        const result = await runFill(tabId, { mode: "webhook" });
        blog("[FULL TEST] Kết quả runFill: " + JSON.stringify(result).slice(0, 1200));
        if (result?.submitted !== true) {
          throw new Error(result?.summary || result?.error || "Đơn chưa được xác nhận lưu thành công; không gửi link tracking.");
        }

        blog("[FULL TEST] Xác nhận đã lưu đơn thành công. Bắt đầu lấy link lịch trình.");
        const tracking = await sendAutoOrderTrackingLink(tabId);
        result.trackingLinkSent = !!tracking?.ok;
        if (!tracking?.ok) {
          result.trackingLinkError = tracking?.reason || "tracking-link-failed";
          throw new Error("Đơn đã lưu thành công nhưng gửi link tracking thất bại: " + result.trackingLinkError);
        }
        result.summary = (result.summary || "Đã lưu đơn.") + "\nĐã gửi link tracking cho khách. Mã đơn: " + tracking.orderId;
        blog("[FULL TEST] HOÀN TẤT: đã lưu đơn " + tracking.orderId + " và gửi link tracking.");
        fullTestSucceeded = true;
        return result;
      } finally {
        await detachDebugger(tabId);
        if (fullTestSucceeded) {
          try {
            await chrome.tabs.remove(tabId);
            blog("[FULL TEST] Đã đóng tab test VPage sau khi hoàn tất thành công.");
          } catch (e) {
            blog("[FULL TEST] Không đóng được tab test: " + e.message);
          }
        } else {
          blog("[FULL TEST] Giữ nguyên tab VPage vì test lỗi/chưa hoàn tất; không đóng để kiểm tra nội dung chat.");
        }
      }
    })().then(sendResponse).catch(e => {
      blog("[FULL TEST] DỪNG/LỖI: " + (e?.stack || e?.message || e));
      sendResponse({ ok: false, error: e.message });
    });
    return true;
  }
  if (msg?.type === "TEST_TRACKING_LINK") {
    const value = String(msg.url || "").trim();
    const normalized = normalizeTrackingText(value);
    const isNhanhTrackingUrl = /^https?:\/\/(?:www\.)?nhanh\.vn\/tracking(?:[/?#]|$)/i.test(value);
    const hasTrackingKeyword = normalized.includes("theo doi van chuyen")
      || normalized.includes("ma don hang")
      || /\btracking\b/i.test(value);
    const detected = isNhanhTrackingUrl || hasTrackingKeyword;
    blog(`[LINK TEST] input="${value.slice(0, 300)}" => detected=${detected}, nhanhTrackingUrl=${isNhanhTrackingUrl}, keyword=${hasTrackingKeyword}`);
    sendResponse({ ok: true, detected, isNhanhTrackingUrl, hasTrackingKeyword,
      message: detected ? "Đã nhận diện dấu hiệu tracking/mã đơn: theo logic hiện tại sẽ bỏ qua notify và tự lên đơn." : "Chưa nhận diện được dấu hiệu tracking/mã đơn." });
    return false;
  }
  if (msg?.type === "RUN_TEST_ORDER") {
    (async () => {
      const tabs = await chrome.tabs.query({ url: "https://vpage.nhanh.vn/*" });
      const tab = tabs.find((t) => t.url && /conversation/i.test(t.url)) || tabs[0];
      if (!tab?.id) throw new Error("Hãy mở và đăng nhập Vpage trước, sau đó bấm test lại.");
      return await runFill(tab.id, { mode: "test", orderText: msg.orderText });
    })().then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg?.type === "CHECK_ACCOUNT") {
    checkAccount(msg.apiToken)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg?.type === "DEBUGGER_CLICK") {
    // msg.x, msg.y là tọa độ TRONG IFRAME. Cần cộng offset iframe (lấy từ frame top).
    const tabId = sender?.tab?.id;
    if (!tabId) { sendResponse({ ok: false, error: "no tab" }); return true; }
    (async () => {
      const off = await getIframeOffset(tabId);
      const x = msg.x + off.x;
      const y = msg.y + off.y;
      blog(`DEBUGGER_CLICK: trong-iframe (${Math.round(msg.x)},${Math.round(msg.y)}) + offset (${Math.round(off.x)},${Math.round(off.y)}) = (${Math.round(x)},${Math.round(y)})`);
      const r = await debuggerClick(tabId, x, y);
      sendResponse(r);
    })();
    return true;
  }
  if (msg?.type === "DEBUGGER_DETACH") {
    const tabId = sender?.tab?.id;
    if (tabId) detachDebugger(tabId);
    sendResponse({ ok: true });
    return true;
  }
});


/* ============== TELEGRAM + QUÉT TỰ ĐỘNG ============== */

// Gửi tin nhắn Telegram (có thể kèm nút inline "Lên đơn").
async function tgSend(token, chatId, text, replyMarkup) {
  if (!token || !chatId) return { ok: false, error: "Thiếu token/chatId" };
  try {
    const body = { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true };
    if (replyMarkup) body.reply_markup = replyMarkup;
    const resp = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await resp.json();
    if (!data.ok) return { ok: false, error: data.description || ("HTTP " + resp.status) };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Khóa dùng chung để các lần gọi đồng thời không tạo nhiều tab scanner.
let _scannerTabPromise = null;

// Đảm bảo có một tab scanner Vpage; ưu tiên tái sử dụng tab đã lưu hoặc tab conversation có sẵn.
async function ensureScannerConversationTab() {
  if (_scannerTabPromise) {
    blog("Tab scanner: đang có yêu cầu khởi tạo khác; chờ dùng chung kết quả.");
    return _scannerTabPromise;
  }

  _scannerTabPromise = (async () => {
    const state = await chrome.storage.local.get({ vpageScannerTabId: 0 });
    const savedId = Number(state.vpageScannerTabId) || 0;
    let savedTab = null;

    if (savedId) {
      try {
        savedTab = await chrome.tabs.get(savedId);
        const url = new URL(String(savedTab.url || ""));
        const isConversation = url.hostname === "vpage.nhanh.vn" &&
          (url.pathname === "/conversation" || url.pathname.startsWith("/conversation/"));
        if (isConversation) {
          try { await chrome.tabs.update(savedTab.id, { autoDiscardable: false }); } catch (_) {}
          blog(`Dùng lại tab scanner Vpage #${savedTab.id}; status=${savedTab.status || "?"}, discarded=${!!savedTab.discarded}, active=${!!savedTab.active}.`);
          return savedTab;
        }
        blog(`Tab scanner cũ #${savedId} không còn ở trang conversation; tìm tab Vpage có sẵn trước khi tạo mới.`);
      } catch (e) {
        blog(`Không truy cập được tab scanner cũ #${savedId}: ${e?.message || e}; tìm tab Vpage có sẵn.`);
      }
    }

    // Không tạo tab mới chỉ vì ID lưu cũ bị redirect/đổi URL.
    const existingTabs = await chrome.tabs.query({ url: "https://vpage.nhanh.vn/*" });
    const candidates = (existingTabs || []).filter((tab) => {
      try {
        const url = new URL(String(tab.url || ""));
        return url.hostname === "vpage.nhanh.vn" &&
          (url.pathname === "/conversation" || url.pathname.startsWith("/conversation/"));
      } catch (_) {
        return false;
      }
    });

    // Ưu tiên tab đã tải xong, chưa discard; kế đến tab đang hoạt động.
    const reusable = candidates.find((tab) => tab.status === "complete" && !tab.discarded)
      || candidates.find((tab) => !tab.discarded)
      || candidates.find((tab) => tab.active)
      || candidates[0];

    if (reusable?.id) {
      await chrome.storage.local.set({ vpageScannerTabId: reusable.id });
      try { await chrome.tabs.update(reusable.id, { autoDiscardable: false }); } catch (_) {}
      blog(`Tái sử dụng tab Vpage conversation có sẵn #${reusable.id}; cập nhật vpageScannerTabId (thay ID cũ #${savedId || "none"}).`);
      return reusable;
    }

    // Chỉ tạo mới khi không tồn tại tab conversation nào có thể tái sử dụng.
    const scannerUrl = "https://vpage.nhanh.vn/conversation";
    blog("Không tìm thấy tab Vpage conversation đang mở; tạo một tab scanner nền mới.");
    const created = await chrome.tabs.create({ url: scannerUrl, active: false });
    if (!created?.id) throw new Error("Chrome không trả về ID của tab scanner Vpage.");

    await chrome.storage.local.set({ vpageScannerTabId: created.id });
    try { await chrome.tabs.update(created.id, { autoDiscardable: false }); } catch (_) {}

    blog(`Đã tạo tab scanner Vpage mới #${created.id} ở nền; chờ tải trang.`);
    const loaded = await waitTabComplete(created.id, 60000);
    if (!loaded) {
      blog(`Tab scanner #${created.id} chưa complete sau 60 giây; giữ ID để thử lại chu kỳ sau.`);
      return null;
    }

    await new Promise((resolve) => setTimeout(resolve, 3000));
    const readyTab = await chrome.tabs.get(created.id);
    if (readyTab.discarded || readyTab.status !== "complete") {
      blog(`Tab scanner #${created.id} chưa sẵn sàng: status=${readyTab.status}, discarded=${!!readyTab.discarded}; hoãn scan đến chu kỳ sau.`);
      return null;
    }
    await restoreVpageContentScript(created.id);
    blog(`Tab scanner Vpage #${created.id} đã tải và content script sẵn sàng.`);
    return readyTab;
  })();

  try {
    return await _scannerTabPromise;
  } finally {
    _scannerTabPromise = null;
  }
}

// Tìm tab conversation của vpage (giữ lại để tương thích/debug; scan dùng scanner riêng).
async function findConversationTab() {
  // Không phụ thuộc tab đang active (Gemini/Nhanh/website khác).
  // Ưu tiên đúng trang danh sách hội thoại, tránh chọn tab Vpage phụ hoặc tab cũ.
  const tabs = await chrome.tabs.query({ url: "https://vpage.nhanh.vn/*" });
  const candidates = (tabs || []).filter((tab) => {
    try {
      const url = new URL(String(tab.url || ""));
      return url.hostname === "vpage.nhanh.vn" &&
        (url.pathname === "/conversation" || url.pathname.startsWith("/conversation/"));
    } catch (_) {
      return false;
    }
  });
  // Ưu tiên tab đã tải và chưa bị Chrome discard; vẫn không yêu cầu active.
  return candidates.find((tab) => tab.status === "complete" && !tab.discarded)
    || candidates.find((tab) => !tab.discarded)
    || candidates[0]
    || null;
}

// Khôi phục tab Vpage khi Chrome đã discard/unload nó để giải phóng bộ nhớ.
// Chỉ reload đúng tab Vpage ở nền; không đổi active tab nên Gemini vẫn giữ focus.
async function recoverConversationTab(tabId, reason = "tab chưa được nạp") {
  let before;
  try {
    before = await chrome.tabs.get(tabId);
  } catch (e) {
    blog("Không lấy được thông tin tab Vpage để khôi phục:", e?.message || e);
    return false;
  }
  if (!before || !/^https:\/\/vpage\.nhanh\.vn\/conversation(?:\/|$)/.test(String(before.url || ""))) {
    blog("Bỏ khôi phục vì tab không còn là trang conversation Vpage.");
    return false;
  }

  blog(`Khôi phục tab Vpage #${tabId}: ${reason}; status=${before.status || "?"}, discarded=${!!before.discarded}, active=${!!before.active}.`);
  try {
    await chrome.tabs.reload(tabId);
    const loaded = await waitTabComplete(tabId, 45000);
    if (!loaded) {
      blog("Khôi phục Vpage thất bại: chờ tải trang quá 45 giây.");
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const current = await chrome.tabs.get(tabId);
    if (current.discarded || current.status !== "complete") {
      blog(`Khôi phục Vpage chưa hoàn tất: status=${current.status}, discarded=${!!current.discarded}.`);
      return false;
    }
    await restoreVpageContentScript(tabId);
    blog("Đã khôi phục tab Vpage và xác nhận content.js/inject.js sẵn sàng.");
    return true;
  } catch (e) {
    blog("Khôi phục tab Vpage lỗi:", e?.message || e);
    return false;
  }
}

// Sau F5, content script của manifest thường tự nạp lại. Chủ động gọi thêm
// content.js ở top frame để tránh race condition; guard trong content.js chặn nạp trùng.
async function restoreVpageContentScript(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    files: ["content.js"]
  });
  await new Promise((resolve) => setTimeout(resolve, 500));
  const checks = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func: () => ({
      ready: window.__dsFillContentLoaded === true,
      url: location.href,
      title: document.title
    })
  });
  const state = checks?.[0]?.result || {};
  if (!state.ready) throw new Error("content.js chưa xác nhận trạng thái đã nạp sau refresh");
  // inject.js chạy trong MAIN world; kiểm tra riêng để tránh content.js sẵn sàng
  // nhưng bridge set giá/AutoNumeric chưa được nạp.
  let mainWorldReady = false;
  for (let attempt = 0; attempt < 10 && !mainWorldReady; attempt++) {
    const mainChecks = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: "MAIN",
      func: () => window.__dsFillInjectLoaded === true
    });
    mainWorldReady = mainChecks?.[0]?.result === true;
    if (!mainWorldReady) await new Promise((resolve) => setTimeout(resolve, 300));
  }
  if (!mainWorldReady) throw new Error("inject.js MAIN world chưa sẵn sàng sau refresh");
  blog("Vpage content.js và inject.js đã sẵn sàng sau refresh:", JSON.stringify(state));
  return true;
}

// Liệt kê hội thoại theo chế độ: V2 dùng .conv-item; V1 giữ selector cũ.
async function listConversations(tabId, scanMode = "unread", recentCount = 5) {  try {
    await closePopupsBeforeAction(tabId, "quét danh sách hội thoại");
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: function (mode, count) {
        const limit = Math.max(1, Math.min(50, Number.parseInt(count, 10) || 5));
        const parseActivityTime = (value) => {
          const text = String(value || "").trim().toLowerCase();
          if (!text) return 0;
          const now = Date.now();
          if (/vừa xong|vua xong|just now|mới đây|moi day/.test(text)) return now;
          if (/^(hôm qua|hom qua|yesterday)$/.test(text)) return now - 24 * 60 * 60 * 1000;
          let match = text.match(/(\d+)\s*(?:giây|giay|seconds?|secs?)\s*(?:trước|truoc|ago)?/i);
          if (match) return now - Number(match[1]) * 1000;
          match = text.match(/(\d+)\s*(?:phút|phut|minutes?|mins?)\s*(?:trước|truoc|ago)?/i);
          if (match) return now - Number(match[1]) * 60 * 1000;
          match = text.match(/(\d+)\s*(?:giờ|gio|hours?|hrs?|h)\s*(?:trước|truoc|ago)?/i);
          if (match) return now - Number(match[1]) * 60 * 60 * 1000;
          match = text.match(/(\d+)\s*(?:ngày|ngay|days?|d)\s*(?:trước|truoc|ago)?/i);
          if (match) return now - Number(match[1]) * 24 * 60 * 60 * 1000;
          match = text.match(/(\d+)\s*(?:tuần|tuan|weeks?|w)\s*(?:trước|truoc|ago)?/i);
          if (match) return now - Number(match[1]) * 7 * 24 * 60 * 60 * 1000;
          return 0;
        };
        const root = document.querySelector(".conversation-list-pane");
        if (root) {
          const all = Array.from(root.querySelectorAll(".conv-item")).filter((el) => el.offsetParent !== null);
          const items = mode === "recent5" ? all.slice(0, limit) : all.filter((el) => el.classList.contains("unread")).slice(0, 5);
          return { version: "v2", total: items.length, list: items.map((el, idx) => {
            const name = (el.querySelector(".conv-name")?.innerText || "").trim();
            const preview = (el.querySelector(".conv-preview")?.innerText || "").trim();
            const timeText = (el.querySelector(".conv-time")?.innerText || "").trim();
            const activityAt = parseActivityTime(timeText);
            const src = el.querySelector("img.conv-avatar-img")?.getAttribute("src") || "";
            let psid = "";
            try { psid = new URL(src, location.href).searchParams.get("psid") || ""; } catch (_) {}
            return { id: psid ? "psid:" + psid : "v2:" + idx + ":" + name, name, psid, preview, timeText, activityAt };
          }) };
        }
        const selector = mode === "recent5" ? ".item.position-relative" : ".item.position-relative.unread";
        const items = Array.from(document.querySelectorAll(selector)).filter((el) => el.offsetParent !== null).slice(0, mode === "recent5" ? limit : 5);
        const list = items.map((it, idx) => {
          const name = (it.querySelector("b.name")?.innerText || it.querySelector(".name")?.innerText || it.querySelector("b")?.innerText || "").trim();
          const a = it.querySelector("a[href]");
          const id = it.getAttribute("data-id") || it.getAttribute("data-conversation-id") || it.getAttribute("data-cid") || it.id || (a && a.getAttribute("href")) || (name ? "name:" + name : "idx:" + idx);
          return { id, name, activityAt: 0 };
        });
        return { version: "v1", total: items.length, list };
      },
      args: [scanMode, recentCount]
    });
    const r = (results && results[0] && results[0].result) || { list: [] };
    blog("listConversations: V" + (r.version === "v2" ? "2" : "1") + ", " + scanMode + ", " + r.total + " box.");
    if (r.version === "v2") blog("V2 activity:", (r.list || []).map((x) => `${x.name}: "${x.timeText}" -> ${x.activityAt ? new Date(x.activityAt).toLocaleTimeString("vi-VN") : "KHÔNG PARSE"}`).join(" | "));
    return r.list || [];
  } catch (e) {
    // Chẩn đoán theo tab thực tế, không giả định tab active là tab cần quét.
    let tabInfo = null;
    try {
      const tab = await chrome.tabs.get(tabId);
      let host = "";
      try { host = new URL(String(tab.url || "")).hostname; } catch (_) {}
      const hasHostPermission = await chrome.permissions.contains({
        origins: ["https://vpage.nhanh.vn/*"]
      });
      tabInfo = {
        tabId: tab.id,
        url: tab.url || "",
        title: tab.title || "",
        status: tab.status || "",
        active: !!tab.active,
        host,
        hasHostPermission
      };
    } catch (tabError) {
      tabInfo = { tabId, tabLookupError: tabError?.message || String(tabError) };
    }
    blog("listConversations lỗi:", e?.message || String(e), "| target:", JSON.stringify(tabInfo));
    // null = lỗi truy cập/injection; [] chỉ dùng cho trường hợp đọc thành công nhưng không có box.
    return null;
  }
}

// Mở hội thoại: V2 định danh bằng PSID, V1 giữ nguyên cách tìm cũ.
async function openConversationById(tabId, convId, scanMode = "unread") {
  try {
    await closePopupsBeforeAction(tabId, "click mở hội thoại");
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: function (wantId, mode) {
        const root = document.querySelector(".conversation-list-pane");
        if (root) {
          const items = Array.from(root.querySelectorAll(".conv-item")).filter((el) => el.offsetParent !== null);
          const el = items.find((item, idx) => {
            if (mode !== "recent5" && !item.classList.contains("unread")) return false;
            const src = item.querySelector("img.conv-avatar-img")?.getAttribute("src") || "";
            let psid = "";
            try { psid = new URL(src, location.href).searchParams.get("psid") || ""; } catch (_) {}
            const name = (item.querySelector(".conv-name")?.innerText || "").trim();
            return (psid ? "psid:" + psid : "v2:" + idx + ":" + name) === wantId;
          });
          if (!el) return { ok: false };
          el.scrollIntoView({ block: "center" });
          el.click();
          return { ok: true };
        }
        const selector = mode === "recent5" ? ".item.position-relative" : ".item.position-relative.unread";        const items = Array.from(document.querySelectorAll(selector)).filter((el) => el.offsetParent !== null);
        const idOf = (it, idx) => {
          const a = it.querySelector("a[href]");
          const name = (it.querySelector("b.name")?.innerText || it.querySelector(".name")?.innerText || it.querySelector("b")?.innerText || "").trim();
          return it.getAttribute("data-id") || it.getAttribute("data-conversation-id") || it.getAttribute("data-cid") || it.id || (a && a.getAttribute("href")) || (name ? "name:" + name : "idx:" + idx);
        };
        const el = items.find((it, idx) => idOf(it, idx) === wantId);
        if (!el) return { ok: false };
        el.scrollIntoView({ block: "center" });
        const target = el.querySelector(".info, .content, b.name, .name") || el;
        const opts = { bubbles: true, cancelable: true, view: window };
        try { target.dispatchEvent(new PointerEvent("pointerdown", opts)); } catch (_) {}
        target.dispatchEvent(new MouseEvent("mousedown", opts));
        target.dispatchEvent(new MouseEvent("mouseup", opts));
        target.dispatchEvent(new MouseEvent("click", opts));
        el.click();
        return { ok: true };
      },      args: [convId, scanMode]
    });
    return !!(results && results[0] && results[0].result && results[0].result.ok);
  } catch (e) {
    blog("openConversationById lỗi:", e.message);
    return false;
  }
}

// Hỏi content script: trong N tin GẦN NHẤT (từ dưới lên) có tin SHOP nào là
// khối đơn hàng không? Thử ở mọi frame (khung chat có thể là iframe).
// Trả text đầy đủ hoặc "".
async function getShopOrderText(tabId, lastN = 3) {
  for (const frameId of await getFrameIds(tabId)) {
    try {
      const res = await sendToFrame(tabId, frameId, { type: "COLLECT_SHOP_ORDER", lastN });
      if (res && res.orderText) return res.orderText;
    } catch (_) {}
  }
  return "";
}

// Lấy N tin nhắn gần nhất để cảnh báo Telegram khi AI chưa kịp tạo template chốt đơn.
// Lấy CID hội thoại V2 sau khi đã click mở box. VPage dùng khóa composite fanpageId_conversationId.
async function getTelegramConversationLink(tabId, conv) {
  let context = {};
  try {
    // Ưu tiên dựng CID trực tiếp từ avatar khách hàng và avatar fanpage.
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: function () {
        const currentUrl = (() => { try { return new URL(location.href); } catch (_) { return null; } })();
        const isV2 = !!document.querySelector(".conv-toolbar")
          || !!document.querySelector("img.page-reply-avatar")
          || currentUrl?.hostname === "vpage.nhanh.vn";
        if (!isV2) return { version: "v1", cid: "", link: "" };

        const customerAvatar = document.querySelector(
          "img.rounded-circle.cursor-pointer.object-fit-cover.me-2.flex-shrink-0"
        );
        const pageAvatar = document.querySelector(
          "img.page-reply-avatar.rounded-circle.border-0.bg-transparent"
        );

        let psid = "";
        try {
          const src = customerAvatar?.getAttribute("src") || "";
          psid = new URL(src, location.href).searchParams.get("psid") || "";
        } catch (_) {}

        const pageSrc = pageAvatar?.getAttribute("src") || "";
        const fanpageId = pageSrc.match(/graph\.facebook\.com\/(\d+)\/picture(?:\?|$)/i)?.[1] || "";

        if (!/^\d+$/.test(fanpageId) || !/^\d+$/.test(psid)) {
          return {
            version: "v2",
            cid: "",
            fanpageId,
            psid,
            reason: "Không trích xuất được fanpageId hoặc PSID từ hai avatar"
          };
        }

        const cid = fanpageId + "_" + psid;
        return {
          version: "v2",
          cid,
          fanpageId,
          psid,
          link: "https://vpage.nhanh.vn/conversation?cid=" + cid,
          source: "avatar"
        };
      },
      args: []
    });
    context = results?.[0]?.result || {};
  } catch (e) {
    blog("Telegram link: đọc avatar gặp lỗi cho \"" + (conv?.name || "") + "\": " + e.message);
  }

  if (context.version === "v1") {
    // V1 vẫn giữ đường dẫn tìm hội thoại theo SĐT như trước.
    return "";
  }

  if (context.version === "v2") {
    const cid = String(context.cid || "").trim();
    if (/^\d+_\d+$/.test(cid)) {
      blog("Telegram link: dựng CID từ avatar thành công cho \"" + (conv?.name || "") + "\": fanpageId=" + context.fanpageId + ", PSID=" + context.psid + ", CID=" + cid + ".");
      return context.link;
    }
    blog("Telegram link: V2 trích xuất CID từ avatar thất bại cho \"" + (conv?.name || "") + "\": " + (context.reason || "CID trống") + "; fanpageId=" + (context.fanpageId || "(trống)") + "; PSID=" + (context.psid || "(trống)") + ". Thử Copy link hội thoại.");
  } else {
    // Không xác định được version hoặc lỗi đọc DOM: chỉ thử fallback nếu tab đang ở VPage.
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!String(tab?.url || "").startsWith("https://vpage.nhanh.vn/")) {
        blog("Telegram link: không xác định được V2; không thử Copy link để tránh tác động nhầm trang.");
        return "__V2_NO_CID__";
      }
    } catch (_) {
      return "__V2_NO_CID__";
    }
  }

  // Fallback V2: hook clipboard.writeText trong MAIN world, click nút Copy link
  // và lấy URL ngay tại thời điểm VPage ghi clipboard (không cần quyền readText).
  try {
    const copyResults = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: "MAIN",
      func: async function () {
        const buttons = Array.from(document.querySelectorAll('a[title="Copy link hội thoại"]'))
          .filter((el) => el.getClientRects().length > 0);
        if (buttons.length !== 1) {
          return {
            ok: false,
            reason: buttons.length === 0
              ? "Không tìm thấy nút Copy link hội thoại"
              : "Có nhiều nút Copy link hội thoại, không thể xác định duy nhất"
          };
        }

        const clipboard = navigator.clipboard;
        if (!clipboard || typeof clipboard.writeText !== "function") {
          return { ok: false, reason: "Clipboard API không khả dụng" };
        }

        const originalWriteText = clipboard.writeText;
        let copiedText = "";
        let hooked = false;
        try {
          clipboard.writeText = function (value) {
            copiedText = String(value ?? "");
            return originalWriteText.call(this, value);
          };
          hooked = clipboard.writeText !== originalWriteText;
        } catch (_) {}

        if (!hooked) {
          return { ok: false, reason: "Không hook được clipboard.writeText" };
        }

        try {
          buttons[0].click();
          for (let i = 0; i < 30 && !copiedText; i++) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        } finally {
          try { clipboard.writeText = originalWriteText; } catch (_) {}
        }

        if (!copiedText) {
          return { ok: false, reason: "Vpage không gọi clipboard.writeText sau khi click" };
        }

        try {
          const url = new URL(copiedText);
          const cid = url.searchParams.get("cid") || "";
          if (url.origin !== "https://vpage.nhanh.vn"
            || url.pathname !== "/conversation"
            || !/^\d+_\d+$/.test(cid)) {
            return { ok: false, reason: "URL copy không đúng định dạng CID VPage", copiedText };
          }
          return { ok: true, cid, link: url.origin + url.pathname + "?cid=" + cid };
        } catch (_) {
          return { ok: false, reason: "Không phân tích được URL copy", copiedText };
        }
      },
      args: []
    });

    const copied = copyResults?.[0]?.result || {};
    if (copied.ok && /^\d+_\d+$/.test(String(copied.cid || ""))) {
      blog("Telegram link: fallback Copy link thành công cho \"" + (conv?.name || "") + "\": CID=" + copied.cid + ".");
      return copied.link;
    }
    blog("Telegram link: fallback Copy link thất bại cho \"" + (conv?.name || "") + "\": " + (copied.reason || "Không nhận được kết quả") + ".");
    return "__V2_NO_CID__";
  } catch (e) {
    blog("Telegram link: lỗi fallback Copy link cho \"" + (conv?.name || "") + "\": " + e.message);
    return "__V2_NO_CID__";
  }
}

async function getRecentConversationMessages(tabId, lastN = 3) {
  for (const frameId of await getFrameIds(tabId)) {
    try {
      const res = await sendToFrame(tabId, frameId, { type: "TEST_COLLECT_RECENT_MESSAGES", lastN });
      if (res && Array.isArray(res.messages) && res.messages.length) {
        return res.messages
          .filter((m) => {
            const raw = String(m?.rawText || "").replace(/\s+/g, " ").trim();
            // "." và "..." là message thực tế trên VPage, không được loại bỏ.
            if (!raw) return false;
            return !(/Chọn tin nhắn/i.test(raw) && /Sao chép/i.test(raw) && /Ghim/i.test(raw));
          })
          .map((m) => ({
            role: m.role,
            text: String(m.rawText || ""),
            sender: "",
            messageId: m.messageId || ""
          }));
      }
    } catch (_) {}
  }
  return [];
}

function isLatestUndeliveredMessage(message) {
  if (!message || message.role !== "shop") return false;
  const text = normalizeTrackingText(message.text || "");
  // Nhanh.vn có nhiều mẫu thông báo giao thất bại; mẫu mới có nút "Liên hệ Bưu Tá"
  // thay vì câu "Chưa giao được thành công" / "Trân trọng - Mã vận đơn".
  return text.includes("chua giao duoc thanh cong")
    || (text.includes("tran trong") && text.includes("ma van don"))
    || text.includes("giao hang that bai")
    || text.includes("giao hang khong thanh cong")
    || text.includes("khong giao duoc")
    || text.includes("mat kha nhieu cong suc")
    || text.includes("lien he buu ta");
}

/* Tin Business Agent báo sẽ kiểm tra vận chuyển: trả khách link tracking của đơn mới nhất. */
function isLatestTrackingRequestMessage(message) {
  if (!message || message.role !== "shop") return false;
  const text = normalizeTrackingText(message.text || "");
  return text.includes("don cua minh de em kiem tra thong tin ben van chuyen roi em bao cho minh");
}

async function getLatestOrderTrackingUrl(tabId) {
  for (const frameId of await getFrameIds(tabId)) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: function () {
          const items = Array.from(document.querySelectorAll(".c-msg-item"));
          for (let i = items.length - 1; i >= 0; i--) {
            const links = Array.from(items[i].querySelectorAll('a[href*="/tracking"]'));
            for (let j = links.length - 1; j >= 0; j--) {
              const raw = links[j].href || links[j].getAttribute("href") || "";
              try {
                const url = new URL(raw, location.href);
                if (/^https?:$/.test(url.protocol) && /(^|\.)nhanh\.vn$/i.test(url.hostname) && /\/tracking(?:\/|$)/i.test(url.pathname)) {
                  return { ok: true, url: url.href };
                }
              } catch (_) {}
            }
          }
          return { ok: false, reason: "không tìm thấy link tracking trong các tin nhắn hội thoại" };
        }
      });
      const result = results?.[0]?.result;
      if (result?.ok && result.url) return result;
      if (result?.reason) blog("Tracking link reply: " + result.reason);
    } catch (e) {
      blog("Tracking link reply: lỗi lấy link tracking: " + e.message);
    }
  }
  return null;
}

// Lấy link "Xem vận đơn" nằm ngay trong tin nhắn giao thất bại mới nhất.
async function getLatestUndeliveredTrackingUrl(tabId) {
  for (const frameId of await getFrameIds(tabId)) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: function () {
          const items = Array.from(document.querySelectorAll(".c-msg-item"));
          const item = items[items.length - 1];
          if (!item) return { ok: false, reason: "không có tin nhắn" };
          const bubble = item.querySelector(".c-msg");
          if (!bubble) return { ok: false, reason: "không có nội dung tin mới nhất" };
          const text = String(bubble.innerText || item.innerText || "")
            .toLowerCase().replace(/đ/g, "d")
            .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
            .replace(/\s+/g, " ").trim();
          const links = Array.from(item.querySelectorAll('a[href*="/tracking"]'));          const linkText = links.map((a) => String(a.innerText || a.textContent || "").toLowerCase()).join(" ");
          const isTarget = text.includes("chua giao duoc thanh cong")
            || (text.includes("tran trong") && text.includes("ma van don"))
            || text.includes("giao hang that bai")
            || text.includes("giao hang khong thanh cong")
            || text.includes("khong giao duoc")
            || text.includes("mat kha nhieu cong suc")
            || text.includes("lien he buu ta")
            || linkText.includes("liên hệ bưu tá")
            || linkText.includes("lien he buu ta");
          if (!isTarget) return { ok: false, reason: "tin mới nhất không khớp mẫu giao thất bại (không có từ khóa hoặc nút Liên hệ Bưu Tá)" };
          // Ưu tiên đúng nút "Liên hệ Bưu Tá"; tương thích mẫu cũ "Xem vận đơn".
          const link = links.find((a) => /liên hệ bưu tá|lien he buu ta/i.test(String(a.innerText || a.textContent || "")))
            || links.find((a) => /xem vận đơn|xem van don/i.test(String(a.innerText || a.textContent || "")))
            || links[0];
          return link ? { ok: true, url: link.href, text, linkLabel: String(link.innerText || link.textContent || "").trim() }
            : { ok: false, reason: "không có link tracking trong tin giao thất bại mới nhất" };
        }
      });
      const result = results?.[0]?.result;
      if (result?.ok && result.url) return result;
      if (result?.reason) blog("Undelivered follow-up: " + result.reason);
    } catch (e) {
      blog("Undelivered follow-up: lỗi lấy link vận đơn:", e.message);
    }
  }
  return null;
}

// Đọc số điện thoại bưu tá từ trang tracking.
async function getCourierPhone(trackingTabId, timeout = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: trackingTabId, frameIds: [0] },
        func: function () {
          const links = Array.from(document.querySelectorAll('a[href^="tel:"]'));
          const courier = links.find((a) => {
            const parentText = String(a.closest(".text-center.mb-2")?.innerText || a.parentElement?.innerText || "");
            return /bưu tá/i.test(parentText);
          });
          const raw = courier?.getAttribute("href")?.replace(/^tel:/i, "").trim()
            || "";
          return raw ? raw : "";
        }
      });
      const phone = results?.[0]?.result;
      if (phone) return phone;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return "";
}

// Gửi tin nhắn vào ô trả lời của đúng hội thoại đang được quét.
async function sendCourierPhoneMessage(tabId, message) {
  for (const frameId of await getFrameIds(tabId)) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: async function (text) {
          const areas = Array.from(document.querySelectorAll("textarea"))
            .filter((el) => el.isConnected && el.getClientRects().length > 0 && !el.disabled);
          const area = areas.find((el) => /trả lời từ|tra loi tu/i.test(el.placeholder || ""))
            || areas.find((el) => /cdk-textarea-autosize/.test(el.className || "") && /trả lời|tra loi/i.test(el.placeholder || ""));
          if (!area) return { ok: false, reason: "không tìm thấy ô Trả lời" };
          area.focus();
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
          if (setter) setter.call(area, text);
          else area.value = text;
          area.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
          area.dispatchEvent(new Event("change", { bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 250));
          const opts = { bubbles: true, cancelable: true, key: "Enter", code: "Enter", keyCode: 13, which: 13 };
          area.dispatchEvent(new KeyboardEvent("keydown", opts));
          area.dispatchEvent(new KeyboardEvent("keypress", opts));
          area.dispatchEvent(new KeyboardEvent("keyup", opts));
          await new Promise((resolve) => setTimeout(resolve, 1200));
          const cleared = !String(area.value || "").trim();
          return {
            ok: cleared,
            attempted: true,
            cleared,
            reason: cleared ? "đã phát Enter và ô trả lời đã được xóa" : "đã phát Enter nhưng ô trả lời chưa được xóa"
          };
        },
        args: [message]
      });
      const result = results?.[0]?.result;
      if (result?.ok) return result;
      if (result?.reason) blog("Undelivered follow-up: " + result.reason);
    } catch (e) {
      blog("Undelivered follow-up: lỗi gửi tin:", e.message);
    }
  }
  return { ok: false, reason: "không gửi được tin nhắn trong các frame của hội thoại" };
}

// Chỉ gửi cảnh báo dự phòng khi có tin KHÁCH chứa cả số điện thoại và dấu hiệu địa chỉ.
// Không tự động lên đơn từ tin nhắn thô.
function findCustomerContactMessage(messages) {
  const recent = Array.isArray(messages) ? messages : [];
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i] || {};
    if (m.role !== "customer" && m.role !== "client" && m.role !== "khach") continue;
    const t = String(m.text || "").trim();
    const phone = t.match(/(?:\+?84|0)\d(?:[\s.-]?\d){8,10}/);
    const hasAddress = /(địa chỉ|\bphường\b|\bxã\b|\bquận\b|\bhuyện\b|\bấp\b|\bthôn\b|\bđường\b|\bchung cư\b)/i.test(t);
    if (phone && hasAddress) return { text: t, phone: phone[0].replace(/\D/g, ""), sender: m.sender || "" };
  }
  return null;
}

// Định dạng khối đơn hàng thành nội dung Telegram ĐẦY ĐỦ.
// - Phần trên: các trường đã parse (đẹp, có emoji) để dễ đọc nhanh.
// - Phần dưới: NGUYÊN VĂN khối đơn shop đã nhắn, đảm bảo KHÔNG sót thông tin
//   nào (mã đơn, hình thức thanh toán, ghi chú... dù parser chưa tách riêng).
function formatOrderForTelegram(parsed, conversationName, rawText, orderUrl) {
  const fmt = (n) => (Number(n) || 0).toLocaleString("vi-VN");
  const lines = [];
  lines.push("🛎 <b>ĐƠN MỚI CHỐT</b>");
  if (conversationName) lines.push(`💬 Hội thoại: ${escapeHtml(conversationName)}`);
  lines.push("");

  if (parsed) {
    if (parsed.name) lines.push(`👤 <b>Tên người nhận:</b> ${escapeHtml(parsed.name)}`);
    if (parsed.phone) lines.push(`📞 <b>Số điện thoại:</b> ${escapeHtml(parsed.phone)}`);
    const fullAddr = [parsed.address, parsed.addressRegion].filter(Boolean).join(", ");
    if (fullAddr) lines.push(`📍 <b>Địa chỉ:</b> ${escapeHtml(fullAddr)}`);
    if (Array.isArray(parsed.products) && parsed.products.length) {
      lines.push(`🛒 <b>Sản phẩm:</b>`);
      for (const p of parsed.products) {
        const price = Number(p.price) ? ` - ${fmt(p.price)}` : "";
        lines.push(`   • ${p.quantity} x ${escapeHtml(p.name)}${price}`);
      }
    }
    if (parsed.shippingFee != null) lines.push(`🚚 <b>Phí vận chuyển:</b> ${fmt(parsed.shippingFee)}`);
    if (Number(parsed.discount)) lines.push(`🏷 <b>Chiết khấu:</b> ${fmt(parsed.discount)}`);
    if (parsed.totalCOD != null) lines.push(`💰 <b>Tổng:</b> ${fmt(parsed.totalCOD)}`);
  }

  // Link lên đơn (kèm SĐT) - để bấm mở đúng hội thoại và cho trigger tự động.
  if (orderUrl) {
    lines.push("");
    lines.push(`🔗 <a href="${escapeHtml(orderUrl)}">Mở hội thoại để lên đơn</a>`);
  }

  // Luôn kèm nguyên văn khối đơn để đảm bảo gửi ĐỦ mọi thông tin.
  if (rawText && rawText.trim()) {
    lines.push("");
    lines.push("📋 <b>Chi tiết đầy đủ:</b>");
    lines.push(`<pre>${escapeHtml(rawText.trim())}</pre>`);
  }

  // Telegram giới hạn 4096 ký tự/tin -> cắt an toàn nếu quá dài.
  let out = lines.join("\n");
  if (out.length > 4000) out = out.slice(0, 3990) + "\n…";
  return out;
}

// Chạy 1 lượt quét: mở LẦN LƯỢT các hội thoại CHƯA ĐỌC, nếu tin GẦN NHẤT bên
// SHOP là khối đơn hàng thì gửi NỘI DUNG ĐẦY ĐỦ về Telegram (chống trùng theo SĐT).
// Dấu vân tay đơn hàng: nhận diện cùng một đơn dù được gửi trong nhiều hội thoại/CID.
function buildOrderFingerprint(parsed) {
  if (!parsed || !parsed.phone) return "";
  const phone = String(parsed.phone).replace(/\\D/g, "");
  if (phone.length < 9) return "";

  const products = (Array.isArray(parsed.products) ? parsed.products : [])
    .map((p) => ({
      name: normalizeTrackingText(p?.name || "").replace(/[^a-z0-9]+/g, " ").trim(),
      quantity: Number(p?.quantity) || 0,
      price: Number(p?.price) || 0
    }))
    .filter((p) => p.name && p.quantity > 0)
    .sort((a, b) => a.name.localeCompare(b.name) || a.quantity - b.quantity || a.price - b.price);

  if (!products.length) return "";
  const payload = JSON.stringify({
    phone,
    address: normalizeTrackingText([parsed.address, parsed.addressRegion].filter(Boolean).join(" ")).replace(/[^a-z0-9]+/g, " ").trim(),
    products,
    shippingFee: Number(parsed.shippingFee) || 0,
    discount: Number(parsed.discount) || 0,
    totalCOD: Number(parsed.totalCOD) || 0
  });

  // FNV-1a 32-bit; đủ gọn để dùng làm key trong chrome.storage.local.
  let hash = 0x811c9dc5;
  for (let i = 0; i < payload.length; i++) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return "orderfp:" + (hash >>> 0).toString(16).padStart(8, "0");
}

async function runAutoOrderForScanItem(item, cfg, reason = "sau khi gửi Telegram") {
  if (item.kind !== "order" || !cfg.autoOrderOnNotify || !cfg.autoFillEnabled) return false;

  const target = item.cid || item.legacyPhone || "";
  if (!target) {
    blog(`AutoOrder: không có CID/SĐT hợp lệ cho "${item.conversationName}"; không thể kích hoạt.`);
    return false;
  }

  // Dedupe riêng cho thao tác tạo đơn, tách biệt với fingerprint chống gửi Telegram.
  // Nếu trước đó chỉ gửi Telegram mà chưa chạy được AutoOrder, lần quét sau vẫn được phép thử.
  // Khóa theo từng tin template, không khóa vĩnh viễn theo fingerprint nội dung đơn.
  // Khách có thể đặt lại cùng sản phẩm/số lượng/địa chỉ ở một tin nhắn mới.
  // messageId giữ dedupe qua các chu kỳ quét nhưng cho phép đơn mới có nội dung giống đơn cũ.
  const templateIdentity = String(item.templateMessageId || "").trim() || item.fingerprintKey || item.kind;
  const orderKey = `autoOrder:${target}:${templateIdentity}`;
  const state = await chrome.storage.local.get({ autoOrderProcessed: {} });
  const processed = state.autoOrderProcessed || {};
  if (processed[orderKey] && Date.now() - processed[orderKey] <= 30 * 86400000) {
    blog(`AutoOrder: đã xử lý thành công trước đó cho "${item.conversationName}", bỏ qua tạo trùng.`);
    return true;
  }

  try {
    let autoResult;
    if (item.cid && /^\d+_\d+$/.test(String(item.cid))) {
      blog(`Tuần tự AutoOrder ${reason}: kích hoạt theo CID ${item.cid}.`);
      autoResult = await fillOrderByCID(String(item.cid));
    } else if (item.legacyPhone) {
      blog(`Tuần tự AutoOrder V1 ${reason}: kích hoạt theo SĐT ${item.legacyPhone}.`);
      autoResult = await fillOrderByPhone(item.legacyPhone);
    } else {
      blog(`AutoOrder: CID V2 không hợp lệ cho "${item.conversationName}"; không fallback sang SĐT.`);
      return false;
    }

    blog(`Tuần tự AutoOrder: kết quả "${item.conversationName}": ${JSON.stringify(autoResult).slice(0, 500)}`);
    if (autoResult?.filled === true || autoResult?.submitted === true) {
      processed[orderKey] = Date.now();
      await chrome.storage.local.set({ autoOrderProcessed: processed });
      blog(`AutoOrder: đã ghi nhận xử lý thành công cho "${item.conversationName}".`);
      return true;
    }

    blog(`AutoOrder: chưa điền được đơn cho "${item.conversationName}"; không đánh dấu hoàn tất để lượt quét sau thử lại.`);
    return false;
  } catch (e) {
    blog(`Tuần tự AutoOrder: kích hoạt lên đơn lỗi cho "${item.conversationName}": ${e?.message || e}; lượt quét sau sẽ thử lại.`);
    return false;
  }
}

async function processScanNotification(item, cfg, notified) {
  const now = Date.now();
  const ttl = 86400000;
  // Chống trùng Telegram không được chặn luồng AutoOrder: có thể lần trước đã gửi
  // thông báo nhưng AutoOrder chưa bật hoặc chưa chạy thành công.
  if (item.fingerprintKey && notified[item.fingerprintKey] && now - notified[item.fingerprintKey] <= ttl) {
    await chrome.storage.local.set({ tgNotified: notified });
    blog(`Chống trùng đơn: bỏ qua gửi Telegram cho "${item.conversationName}" vì fingerprint "${item.fingerprintKey}" đã được thông báo lúc ${new Date(notified[item.fingerprintKey]).toLocaleString("vi-VN")}.`);
    await runAutoOrderForScanItem(item, cfg, "dù fingerprint Telegram đã trùng");
    return true;
  }

  const result = await tgSend(cfg.tgToken, cfg.tgChatId, item.text, item.markup);
  if (!result.ok) {
    blog(`Tuần tự: gửi Telegram lỗi cho "${item.conversationName}": ${result.error}; sẽ thử lại ở lượt quét sau.`);
    return false;
  }

  if (item.fingerprintKey) notified[item.fingerprintKey] = now;
  await chrome.storage.local.set({ tgNotified: notified });
  blog(`Tuần tự: đã gửi Telegram loại=${item.kind} cho "${item.conversationName}".`);

  // Hoàn tất tự lên đơn của box hiện tại trước khi chuyển sang box kế tiếp.
  await runAutoOrderForScanItem(item, cfg, "sau khi gửi Telegram");

  await new Promise((r) => setTimeout(r, 400));
  return true;
}

async function runScanCycle() {
  const cfg = await chrome.storage.local.get({
    tgEnabled: false, tgToken: "", tgChatId: "", msgCount: "3", tgMsgCount: 3, scanMode: "unread", scanStrategy: "fixed", scanBaselineAt: 0,
    scanDomRefreshEnabled: true, scanDomStableThreshold: 5,
    autoFillEnabled: false, autoOrderOnNotify: false, autoSubmitOrder: false, workerUrl: ""
  });
  if (!cfg.tgEnabled) {
    blog("Quét bỏ qua: tùy chọn tự động quét Telegram đang tắt (tgEnabled=false).");
    return;
  }
  if (!cfg.tgToken || !cfg.tgChatId) {
    blog("Quét bỏ qua: chưa cấu hình Telegram Bot Token hoặc Chat ID.");
    return;
  }

  // Số tin GẦN NHẤT cần đọc trong mỗi hội thoại (từ dưới lên). Mặc định 3.
  const lastN = Math.min(Math.max(parseInt(cfg.tgMsgCount, 10) || 3, 1), 20);

  // Dùng một tab scanner riêng, không phụ thuộc tab Vpage người dùng đang thao tác.
  // Tab được tạo nền (active:false), lưu ID và tái sử dụng qua các chu kỳ scan.
  const tab = await ensureScannerConversationTab();
  if (!tab) {
    blog("Quét hủy: không tạo/khôi phục được tab scanner Vpage; giữ nguyên checkpoint để thử lại chu kỳ sau.");
    return;
  }

  await closePopupsBeforeAction(tab.id, "bắt đầu chu kỳ quét");

  // Phương án B: ưu tiên focus Vpage trong giai đoạn quét/đọc hội thoại để
  // Chrome render DOM đầy đủ; Gemini và các tab vệ tinh vẫn chạy nền.
  // runScanCycleSafe sẽ trả focus về tab ban đầu sau khi lượt quét kết thúc.
  if (_scanFocusContext) _scanFocusContext.scannerTabId = tab.id;
  try {
    const currentTab = await chrome.tabs.get(tab.id);
    if (!currentTab.active) {
      await chrome.tabs.update(tab.id, { active: true });
      await new Promise((resolve) => setTimeout(resolve, 500));
      blog(`Scan focus: đã chuyển focus sang tab Vpage scanner #${tab.id}.`);
    } else {
      blog(`Scan focus: Vpage scanner #${tab.id} đã active; tiếp tục quét.`);
    }
  } catch (e) {
    blog(`Scan focus: không thể focus tab Vpage #${tab.id}: ${e?.message || e}`);
  }

  // Không để Chrome tự động discard tab scanner nếu có thể.
  try {
    await chrome.tabs.update(tab.id, { autoDiscardable: false });
  } catch (e) {
    blog(`Không đặt được autoDiscardable=false cho scanner #${tab.id}: ${e?.message || e}`);
  }

  if (tab.discarded || tab.status === "unloaded") {
    const recovered = await recoverConversationTab(
      tab.id,
      `scanner tab bị discard/unload (status=${tab.status || "?"}, discarded=${!!tab.discarded})`
    );
    if (!recovered) {
      blog("Quét hủy: không khôi phục được tab scanner Vpage; giữ nguyên checkpoint để thử lại chu kỳ sau.");
      return;
    }
  }

  // Chọn danh sách theo cấu hình: chỉ chưa đọc (mặc định) hoặc 5 box gần nhất.
  const scanMode = cfg.scanMode === "recent5" ? "recent5" : "unread";
  const recentCount = Math.max(1, Math.min(50, parseInt(cfg.scanRecentCount, 10) || 5));
  const incremental = cfg.scanStrategy === "incremental" && scanMode === "recent5";
  const scanStartedAt = Date.now();
  let checkpointAt = 0;
  let conversations;
  if (incremental) {
    const saved = await chrome.storage.local.get({ scanActivityCheckpoint: 0 });
    checkpointAt = Number(saved.scanActivityCheckpoint) || Number(cfg.scanBaselineAt) || 0;
    // Lấy tối đa 50 box để không bỏ sót box mới hoạt động nằm sau các box cũ.
    let candidates = await listConversations(tab.id, scanMode, 50);
    if (candidates === null) {
      blog("listConversations lỗi ở tab nền; thử khôi phục/reload Vpage rồi quét lại một lần.");
      if (!await recoverConversationTab(tab.id, "executeScript không truy cập được trang")) {
        blog("Quét hủy: khôi phục Vpage thất bại; không cập nhật checkpoint.");
        return;
      }
      candidates = await listConversations(tab.id, scanMode, 50);
      if (candidates === null) {
        blog("Quét hủy: listConversations vẫn lỗi sau khi khôi phục; không cập nhật checkpoint.");
        return;
      }
    }
    // Tối đa một lần F5 trong mỗi chu kỳ quét, tránh hai điều kiện refresh
    // (DOM ổn định và thiếu timestamp) reload liên tiếp.
    let refreshAttemptedThisCycle = false;

    // Theo dõi số chu kỳ liên tiếp mà fingerprint danh sách box không thay đổi.
    // Ngưỡng và quyền tự refresh được cấu hình tại trang Options.
    const snapshot = JSON.stringify(candidates.map((conv, index) => ({
      index,
      name: String(conv.name || "").trim()
    })));
    const scanState = await chrome.storage.local.get({
      scanDomFingerprint: "",
      scanDomUnchangedCount: 0
    });
    const unchangedCount = scanState.scanDomFingerprint === snapshot
      ? Number(scanState.scanDomUnchangedCount || 0) + 1
      : 1;
    const stableThreshold = Math.max(1, Math.min(50, parseInt(cfg.scanDomStableThreshold, 10) || 5));
    const autoRefreshEnabled = cfg.scanDomRefreshEnabled !== false;

    if (unchangedCount >= stableThreshold && autoRefreshEnabled && !tab.active) {
      refreshAttemptedThisCycle = true;
      blog(`DOM Vpage không thay đổi qua ${unchangedCount} lần quét liên tiếp (ngưỡng ${stableThreshold}); tab đang nền nên thử refresh.`);
      await chrome.storage.local.set({
        scanDomFingerprint: snapshot,
        scanDomUnchangedCount: 0,
        scanDomLastRefreshAt: Date.now()
      });
      try {
        await chrome.tabs.reload(tab.id);
        const loaded = await waitTabComplete(tab.id, 30000);
        if (loaded) {
          await new Promise((resolve) => setTimeout(resolve, 2500));
          await restoreVpageContentScript(tab.id);
          const refreshedCandidates = await listConversations(tab.id, scanMode, 50);
          if (refreshedCandidates && refreshedCandidates.length) {
            candidates = refreshedCandidates;
            blog(`Refresh Vpage thành công: tải lại được ${candidates.length} box.`);
          } else {
            blog("Refresh Vpage xong nhưng danh sách chưa có box; giữ danh sách trước refresh để tránh mất dữ liệu.");
          }
        } else {
          blog("Refresh Vpage quá thời gian chờ 30 giây; tiếp tục với dữ liệu danh sách trước refresh.");
        }
      } catch (refreshError) {
        blog("Refresh Vpage lỗi:", refreshError?.message || refreshError);
      }
    } else {
      await chrome.storage.local.set({
        scanDomFingerprint: snapshot,
        scanDomUnchangedCount: unchangedCount
      });
      if (!autoRefreshEnabled && unchangedCount >= stableThreshold) {
        blog(`DOM snapshot: dữ liệu ổn định ${unchangedCount} lần liên tiếp (ngưỡng ${stableThreshold}); tự refresh đang TẮT nên không reload VPage.`);
      } else if (unchangedCount >= stableThreshold && tab.active) {
        blog(`DOM ổn định ${unchangedCount} lần nhưng Vpage đang là tab active; hoãn F5 để không làm gián đoạn thao tác người dùng.`);
      } else {
        blog(`DOM snapshot: dữ liệu ổn định ${unchangedCount} lần liên tiếp (ngưỡng refresh: ${stableThreshold}).`);      }
    }

    // "Vài giây trước" không cần parse timestamp và tuyệt đối không được
    // kích hoạt reload. Giữ activityAt=0 để incremental filter đưa box vào quét
    // theo đúng thứ tự DOM của Vpage.
    const isFewSecondsLabel = (value) => {
      const normalized = String(value || "").trim().toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d")
        .replace(/\s+/g, " ");
      return /\bvai giay\b|a few seconds|few seconds|seconds ago/.test(normalized);
    };

    // Chỉ refresh khi thời gian thực sự bị thiếu/không đọc được,
    // không refresh với nhãn "vài giây trước".
    const hasUnparsedActivity = candidates.some((conv) =>
      !Number(conv.activityAt) && !isFewSecondsLabel(conv.timeText)
    );
    if (hasUnparsedActivity && autoRefreshEnabled && !refreshAttemptedThisCycle && !tab.active) {
      refreshAttemptedThisCycle = true;
      const missingNames = candidates
        .filter((conv) => !Number(conv.activityAt) && !isFewSecondsLabel(conv.timeText))
        .map((conv) => conv.name);
      blog(`Phát hiện ${missingNames.length} box V2 không đọc được thời gian (${missingNames.join(", ")}); refresh Vpage để đọc lại.`);
      try {
        await chrome.tabs.reload(tab.id);
        const loaded = await waitTabComplete(tab.id, 30000);
        if (loaded) {
          await new Promise((resolve) => setTimeout(resolve, 2500));
          await restoreVpageContentScript(tab.id);
          const refreshedCandidates = await listConversations(tab.id, scanMode, 50);
          if (refreshedCandidates && refreshedCandidates.length) {
            candidates = refreshedCandidates;
            blog(`Refresh do thiếu thời gian thành công: đọc lại được ${candidates.length} box.`);
          } else {
            blog("Refresh do thiếu thời gian xong nhưng danh sách rỗng; giữ danh sách trước refresh.");
          }
        } else {
          blog("Refresh do thiếu thời gian quá 30 giây; giữ danh sách trước refresh.");
        }
      } catch (refreshError) {
        blog("Refresh do thiếu thời gian lỗi:", refreshError?.message || refreshError);
      }
    } else if (hasUnparsedActivity && !autoRefreshEnabled) {
      const missingNames = candidates.filter((conv) => !Number(conv.activityAt) && !isFewSecondsLabel(conv.timeText)).map((conv) => conv.name);
      blog(`Có ${missingNames.length} box không đọc được thời gian (${missingNames.join(", ")}); tự refresh đang TẮT nên bỏ qua reload và vẫn đưa box vào xử lý.`);
    } else if (hasUnparsedActivity && tab.active) {
      const missingNames = candidates.filter((conv) => !Number(conv.activityAt) && !isFewSecondsLabel(conv.timeText)).map((conv) => conv.name);
      blog(`Có ${missingNames.length} box thiếu thời gian (${missingNames.join(", ")}); Vpage đang active nên hoãn F5 để tránh gián đoạn.`);
    } else if (hasUnparsedActivity && refreshAttemptedThisCycle) {
      blog("Có box thiếu thời gian nhưng chu kỳ này đã thử refresh; không F5 lần thứ hai.");
    }

    const recentSecondsBoxes = candidates.filter((conv) => isFewSecondsLabel(conv.timeText));
    if (recentSecondsBoxes.length) {
      blog(`Có ${recentSecondsBoxes.length} box "vài giây trước" (không parse timestamp); vẫn đưa vào quét theo thứ tự Vpage: ${recentSecondsBoxes.map((conv) => conv.name).join(", ")}.`);
    }

    const stillUnparsed = candidates.filter((conv) =>
      !Number(conv.activityAt) && !isFewSecondsLabel(conv.timeText)
    );
    if (stillUnparsed.length) {
      blog(`Sau refresh vẫn còn ${stillUnparsed.length} box thiếu thời gian: ${stillUnparsed.map((conv) => conv.name).join(", ")}. Sẽ đưa các box này vào xử lý để không bỏ sót.`);
    }

    const overlapMs = 2 * 60 * 1000;
    conversations = candidates.filter((conv) =>
      !Number(conv.activityAt) || Number(conv.activityAt) >= checkpointAt - overlapMs
    );
    blog(`Incremental scan: mốc=${checkpointAt ? new Date(checkpointAt).toLocaleString("vi-VN") : "chưa có"}, cửa sổ đệm 2 phút, đọc ${candidates.length} box, còn ${conversations.length} box cần kiểm tra.`);
    blog("Incremental candidates:", conversations.map((x) => `${x.name} (${x.timeText})`).join(" | ") || "(không có)");
  } else {
    conversations = await listConversations(tab.id, scanMode, recentCount);
    if (conversations === null) {
      blog("listConversations lỗi; thử khôi phục/reload Vpage rồi quét lại một lần.");
      if (!await recoverConversationTab(tab.id, "executeScript không truy cập được trang")) {
        blog("Quét hủy: không khôi phục được Vpage; không xử lý danh sách rỗng.");
        return;
      }
      conversations = await listConversations(tab.id, scanMode, recentCount);
      if (conversations === null) {
        blog("Quét hủy: listConversations vẫn lỗi sau khôi phục; bỏ lượt quét, không coi là không có box.");
        return;
      }
    }
  }
  blog(scanMode === "recent5"
    ? `Quét: ${conversations.length} box ${incremental ? "có hoạt động mới" : "gần nhất"} (bao gồm đã đọc/chưa đọc).`
    : `Quét: ${conversations.length} hội thoại CHƯA ĐỌC.`);
  if (!conversations.length) {
    if (incremental) {
      await chrome.storage.local.set({ scanActivityCheckpoint: scanStartedAt });
      blog(`Incremental scan: không có box mới; cập nhật checkpoint ${new Date(scanStartedAt).toLocaleString("vi-VN")}.`);
    }
    return;
  }

  // Chống gửi trùng: lưu key (phone/text) đã thông báo (dọn mục > 24h).
  const st = await chrome.storage.local.get({ tgNotified: {} });
  const notified = st.tgNotified || {};
  const now = Date.now();
  for (const k of Object.keys(notified)) if (now - notified[k] > 86400000) delete notified[k];

  // Gom thông báo trong một lượt quét; chỉ gửi sau khi đã duyệt xong toàn bộ box.
  let scanned = 0;
  for (const conv of conversations) {
    scanned++;
    // 1) Click mở hội thoại (theo khóa ổn định).
    const opened = await openConversationById(tab.id, conv.id, scanMode);
    if (!opened) { blog(`Quét: không mở được hội thoại "${conv.name}".`); continue; }

    // 2) Chờ khung chat nạp tin nhắn (~2.5s).
    await new Promise((r) => setTimeout(r, 2500));
    const v2ConversationUrl = await getTelegramConversationLink(tab.id, conv);

    // 3) Kiểm tra 3 tin mới nhất trước mọi luồng Telegram/tự lên đơn.
    // Nếu gặp tracking hoặc tin hệ thống/CSKH của Bếp thì bỏ qua hội thoại này ngay.
    const recentMessages = await getRecentConversationMessages(tab.id, lastN);

    // DEBUG: ghi lại chính xác dữ liệu content.js trả về cho background.
    blog(`[SCAN DEBUG] "${conv.name}" | yêu cầu=${lastN} | nhận=${recentMessages.length}`);
    recentMessages.forEach((m, index) => {
      const rawText = String(m?.text || "");
      const normalized = normalizeTrackingText(rawText);
      const trackingLink = /https?:\/\/(?:www\.)?nhanh\.vn\/tracking(?:[/?#]|$)/i.test(rawText);
      const trackingWords = ["theo doi van chuyen", "ma don hang"].filter(x => normalized.includes(x));
      const isTrackingDebug = trackingWords.length > 0 || trackingLink || /\btracking\b/i.test(rawText);
      const isTemplateDebug = isOrderTemplateMessage(rawText);
      blog(`[SCAN DEBUG] #${index + 1} role=${m?.role || "?"} len=${rawText.length} tracking=${isTrackingDebug} [${trackingWords.join(",")}] link=${trackingLink} template=${isTemplateDebug} text="${rawText.replace(/\s+/g, " ").slice(0, 260)}"`);
    });
    if (!recentMessages.length) blog(`[SCAN DEBUG] "${conv.name}" không nhận được tin nhắn nào từ content.js.`);

    // Xử lý riêng mẫu shop báo giao hàng thất bại trước quy tắc chặn "Trân trọng".
    // Chỉ xét tin mới nhất; đọc số bưu tá từ trang tracking rồi nhắn lại trong đúng box.
    const latestMessage = recentMessages[recentMessages.length - 1];

    // Nếu tin SHOP mới nhất báo sẽ kiểm tra vận chuyển, trả khách link tracking của đơn gần nhất.
    if (isLatestTrackingRequestMessage(latestMessage)) {
      const tracking = await getLatestOrderTrackingUrl(tab.id);
      if (!tracking?.url) {
        blog(`Tracking link reply "${conv.name}": tin nhắn yêu cầu kiểm tra vận chuyển nhưng chưa tìm được link tracking; chưa gửi phản hồi.`);
        continue;
      }
      const trackingReplyKey = `tracking-link-reply:${conv.id}:${tracking.url}`;
      const replyState = await chrome.storage.local.get({ trackingLinkReplySent: {} });
      const replySent = replyState.trackingLinkReplySent || {};
      if (replySent[trackingReplyKey]) {
        blog(`Tracking link reply "${conv.name}": link này đã gửi trước đó, bỏ qua gửi trùng.`);
        continue;
      }
      const customerReply = `Dạ chị theo dõi đơn hàng qua đây giúp em ạ:\n${tracking.url}`;
      const sendResult = await sendCourierPhoneMessage(tab.id, customerReply);
      if (sendResult?.ok) {
        replySent[trackingReplyKey] = Date.now();
        await chrome.storage.local.set({ trackingLinkReplySent: replySent });
        blog(`Tracking link reply "${conv.name}": đã gửi link tracking ${tracking.url} cho khách.`);
      } else {
        blog(`Tracking link reply "${conv.name}": gửi thất bại (${sendResult?.reason || "không rõ lỗi"}); sẽ thử lại ở lượt quét sau.`);
      }
      continue;
    }

    if (isLatestUndeliveredMessage(latestMessage)) {
      const tracking = await getLatestUndeliveredTrackingUrl(tab.id);
      if (!tracking?.url) {
        blog(`Quét: "${conv.name}" - tin giao thất bại nhưng chưa lấy được link vận đơn; bỏ qua box này.`);
        continue;
      }

      const trackingId = tracking.url.match(/[?&]id=([^&]+)/i)?.[1] || "";
      const followupKey = `undelivered:${conv.id}:${decodeURIComponent(trackingId)}`;
      const followupState = await chrome.storage.local.get({ trackingFollowupSent: {} });
      const followupSent = followupState.trackingFollowupSent || {};
      if (followupSent[followupKey]) {
        blog(`Quét: "${conv.name}" - đã xử lý tin giao thất bại này trước đó, không gửi trùng.`);
        continue;
      }

      let trackingTab = null;
      let courierPhone = "";
      try {
        trackingTab = await chrome.tabs.create({ url: tracking.url, active: false });
        await waitTabComplete(trackingTab.id, 20000);
        courierPhone = await getCourierPhone(trackingTab.id, 15000);
      } catch (e) {
        blog(`Undelivered follow-up "${conv.name}": lỗi mở/đọc vận đơn: ${e.message}`);
      } finally {
        if (trackingTab?.id != null) {
          try { await chrome.tabs.remove(trackingTab.id); } catch (_) {}
        }
      }

      if (!courierPhone) {
        blog(`Undelivered follow-up "${conv.name}": không tìm được số bưu tá; chưa gửi tin và sẽ thử lại ở lượt quét sau.`);
        continue;
      }

      const customerMessage = `Dạ em gửi mình số điện thoại bạn bưu tá đang giao hàng cho mình ạ: ${courierPhone}. Chị kiểm tra giúp em xem có cuộc gọi nhỡ nào không, hoặc chị gọi lại cho bạn bưu tá để nhận hàng giúp em nhé ạ. 💖`;
      const sendResult = await sendCourierPhoneMessage(tab.id, customerMessage);
      if (sendResult?.ok) {
        followupSent[followupKey] = Date.now();
        await chrome.storage.local.set({ trackingFollowupSent: followupSent });
        blog(`Undelivered follow-up "${conv.name}": đã phát tin nhắn số bưu tá ${courierPhone}; ô trả lời ${sendResult.cleared ? "đã được xóa" : "chưa xác nhận xóa"}.`);
      } else {
        blog(`Undelivered follow-up "${conv.name}": gửi tin nhắn thất bại (${sendResult?.reason || "không rõ lỗi"}); chưa đánh dấu hoàn tất.`);
      }
      continue;
    }

    // 4) Duyệt tin SHOP từ MỚI NHẤT -> CŨ NHẤT.
    // Gặp tracking trước template => đơn đã xử lý, bỏ qua.
    // Gặp template trước tracking => đây là template mới cần notify.
    // Tin khách và tin shop thông thường không làm thay đổi quyết định.
    let latestOrderSignal = "";
    for (let i = recentMessages.length - 1; i >= 0; i--) {
      const message = recentMessages[i];
      if (message?.role !== "shop") continue;

      const messageText = String(message.text || "");
      const normalizedMessage = normalizeTrackingText(messageText);
      const hasTrackingLink = /https?:\/\/(?:www\.)?nhanh\.vn\/tracking(?:[/?#]|$)/i.test(messageText);
      // Tin shop có một trong các cụm hậu xử lý này thì dừng quét hội thoại:
      // không Telegram notify và không tự lên đơn. Vòng lặp đang duyệt từ mới nhất xuống cũ nhất.
      const isTracking = normalizedMessage.includes("theo doi van chuyen")
        || normalizedMessage.includes("ma don hang")
        || normalizedMessage.includes("thong bao tu bep")
        || normalizedMessage.includes("tran trong")
        || /\btracking\b/i.test(messageText)
        || hasTrackingLink;

      if (isTracking) {
        latestOrderSignal = "tracking";
        blog("Quét: " + conv.name + " - gặp tin tracking mới nhất trước template; bỏ qua notify và tự lên đơn.");
        break;
      }

      const isOrderTemplate = isOrderTemplateMessage(messageText);

      if (isOrderTemplate) {
        latestOrderSignal = "template";
        blog("Quét: " + conv.name + " - gặp template lên đơn trước tin tracking cũ; tiếp tục notify.");
        break;
      }
    }

    blog(`[SCAN DEBUG] "${conv.name}" quyết định latestOrderSignal=${latestOrderSignal || "none"}.`);
    if (latestOrderSignal === "tracking") {
      blog(`[SCAN DEBUG] "${conv.name}" => SKIP_NOTIFY_AND_AUTO_ORDER (tracking/order-id đã tồn tại).`);
      continue;
    }

    // 5) Lấy template SHOP trong N tin gần nhất. Chỉ lấy khi template là tín hiệu mới nhất.
    // Parse chính xác raw text của template đã được xác định trong cùng lượt đọc.
    // Không gọi extractor cũ lần hai vì có thể trả về nội dung khác/thiếu tin.
    const orderTemplateMessage = latestOrderSignal === "template"
      ? recentMessages.slice().reverse().find((m) =>
          m?.role === "shop" && isOrderTemplateMessage(m.text || "")
        )
      : null;
    const orderText = String(orderTemplateMessage?.text || "");
    if (!orderText) {
      blog(`[SCAN DEBUG] "${conv.name}" orderText rỗng; chuyển sang kiểm tra fallback contact.`);
      // Nếu 3 tin gần nhất chưa có template chốt đơn và cũng chưa có tracking,
      // vẫn báo Telegram khi khách đã gửi SĐT + địa chỉ để không bỏ sót lead.
      const contact = findCustomerContactMessage(recentMessages);
      if (!contact) {
        blog(`Quét: "${conv.name}" - chưa có template chốt đơn hoặc tin khách đủ SĐT + địa chỉ (hoặc đã có tracking).`);
        continue;
      }

      blog(`[SCAN DEBUG] "${conv.name}" FALLBACK_NOTIFY phone=${contact.phone}; text="${String(contact.text || "").replace(/\s+/g, " ").slice(0, 220)}"`);
      const fallbackKey = "contact:" + contact.phone;
      if (notified[fallbackKey]) {
        blog(`Quét: "${conv.name}" - cảnh báo khách ${contact.phone} đã gửi trước đó, bỏ qua.`);
        continue;
      }
      const fallbackText = [
        "⚠️ <b>KHÁCH ĐÃ GỬI SĐT + ĐỊA CHỈ, CHƯA THẤY TEMPLATE CHỐT ĐƠN</b>",
        `💬 Hội thoại: ${escapeHtml(conv.name)}`,
        contact.sender ? `👤 Người gửi: ${escapeHtml(contact.sender)}` : "",
        `📞 Số điện thoại: ${escapeHtml(contact.phone)}`,
        "",
        "📋 <b>Tin nhắn khách gửi:</b>",
        `<pre>${escapeHtml(contact.text)}</pre>`,
        "",
        "ℹ️ Có thể AI chưa kịp tạo đơn hoặc chốt đơn tự động bị lỗi. Vui lòng kiểm tra hội thoại."
      ].filter(Boolean).join("\n");
      const fallbackUrl = v2ConversationUrl === "__V2_NO_CID__" ? "" : (v2ConversationUrl || `https://vpage.nhanh.vn/app/conversation?customerName=${encodeURIComponent(contact.phone)}`);
      const fallbackButtons = [];
      // V2 phải gửi CID qua Worker; chỉ V1 mới dùng SĐT.
      const fallbackCid = String(v2ConversationUrl || "").match(/[?&]cid=(\d+_\d+)/)?.[1] || "";
      const fallbackIsV2 = v2ConversationUrl === "__V2_NO_CID__" || !!fallbackCid;
      if (cfg.workerUrl && fallbackCid) {
        fallbackButtons.push([{ text: "🧾 Lên đơn", callback_data: `fillcid:${fallbackCid}` }]);
      } else if (cfg.workerUrl && !fallbackIsV2 && contact.phone) {
        fallbackButtons.push([{ text: "🧾 Lên đơn", callback_data: `fill:${contact.phone}` }]);
      } else if (fallbackIsV2) {
        blog(`Fallback: ẩn nút Lên đơn vì hội thoại V2 không có CID hợp lệ cho "${conv.name}".`);
      }
      if (fallbackUrl) fallbackButtons.push([{ text: "💬 Mở hội thoại", url: fallbackUrl }]);
      await processScanNotification({
        kind: "fallback",
        key: fallbackKey,
        text: fallbackText,
        markup: { inline_keyboard: fallbackButtons },
        phone: contact.phone,
        conversationName: conv.name
      }, cfg, notified);
      blog(`Quét: "${conv.name}" - đã xử lý xong cảnh báo dự phòng; mới chuyển sang box tiếp theo.`);
      continue;
    }

    // 4) Bỏ qua tin xác nhận đã có dấu hiệu đơn được tạo/xử lý trước đó.
    // Tin CSKH tự động kiểu "Em gửi đơn cho mình ạ" có thể còn nằm trong hội thoại
    // chưa đọc dù đơn đã được tạo; nếu có "Theo dõi vận chuyển" hoặc link tracking
    // thì không gửi Telegram và tuyệt đối không kích hoạt luồng tạo đơn lần nữa.
    const normalizedOrderText = normalizeTrackingText(orderText);
    const hasTrackingLink = /https?:\/\/(?:www\.)?nhanh\.vn\/tracking(?:[/?#]|$)/i.test(orderText);
    if (normalizedOrderText.includes("theo doi van chuyen") || hasTrackingLink) {
      blog(`Quét: "${conv.name}" - bỏ qua template vì đã có dấu hiệu tracking/đơn đã xử lý; không gửi Telegram, không lên đơn lại.`);
      continue;
    }

    // Parse thông tin đơn để định dạng nội dung Telegram.
    const parsed = parseOrderConfirmation(orderText);

    // V2 lấy CID composite từ URL hội thoại đang mở; SĐT chỉ là dữ liệu giao hàng.
    // V1 tiếp tục dùng đường dẫn tìm theo SĐT để giữ tương thích.
    const phone = parsed && parsed.phone ? parsed.phone : "";
    const cidMatch = String(v2ConversationUrl || "").match(/[?&]cid=(\d+_\d+)/);
    const conversationCid = cidMatch ? cidMatch[1] : "";
    const isV2Conversation = v2ConversationUrl === "__V2_NO_CID__" || !!cidMatch;
    const orderUrl = v2ConversationUrl === "__V2_NO_CID__" ? "" : (v2ConversationUrl || (phone
      ? `https://vpage.nhanh.vn/app/conversation?customerName=${encodeURIComponent(phone)}`
      : ""));

    // Gửi ĐẦY ĐỦ: trường đã parse + nguyên văn khối đơn + link lên đơn.
    const text = formatOrderForTelegram(parsed, conv.name, orderText, orderUrl);

    // V2 truyền CID composite qua Worker; V1 tiếp tục dùng SĐT.
    const buttons = [];
    if (cfg.workerUrl && conversationCid) {
      buttons.push([{ text: "🧾 Lên đơn", callback_data: `fillcid:${conversationCid}` }]);
    } else if (cfg.workerUrl && !isV2Conversation && phone) {
      buttons.push([{ text: "🧾 Lên đơn", callback_data: `fill:${phone}` }]);
    } else {
      blog(`Nút Lên đơn bị ẩn: V2=${isV2Conversation}; CID=${conversationCid || "(trống)"}; phone=${phone || "(trống)"}; workerUrl=${cfg.workerUrl ? "có" : "chưa cấu hình"}.`);
    }
    if (orderUrl) buttons.push([{ text: "💬 Mở hội thoại", url: orderUrl }]);
    const markup = buttons.length ? { inline_keyboard: buttons } : undefined;

    await processScanNotification({
      kind: "order",
      key: "order:" + (conv.id || conv.name || phone || Date.now()),
      fingerprintKey: buildOrderFingerprint(parsed),
      // ID của đúng bubble template đang được xử lý: phân biệt hai lần đặt cùng một đơn hàng.
      templateMessageId: orderTemplateMessage?.messageId || "",
      text,
      markup,
      phone,
      cid: conversationCid,
      legacyPhone: !isV2Conversation ? phone : "",
      conversationName: conv.name
    }, cfg, notified);
    blog(`Quét: "${conv.name}" - đã xử lý xong box (Telegram và luồng tự lên đơn nếu bật); mới chuyển sang box tiếp theo.`);
  }

  // Mỗi box đã được xử lý trọn vẹn bên trong vòng lặp trước khi sang box tiếp theo.
  blog(`Tuần tự: hoàn tất lượt quét ${scanned}/${conversations.length} box; không xử lý song song.`);
  await chrome.storage.local.set({ tgNotified: notified });
  if (incremental) {
    // Lưu thời điểm bắt đầu lượt quét sau khi đã xử lý xong toàn bộ box.
    // Lượt sau dùng cửa sổ đệm 2 phút để bắt các hoạt động sát ranh giới.
    await chrome.storage.local.set({ scanActivityCheckpoint: scanStartedAt });
    blog(`Incremental scan: cập nhật checkpoint ${new Date(scanStartedAt).toLocaleString("vi-VN")} sau khi hoàn tất.`);
  }
  blog(`Quét xong: duyệt tuần tự ${scanned}/${conversations.length} box (${scanMode === "recent5" ? (incremental ? "incremental" : `${recentCount} box gần nhất`) : "chưa đọc"}).`);
}

function escapeHtml(s) {
  return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/* ============== POLL LỆNH LÊN ĐƠN TỰ ĐỘNG (Cloudflare Worker) ============== */

// Chờ 1 tab load xong (status === "complete").
function waitTabComplete(tabId, timeout = 20000) {
  return new Promise((resolve) => {
    const done = () => { chrome.tabs.onUpdated.removeListener(listener); clearTimeout(timer); resolve(true); };
    const listener = (id, info) => { if (id === tabId && info.status === "complete") done(); };
    const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); resolve(false); }, timeout);
    chrome.tabs.onUpdated.addListener(listener);
    // Phòng trường hợp đã complete sẵn.
    chrome.tabs.get(tabId, (t) => { if (t && t.status === "complete") done(); });
  });
}

// Click vào box hội thoại ĐẦU TIÊN (.item) trong danh sách bên trái của vpage.
// Sau khi điều hướng với ?customerName=<SĐT>, danh sách được lọc theo SĐT nên// box đầu tiên chính là hội thoại của khách cần lên đơn. Trước khi click, kiểm
// tra text của item có chứa SĐT để tránh click nhầm khi danh sách chưa filter.
// Chờ box xuất hiện tối đa `timeout` ms. Trả tên hội thoại đã click hoặc "" nếu thất bại.
async function openFirstConversation(tabId, phone = "", timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        func: function () {
          // Conversation ID nằm trong class customer-<digits> của thẻ B.
          // Không phụ thuộc class .item/.name vì DOM VPage có thể thay đổi.
          const candidates = Array.from(document.querySelectorAll("b[class]"))
            .filter((el) => el.offsetParent !== null)
            .map((el) => {
              const match = String(el.className || "").match(/(?:^|\s)customer-(\d+)(?:\s|$)/);
              return match ? { el, conversationId: match[1] } : null;
            })
            .filter(Boolean);

          if (!candidates.length) return { ok: false, count: 0 };

          // Có thể cùng một hội thoại xuất hiện nhiều node B; chỉ xử lý ID đầu tiên.
          const selected = candidates[0];
          const name = (selected.el.innerText || "").trim();
          const fanpageId = "1688816194510454";
          const conversationId = selected.conversationId;
          const channel = 1;

          // Theo HTML đã xác nhận: thẻ B nằm bên trong div.info.
          const clickTarget = selected.el.closest(".info") || selected.el;
          clickTarget.scrollIntoView({ block: "center" });
          clickTarget.click();

          return {
            ok: true,
            count: candidates.length,
            name,
            conversationId,
            fanpageId,
            channel
          };
        },
        args: []
      });

      const r = results && results[0] && results[0].result;
      if (r && r.ok) {
        blog(`AutoFill: đã chọn hội thoại "${r.name}" (tìm thấy ${r.count} node); conversationId="${r.conversationId}", fanpageId="${r.fanpageId}", channel=${r.channel}.`);
        return {
          name: r.name || "(không tên)",
          conversationId: r.conversationId,
          fanpageId: r.fanpageId,
          channel: r.channel
        };
      }
    } catch (e) {
      blog("openFirstConversation lỗi:", e.message);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return "";
}

// Chuyển hội thoại vừa xử lý về Unread bằng đúng một request POST, không retry.
async function markConversationUnread(tabId, conversation) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: "MAIN",
      func: async function (ctx) {
        // JWT nằm trong object Local Storage trên origin VPage.
        let jwt = "";
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          try {
            const value = JSON.parse(localStorage.getItem(key));
            if (value && typeof value.jwt === "string" && value.jwt) {
              jwt = value.jwt;
              break;
            }
          } catch (_) {}
        }
        if (!jwt) return { ok: false, reason: "jwt-not-found" };

        // V2: dùng cùng hai avatar như bước lấy CID, tuyệt đối không dùng ID hardcode.
        const customerAvatar = document.querySelector(
          "img.rounded-circle.cursor-pointer.object-fit-cover.me-2.flex-shrink-0"
        );
        const pageAvatar = document.querySelector(
          "img.page-reply-avatar.rounded-circle.border-0.bg-transparent"
        );

        let psid = "";
        try {
          const src = customerAvatar?.getAttribute("src") || "";
          psid = new URL(src, location.href).searchParams.get("psid") || "";
        } catch (_) {}

        const pageSrc = pageAvatar?.getAttribute("src") || "";
        const avatarFanpageId = pageSrc.match(/graph\.facebook\.com\/(\d+)\/picture(?:\?|$)/i)?.[1] || "";

        // Tương thích V1: nếu không có cấu trúc avatar V2 thì dùng ID đã nhận diện trước đó.
        const fanpageId = /^\d+$/.test(avatarFanpageId)
          ? avatarFanpageId
          : String(ctx?.fanpageId || "");
        const conversationId = /^\d+$/.test(psid)
          ? psid
          : String(ctx?.conversationId || "");

        if (!/^\d+$/.test(fanpageId) || !/^\d+$/.test(conversationId)) {
          return {
            ok: false,
            reason: "invalid-avatar-or-conversation-id",
            fanpageId: fanpageId || "",
            psid: psid || "",
            conversationId: conversationId || ""
          };
        }

        const apiId = fanpageId + "_" + conversationId;
        const body = new URLSearchParams({
          id: apiId,
          status: "1",
          fanpageId,
          channel: String(ctx?.channel || 1)
        });

        // Chỉ gửi MỘT lần. Không tự retry để tránh submit trùng.
        const response = await fetch("https://vpage.nhanh.vn/chat/updateviewconversation", {
          method: "POST",
          credentials: "include",
          headers: {
            "Accept": "application/json, text/plain, */*",
            "Authorization": "Bearer " + jwt,
            "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8"
          },
          body: body.toString()
        });

        const responseText = await response.text();
        let responseBody = responseText;
        try { responseBody = JSON.parse(responseText); } catch (_) {}

        return {
          ok: response.ok,
          httpStatus: response.status,
          apiId,
          fanpageId,
          conversationId,
          source: /^\d+$/.test(psid) && /^\d+$/.test(avatarFanpageId) ? "avatar" : "legacy-context",
          response: responseBody
        };
      },
      args: [conversation || {}]
    });

    const result = results?.[0]?.result || { ok: false, reason: "no-script-result" };
    if (result.ok) {
      blog(`Unread: đã gửi đúng 1 request cho "${conversation?.name || ""}", id="${result.apiId}", source=${result.source}, HTTP ${result.httpStatus}, response=${JSON.stringify(result.response)}.`);
    } else {
      blog("Unread: request duy nhất không thành công:", JSON.stringify(result));
    }
    return result;
  } catch (e) {
    blog("Unread: lỗi gửi request Unread:", e.message);
    return { ok: false, reason: e.message };
  }
}

// Lấy mã đơn vừa tạo từ app-crm-lastest-orders trong iframe tạo đơn.
async function getLatestCreatedOrderId(tabId, timeout = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    for (const frameId of await getFrameIds(tabId)) {
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [frameId] },
          func: function () {
            const roots = Array.from(document.querySelectorAll(
              "app-crmadd-v2 app-crm-lastest-orders, app-crm-lastest-orders"
            ));
            for (let i = roots.length - 1; i >= 0; i--) {
              const root = roots[i];
              const contents = Array.from(root.querySelectorAll(".content"));
              for (let j = contents.length - 1; j >= 0; j--) {
                const orderLine = Array.from(contents[j].querySelectorAll("p"))
                  .find((p) => /^\s*Đơn hàng\s*:/i.test(p.innerText || p.textContent || ""));
                if (!orderLine) continue;
                const raw = orderLine.querySelector("strong")?.textContent
                  || orderLine.innerText || orderLine.textContent || "";
                const match = String(raw).match(/\b\d{6,}\b/);
                if (match) return match[0];
              }
            }
            return "";
          }
        });
        const id = String(results?.[0]?.result || "").trim();
        if (/^\d{6,}$/.test(id)) {
          blog("Tracking tự động: lấy được mã đơn mới tạo: " + id);
          return id;
        }
      } catch (e) {
        blog("Tracking tự động: chưa đọc được mã đơn ở frame " + frameId + ": " + e.message);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return "";
}

// Mở trang chi tiết đơn và lấy URL lịch trình vận chuyển tương ứng đúng mã đơn.
async function getOrderTrackingUrl(orderId, timeout = 20000) {
  const detailUrl = "https://nhanh.vn/order/manage/detail?businessId=147168&id="
    + encodeURIComponent(orderId) + "&tab=info";
  let detailTab = null;
  try {
    detailTab = await chrome.tabs.create({ url: detailUrl, active: false });
    await waitTabComplete(detailTab.id, 20000);
    const started = Date.now();
    while (Date.now() - started < timeout) {
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId: detailTab.id, frameIds: [0] },
          func: function (expectedId) {
            const links = Array.from(document.querySelectorAll('a[href*="/tracking"]'));
            for (const link of links) {
              try {
                const url = new URL(link.getAttribute("href") || link.href, location.origin);
                if (url.pathname !== "/tracking") continue;
                if (url.searchParams.get("businessId") !== "147168") continue;
                if (url.searchParams.get("id") !== String(expectedId)) continue;
                if (!url.searchParams.get("key")) continue;
                return url.href;
              } catch (_) {}
            }
            return "";
          },
          args: [orderId]
        });
        const url = String(results?.[0]?.result || "").trim();
        if (url) return url;
      } catch (e) {
        blog("Tracking tự động: chưa đọc được link ở trang chi tiết: " + e.message);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return "";
  } finally {
    if (detailTab?.id != null) {
      try { await chrome.tabs.remove(detailTab.id); } catch (_) {}
    }
  }
}

// Chỉ gọi sau khi auto-save xác nhận thành công. Không gửi link nếu thiếu mã đơn/link.
async function sendAutoOrderTrackingLink(conversationTabId) {
  const orderId = await getLatestCreatedOrderId(conversationTabId, 20000);
  if (!orderId) {
    blog("Tracking tự động: không tìm thấy mã đơn trong app-crm-lastest-orders; không gửi tin.");
    return { ok: false, reason: "missing-order-id" };
  }

  const trackingUrl = await getOrderTrackingUrl(orderId, 20000);
  if (!trackingUrl) {
    blog("Tracking tự động: không lấy được link lịch trình cho đơn " + orderId + "; không gửi tin.");
    return { ok: false, reason: "missing-tracking-url", orderId };
  }

  const message = "Theo dõi vận chuyển:\nLink Lịch trình\n" + trackingUrl;
  const result = await sendCourierPhoneMessage(conversationTabId, message);
  if (result?.ok) {
    blog("Tracking tự động: đã gửi link lịch trình đơn " + orderId + " vào hội thoại VPage.");
    return { ok: true, orderId, trackingUrl };
  }
  blog("Tracking tự động: gửi link đơn " + orderId + " thất bại: " + (result?.reason || "không rõ lỗi"));
  return { ok: false, reason: result?.reason || "send-failed", orderId, trackingUrl };
}

// Cleanup tab đơn: cập nhật Unread chỉ là best-effort và không được phép giữ tab mở vô thời hạn.
async function closeOrderProcessingTab(tabId, conversation, label, result) {
  if (tabId == null) return;
  let timeoutId = null;
  try {
    await Promise.race([
      markConversationUnread(tabId, conversation),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("timeout sau 5 giây")), 5000);
      })
    ]);
  } catch (e) {
    blog(`${label}: cập nhật Unread thất bại/bị timeout trước khi đóng tab #${tabId}: ${e?.message || e}`);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
  try {
    await chrome.tabs.remove(tabId);
    blog(`${label}: đã đóng tab xử lý #${tabId} (submitted=${result?.submitted}; đóng bất kể kết quả).`);
  } catch (e) {
    if (!/No tab with id/i.test(e?.message || "")) blog(`${label}: không đóng được tab #${tabId}: ${e?.message || e}`);
    else blog(`${label}: tab #${tabId} đã được đóng trước đó.`);
  }
}
// Mở thẳng hội thoại V2 bằng CID composite rồi chạy đúng luồng AutoFill hiện tại.
async function fillOrderByCID(cid) {
  const compositeCid = String(cid || "").trim();
  if (!/^\d+_\d+$/.test(compositeCid)) {
    throw new Error("CID composite không hợp lệ; yêu cầu dạng fanpageId_conversationId.");
  }
  const [fanpageId, conversationId] = compositeCid.split("_");
  const targetUrl = `https://vpage.nhanh.vn/conversation?cid=${encodeURIComponent(compositeCid)}`;
  const cfg = await chrome.storage.local.get({
    orderTabMode: "default",
    autoSendTrackingLink: false
  });
  const mode = ["background", "switch"].includes(cfg.orderTabMode) ? cfg.orderTabMode : "default";
  const activateImmediately = mode === "default";
  blog(`AutoFill CID: orderTabMode=${mode}; mở hội thoại CID ${compositeCid}.`);
  const tab = await chrome.tabs.create({ url: targetUrl, active: activateImmediately });
  const conversation = { name: compositeCid, conversationId, fanpageId, channel: 1 };
  let res;
  try {
    await waitTabComplete(tab.id, 20000);
    if (mode === "switch") {
      await chrome.tabs.update(tab.id, { active: true });
      blog(`AutoFill CID: tab đơn #${tab.id} đã tải xong; chuyển focus sang Nhanh.vn.`);
    }
    await new Promise((r) => setTimeout(r, 4000));
    // Xác nhận URL vẫn đang ở đúng CID trước khi chạy AutoFill.
    const currentTab = await chrome.tabs.get(tab.id);
    const currentUrl = String(currentTab?.url || "");
    const currentCid = currentUrl.match(/[?&]cid=(\d+_\d+)/)?.[1] || "";
    if (currentCid !== compositeCid) {
      throw new Error(`VPage không mở đúng CID. Yêu cầu=${compositeCid}; thực tế=${currentCid || "(trống)"}.`);
    }

    blog(`AutoFill CID: bắt đầu runFill cho tab #${tab.id}, CID ${compositeCid}.`);
    res = await runFill(tab.id, { mode: "webhook" });
    blog(`AutoFill CID: runFill xong -> ${JSON.stringify(res).slice(0, 500)}`);

    if (res?.submitted === true && cfg.autoSendTrackingLink === true) {
      try {
        blog("Tracking tự động: đơn đã lưu; bắt đầu lấy link lịch trình và gửi vào hội thoại.");
        const trackingResult = await sendAutoOrderTrackingLink(tab.id);
        res.trackingLinkSent = !!trackingResult?.ok;
        if (!trackingResult?.ok) res.trackingLinkError = trackingResult?.reason || "tracking-link-failed";
      } catch (e) {
        res.trackingLinkSent = false;
        res.trackingLinkError = e?.message || String(e);
        blog("Tracking tự động: lỗi ngoài dự kiến: " + res.trackingLinkError);
      }
    } else if (res?.submitted === true) {
      blog("Tracking tự động: đang tắt trong Cấu hình; bỏ qua gửi link.");
    }
    return res;
  } finally {
    await closeOrderProcessingTab(tab.id, conversation, "AutoFill CID", res);
  }
}

// Mở/điều hướng tab V1 tới hội thoại theo SĐT rồi chạy lên đơn (runFill).
async function fillOrderByPhone(phone) {
  const targetUrl = `https://vpage.nhanh.vn/app/conversation?customerName=${encodeURIComponent(phone)}`;
  // Luôn dùng tab riêng; chế độ background không lấy focus khỏi tab người dùng.
  const cfg = await chrome.storage.local.get({
    orderTabMode: "default",
    autoSendTrackingLink: false
  });
  const mode = ["background", "switch"].includes(cfg.orderTabMode) ? cfg.orderTabMode : "default";
  // Default: hành vi cũ (mở tab mới và chuyển focus ngay).
  // Background: tạo tab không active để người dùng tiếp tục tab đang làm.
  // Switch: cho tab đơn tải trước, sau đó mới chuyển focus sang Nhanh.vn.
  const activateImmediately = mode === "default";
  blog(`AutoFill: orderTabMode=${mode}; tạo tab đơn mới.`);
  const tab = await chrome.tabs.create({ url: targetUrl, active: activateImmediately });
  let res;
  let conversation = null;
  try {
    await waitTabComplete(tab.id, 20000);
    if (mode === "switch") {
      await chrome.tabs.update(tab.id, { active: true });
      blog(`AutoFill: tab đơn #${tab.id} đã tải xong; chuyển focus sang Nhanh.vn.`);
    }
    await new Promise((r) => setTimeout(r, 4000));

    conversation = await openFirstConversation(tab.id, phone);
    if (!conversation) throw new Error(`Không tìm thấy box hội thoại nào cho SĐT ${phone}.`);
    await new Promise((r) => setTimeout(r, 3000));

    blog(`AutoFill webhook: bắt đầu runFill cho tab mới #${tab.id} (SĐT ${phone}).`);
    res = await runFill(tab.id, { mode: "webhook" });
    blog(`AutoFill webhook: runFill xong -> ${JSON.stringify(res).slice(0, 500)}`);

    // Chỉ gửi link tracking khi đơn đã được tự động lưu thành công và người dùng bật cấu hình.
    if (res?.submitted === true && cfg.autoSendTrackingLink === true) {
      try {
        blog("Tracking tự động: đơn đã lưu; bắt đầu lấy link lịch trình và gửi vào hội thoại.");
        const trackingResult = await sendAutoOrderTrackingLink(tab.id);
        res.trackingLinkSent = !!trackingResult?.ok;        if (!trackingResult?.ok) res.trackingLinkError = trackingResult?.reason || "tracking-link-failed";
      } catch (e) {
        res.trackingLinkSent = false;
        res.trackingLinkError = e?.message || String(e);
        blog("Tracking tự động: lỗi ngoài dự kiến: " + res.trackingLinkError);
      }
    } else if (res?.submitted === true) {
      blog("Tracking tự động: đang tắt trong Cấu hình; bỏ qua gửi link.");
    }
    return res;
  } finally {
    await closeOrderProcessingTab(tab.id, conversation, "AutoFill webhook", res);
  }
}

/* ============== PUSH LỆNH QUA WEBSOCKET ============== */
let _commandSocket = null;
let _socketReconnectTimer = null;
let _socketHeartbeat = null;
let _processingCommands = new Set();
function connectCommandSocket() {
  if (_commandSocket && (_commandSocket.readyState === WebSocket.OPEN || _commandSocket.readyState === WebSocket.CONNECTING)) return;
  chrome.storage.local.get({ workerUrl: "", pullSecret: "" }, (cfg) => {
    // Luôn giữ kênh điều khiển mở kể cả khi đã tắt nhận lệnh lên đơn,
    // để điện thoại có thể bật lại bằng /orders_on.
    if (!cfg.workerUrl || !cfg.pullSecret) return;
    try {
      const base = cfg.workerUrl.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:").replace(/\/+$/, "");
      const ws = new WebSocket(base + "/ws?secret=" + encodeURIComponent(cfg.pullSecret));
      _commandSocket = ws;
      ws.onopen = () => {
        blog("Push: WebSocket đã kết nối; không polling KV.");
        if (_socketHeartbeat) clearInterval(_socketHeartbeat);
        _socketHeartbeat = setInterval(() => { if (ws.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify({ type: "ping" })); } catch (_) {} } }, 20000);
      };
      ws.onmessage = (event) => { let msg; try { msg = JSON.parse(event.data); } catch (e) { blog("Push: nhận WebSocket payload không phải JSON:", e.message); return; } if (msg.type === "command" && msg.command) { blog(`Push: WebSocket nhận command id=${msg.command.id || "(no-id)"}, type=${msg.command.type || "(no-type)"}, cid=${msg.command.cid || ""}, phone=${msg.command.phone || ""}.`); processPushedCommand(msg.command); } else if (msg.type !== "pong") { blog("Push: WebSocket nhận message không hỗ trợ:", msg.type || "(no-type)"); } };
      ws.onerror = () => blog("Push: WebSocket gặp lỗi.");
      ws.onclose = () => { if (_commandSocket === ws) _commandSocket = null; if (_socketHeartbeat) clearInterval(_socketHeartbeat); _socketHeartbeat = null; if (_socketReconnectTimer) clearTimeout(_socketReconnectTimer); _socketReconnectTimer = setTimeout(connectCommandSocket, 5000); blog("Push: WebSocket đóng; sẽ kết nối lại sau 5 giây."); };
    } catch (e) { blog("Push: lỗi tạo WebSocket:", e.message); _socketReconnectTimer = setTimeout(connectCommandSocket, 10000); }
  });
}
async function processPushedCommand(cmd) {
  if (!cmd || !cmd.id || !cmd.type || _processingCommands.has(cmd.id)) return;
  _processingCommands.add(cmd.id);
  try {
    const state = await chrome.storage.local.get({ completedCommandIds: [] });
    const completed = Array.isArray(state.completedCommandIds) ? state.completedCommandIds : [];
    if (completed.includes(cmd.id)) { await ackPushedCommand(cmd.id); return; }

    if (cmd.type === "status") {
      const cfg = await chrome.storage.local.get({
        tgEnabled: false, autoFillEnabled: false, autoOrderOnNotify: false,
        autoSubmitOrder: false, bizAiAutoContinue: false, workerUrl: "", pullSecret: ""
      });
      await reportRemoteStatus(cmd.chatId, cfg);
    } else if (cmd.type === "config") {
      const allowed = ["tgEnabled", "autoFillEnabled", "autoOrderOnNotify", "autoSubmitOrder", "bizAiAutoContinue"];
      const settings = {};
      for (const key of allowed) if (typeof cmd.settings?.[key] === "boolean") settings[key] = cmd.settings[key];
      if (Object.keys(settings).length) await chrome.storage.local.set(settings);
      const cfg = await chrome.storage.local.get({
        tgEnabled: false, autoFillEnabled: false, autoOrderOnNotify: false,
        autoSubmitOrder: false, workerUrl: "", pullSecret: ""
      });
      await reportRemoteStatus(cmd.chatId, cfg, "✅ Đã áp dụng cấu hình từ Telegram.");
      blog("Push: đã cập nhật cấu hình từ Telegram:", JSON.stringify(settings));
    } else if (cmd.type === "fill") {
      const cfg = await chrome.storage.local.get({ autoFillEnabled: false });
      if (!cfg.autoFillEnabled) {
        blog(`Push: command ${cmd.id} bị từ chối vì autoFillEnabled=false; gửi hướng dẫn /orders_on.`);
        await reportRemoteStatus(cmd.chatId, null, "⛔ Chưa bật nhận lệnh lên đơn. Gửi /orders_on để bật.");
      } else {
        const cid = String(cmd.cid || "").trim();
        const phone = String(cmd.phone || "").trim();
        const useCid = /^\d+_\d+$/.test(cid);
        if (!useCid && !/^\d{6,15}$/.test(phone)) {
          throw new Error("Lệnh lên đơn thiếu CID V2 hợp lệ hoặc SĐT V1 hợp lệ.");
        }
        const targetLabel = useCid ? ("CID " + cid) : ("SĐT " + phone);
        blog(`Push: nhận lệnh ${cmd.id} cho ${targetLabel}.`);
        try {
          const result = useCid ? await fillOrderByCID(cid) : await fillOrderByPhone(phone);
          const failed = result?.ok === false || result?.filled === false || !!result?.error;
          const message = failed
            ? "⚠️ Lệnh lên đơn chưa hoàn tất (" + targetLabel + "): " + String(result?.error || result?.summary || "Không điền được form.").slice(0, 500) + " Tab xử lý đã được tự động đóng."
            : result?.submitted
              ? "✅ Đã điền và gửi đơn (" + targetLabel + ")."
              : result?.reviewRequired
                ? "📝 Đã điền form (" + targetLabel + ") nhưng CHƯA lưu. Tab xử lý đã được tự động đóng."
                : "✅ Extension đã xử lý lệnh lên đơn (" + targetLabel + "). Hãy kiểm tra tab Vpage nếu cần.";
          await reportRemoteStatus(cmd.chatId, null, message);
        } catch (e) {
          blog(`Push: lên đơn lỗi cho ${targetLabel}: ${e.message}`);
          await reportRemoteStatus(cmd.chatId, null, "❌ Lên đơn lỗi (" + targetLabel + "): " + e.message.slice(0, 500) + " Tab xử lý sẽ tự động đóng.");
        }
      }
    } else {
      blog("Push: bỏ qua loại lệnh không hỗ trợ:", cmd.type);
    }

    await chrome.storage.local.set({ completedCommandIds: [...completed.filter(id => id !== cmd.id), cmd.id].slice(-500) });
    await ackPushedCommand(cmd.id);
    blog(`Push: đã ACK lệnh ${cmd.id}.`);
  } catch (e) { blog(`Push: xử lý lệnh ${cmd.id} lỗi:`, e.message); }
  finally { _processingCommands.delete(cmd.id); }
}

async function reportRemoteStatus(chatId, cfg = null, prefix = "") {
  if (!chatId) return;
  let text = prefix ? prefix + "\n" : "";
  if (cfg) {
    text += "📊 Trạng thái extension VPage\n" +
      "🔔 Thông báo Telegram: " + (cfg.tgEnabled ? "BẬT" : "TẮT") + "\n" +
      "📥 Nhận lệnh lên đơn từ Telegram: " + (cfg.autoFillEnabled ? "BẬT" : "TẮT") + "\n" +
      "⚙️ Tự lên đơn khi gửi thông báo: " + (cfg.autoOrderOnNotify ? "BẬT" : "TẮT") + "\n" +
      "💾 Tự động bấm Lưu/gửi đơn: " + (cfg.autoSubmitOrder ? "BẬT" : "TẮT") + "\n" +
      "🤖 Tự bấm Tiếp tục Business AI: " + (cfg.bizAiAutoContinue !== false ? "BẬT" : "TẮT");
  }
  if (!text.trim()) return;
  const current = await chrome.storage.local.get({ workerUrl: "", pullSecret: "" });
  if (!current.workerUrl || !current.pullSecret) return;
  const resp = await fetch(current.workerUrl.replace(/\/+$/, "") + "/report", {
    method: "POST",
    headers: { "content-type": "application/json", "x-pull-secret": current.pullSecret },
    body: JSON.stringify({ chatId, text })
  });
  if (!resp.ok) throw new Error("Report HTTP " + resp.status);
}
async function ackPushedCommand(id) {
  const cfg = await chrome.storage.local.get({ workerUrl: "", pullSecret: "" });
  if (!cfg.workerUrl || !cfg.pullSecret) throw new Error("Thiếu Worker URL/Secret");
  const resp = await fetch(cfg.workerUrl.replace(/\/+$/, "") + "/ack", {
    method: "POST", headers: { "content-type": "application/json", "x-pull-secret": cfg.pullSecret },
    body: JSON.stringify({ id })
  });
  if (!resp.ok) throw new Error("ACK HTTP " + resp.status);
}
function disconnectCommandSocket() {
  if (_socketReconnectTimer) clearTimeout(_socketReconnectTimer);
  if (_socketHeartbeat) clearInterval(_socketHeartbeat);
  _socketHeartbeat = null;
  _socketReconnectTimer = null;
  if (_commandSocket) { _commandSocket.onclose = null; try { _commandSocket.close(); } catch (_) {} _commandSocket = null; }
}

// Khóa chống chạy chồng nhiều lượt quét nếu một lượt mất hơn chu kỳ alarm.
let _scanBusy = false;
let _scanFocusContext = null;

async function runScanCycleSafe() {
  if (_scanBusy) {
    blog("Quét bỏ qua: lượt quét trước vẫn đang chạy.");
    return;
  }
  _scanBusy = true;
  try {
    // Browser chạy tự động: Vpage được giữ focus sau khi scanner kích hoạt,
    // không cần ghi nhớ hoặc khôi phục tab ban đầu.
    _scanFocusContext = { scannerTabId: null };
    await runScanCycle();
    // Chỉ ghi nhận sau khi một lượt quét đã kết thúc bình thường.
    // Khóa riêng biệt để việc lưu thời gian không ghi đè cấu hình người dùng.
    const completedAt = Date.now();
    await chrome.storage.local.set({ lastTelegramScanAt: completedAt });
    blog("Đã cập nhật thời gian quét Telegram lần cuối:", new Date(completedAt).toLocaleString("vi-VN"));
  } catch (e) {
    blog("runScanCycle lỗi:", e?.stack || e?.message || String(e));
  } finally {
    _scanFocusContext = null;
    _scanBusy = false;
  }
}

// Đảm bảo alarm được tạo lại khi Chrome khởi động hoặc extension được cài/cập nhật.
async function ensureBackgroundAlarms() {
  const cfg = await chrome.storage.local.get({ scanIntervalMinutes: 3 });
  const minutes = Math.max(1, Math.min(1440, Number.parseInt(cfg.scanIntervalMinutes, 10) || 3));
  const scan = await chrome.alarms.get("ds-scan");
  if (!scan || scan.periodInMinutes !== minutes) {
    await chrome.alarms.clear("ds-scan");
    await chrome.alarms.create("ds-scan", { periodInMinutes: minutes });
    blog(`Đã cấu hình alarm ds-scan mỗi ${minutes} phút.`);
  } else {
    blog(`Alarm ds-scan đang hoạt động, chu kỳ ${scan.periodInMinutes} phút.`);
  }
  await chrome.alarms.clear("ds-pull"); // Ngừng polling KV cũ.
  connectCommandSocket();
}
ensureBackgroundAlarms().catch((e) => blog("Không khởi tạo được alarm:", e.message));
chrome.runtime.onStartup.addListener(() => {
  ensureBackgroundAlarms().catch((e) => blog("onStartup tạo alarm lỗi:", e.message));
  connectCommandSocket();
});
chrome.runtime.onInstalled.addListener(() => {
  ensureBackgroundAlarms().catch((e) => blog("onInstalled tạo alarm lỗi:", e.message));
  connectCommandSocket();
});
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.scanIntervalMinutes) ensureBackgroundAlarms().catch((e) => blog("Cập nhật chu kỳ quét lỗi:", e.message));
  if (changes.workerUrl || changes.pullSecret || changes.autoFillEnabled) { disconnectCommandSocket(); connectCommandSocket(); }
});
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "ds-scan") runScanCycleSafe();

});

// Handler test Telegram từ Options.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "GEMINI_ADDRESS_RESOLVE") {
    resolveAddressWithGemini(msg.address, msg.addressRegion, msg.addressRegion2)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg?.type === "GEMINI_ADDRESS_TEST") {
    chrome.storage.local.get({
      geminiConversationUrl: "https://gemini.google.com/app/b2af4712d4092d07"
    }, cfg => {
      testAddressWithGemini(msg.address, cfg.geminiConversationUrl)
        .then(result => sendResponse(result))
        .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    });
    return true;
  }
  if (msg?.type === "ADDRESS_WEB_SEARCH_TEST") {
    testAddressWithDeepSeekWebSearch(msg.apiToken, msg.address)
      .then((result) => sendResponse({ ok: true, data: result.data, usage: result.usage, model: result.model }))
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }
  if (msg?.type === "TG_TEST") {
    tgSend(msg.token, msg.chatId, "✅ Test từ extension Bếp Cô Như. Kết nối Telegram OK!")
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
});