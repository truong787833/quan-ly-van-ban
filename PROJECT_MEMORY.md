# PROJECT_MEMORY.md — Quản Lý Văn Bản

## 1. Mục tiêu dự án & Kiến trúc
- **Tên ứng dụng**: Quản Lý Văn Bản
- **Loại hình**: Ứng dụng web cá nhân chạy độc lập trong **1 file HTML duy nhất** (`quan-ly-van-ban.html`: HTML + CSS + JavaScript), không cần backend, không cần server, mở trực tiếp trên trình duyệt máy tính và điện thoại.
- **Ngôn ngữ giao diện**: 100% Tiếng Việt.
- **Quy trình cốt lõi**: Chọn nơi lưu -> Tải văn bản lên -> Tìm kiếm -> Xem trước để xác nhận -> Mở file gốc (không có tính năng tải xuống).
- **Công nghệ & Thư viện CDN**:
  - File System Access API (`showDirectoryPicker`) lưu trực tiếp vào thư mục người dùng chọn theo cây 3 cấp: `Danh mục / Tháng MM-YYYY / Thư mục nội dung / file`.
  - File mục lục `_quan_ly_van_ban_index.json` lưu ngay trong thư mục gốc đã chọn.
  - `pdf.js` (trích xuất chữ + render từng trang PDF đúng hướng dọc/ngang).
  - `docx-preview` + `mammoth` (xem trước .docx trung thực + trích xuất chữ).
  - `SheetJS (xlsx)` (đọc/xem trước Excel + xuất báo cáo Excel).
  - `JSZip` (đọc danh sách file trong .zip).
  - `SafeStorage` wrapper + in-memory fallback + Watchdog chống kẹt màn che.

## 2. Nhật ký câu lệnh & Quyết định của người dùng
- **Nâng cấp Xem trước Word (.docx/.doc) (30/11/2026)**:
  - Chỉ chỉnh sửa phần Xem trước: nâng cấp `docx-preview@0.3.3` với `breakPages: true, renderHeaders: true, renderFooters: true, renderFootnotes: true, renderEndnotes: true, ignoreWidth: false, ignoreHeight: false, ignoreFonts: false`.
  - Đọc trực tiếp `w:sectPr -> w:pgSz` trong `word/document.xml` để hiển thị nhãn khổ giấy & hướng giấy (`Khổ giấy: A4 dọc (portrait)` / `A4 ngang (landscape)` / `Hỗn hợp`).
  - Thêm 2 chế độ xem: `"Vừa chiều ngang"` (tự co tỉ lệ trang A4 dọc/ngang vừa khung xem trước, không bị cắt mép phải) và `"Kích thước thật 100%"`.
  - File `.doc` cũ hiển thị trong khung trang A4 trắng nền xám với căn lề, Times New Roman và dòng thông báo rõ ràng.
  - Bổ sung `IDBStore` (IndexedDB) lưu cache file gốc & `rootHandle` để khi F5 hoặc mở lại trang, `getLiveFileForDoc` vẫn đọc được file `.docx` thật để render chuẩn định dạng gốc (căn giữa, gạch chân, bảng biểu, lề trang) thay vì rơi vào fallback text thô.
  - Sửa lỗi CSS `flex-shrink` trên `.doc-a4-page` khiến trang dài bị co nền trắng làm chữ tràn ra nền xám khi cuộn xuống.
  - Thêm nút `🔓 Kết nối lại thư mục để xem chuẩn bản gốc` ngay trong khung xem trước nếu trình duyệt chưa cấp lại quyền đọc đĩa sau F5.
  - Hỗ trợ chọn trực tiếp thư mục có sẵn trên máy (lưu `diskParts` vị trí thật trên đĩa để quét, tìm kiếm, xem trước và mở file gốc tại chỗ mà không nhân đôi file/thư mục).
  - Chỉ giữ nút Đóng và `Mở file gốc`, không có nút tải xuống.
- **Xem trước `.doc` cũ chuẩn 100% qua Microsoft Word COM (30/11/2026)**:
  - Trong bản `.exe`, khi xem file `.doc`, `main.js` (`convert-doc-for-preview`) dùng Microsoft Word chạy ngầm mở chỉ đọc và lưu tạm `.docx` vào `userData/doc_preview_cache/` rồi render bằng `docx-preview` (không sửa file `.doc` gốc trên máy).
  - Đã build xong `dist\QUAN_LY_VAN_BAN_Portable_v1.0.0.exe` và `dist\latest_ota_package.zip`.
- **Nâng cấp Tìm kiếm & Mở khóa PIN bằng Enter (30/11/2026)**:
  - Thêm bộ chọn phạm vi tìm kiếm (`Theo tên văn bản` mặc định / `Trong nội dung` / `Trong ghi chú` / `Tất cả (ưu tiên tên)`), hỗ trợ tìm có dấu và không dấu tiếng Việt, xếp hạng khớp tên lên đầu.
  - Tự focus ô PIN và nhấn `Enter` để mở khóa hoặc lưu PIN nhanh.
- **Đóng gói phần mềm Windows .exe & GitHub OTA (30/11/2026)**:
  - Tên phần mềm: **QUẢN LÝ VĂN BẢN** (`package.json`, `main.js`, `preload.js`, `version.json`), Logo riêng (`assets/icon.png`, `assets/icon.ico`).
  - Hỗ trợ mở file gốc trực tiếp bằng phần mềm trên máy (`shell.openPath`), không tải bản sao về `Downloads`, theo dõi thư mục tự động (`fs.watch`), khóa bảo mật mạng chặn mọi request gửi dữ liệu ra ngoài (`POST/PUT/PATCH`).
  - Tích hợp **🚀 Cập nhật OTA** qua GitHub (`version.json` + `latest_ota_package.zip`), tự đồng bộ version chống lặp và dọn sạch file `.zip` tạm.
  - Đã build thành công `dist\QUAN_LY_VAN_BAN_Portable_v1.0.0.exe` và `dist\win-unpacked\QUẢN LÝ VĂN BẢN.exe`.
- **Gỡ 2 nút Sao lưu & Khôi phục (30/11/2026)**: Bỏ 2 nút Sao lưu / Khôi phục trên thanh trên cùng theo yêu cầu người dùng để giao diện gọn đẹp, tránh gây hiểu lầm với file gốc trên máy.
- **Cập nhật nút kết nối (30/11/2026)**: Đổi tên nút `"Tạo Thư Mục Lưu"` thành `"Chọn Thư Mục Văn Bản"` theo yêu cầu người dùng.
- **Yêu cầu khởi tạo (30/11/2026)**:
  - Xây dựng hoàn chỉnh 18 mục yêu cầu, không rút gọn, không nút chết, không chữ "sắp có".
  - Nút kết nối tên đúng là `"Tạo Thư Mục Lưu"`. Tuyệt đối không nhắc tới ổ `H:\` hay ổ đĩa cố định.
  - Mục đặc biệt `"Tất cả văn bản"` khóa cứng 🔒 trên cùng; `"Khác"` không xóa được; danh mục mới tự quét từ khóa như danh mục mặc định.
  - Nút `"Tự xếp lại văn bản ở mục Khác"` phải duyệt trước khi chuyển.
  - Upload nhiều file: header gọn (1 dòng trạng thái + 1 dòng hướng dẫn gập), thẻ từng file đánh số tròn, biểu tượng màu, nền chẵn/lẻ xen kẽ, báo trùng khung vàng.
  - Cây thư mục 3 cấp ở cột trái, kéo thả đổi thứ tự (và nút Lên/Xuống trên mobile), nút `✕` xóa danh mục ngay cuối dòng.
  - Quy tắc xóa file: xóa ngoài máy -> báo `"Không thấy file gốc trên máy"`; xóa trong app -> xóa luôn file trên máy.
  - 5 nền + 4 họa tiết (họa tiết chỉ ở nền ngoài), tương phản cao.
  - Khóa PIN, Sao lưu / Khôi phục, 6 Công cụ thêm (gập mặc định).
  - Chống tràn nút/chữ tuyệt đối (`flex-wrap`, `min-width: 0`, nút xuống dòng gọn).

## 3. Danh sách tính năng / Mục đã hoàn thành
- [x] File đơn nhất `quan-ly-van-ban.html` (HTML + CSS + JS, tiếng Việt 100%).
- [x] `SafeStorage` wrapper + in-memory fallback + Watchdog chống kẹt màn che.
- [x] Kết nối thư mục qua File System Access API (`Tạo Thư Mục Lưu`), lưu mục lục `_quan_ly_van_ban_index.json` ngay trong thư mục đã chọn, nút `Quét lại thư mục lưu`.
- [x] Lưu cây 3 cấp trên máy: `Danh mục / Tháng MM-YYYY / Thư mục nội dung / file`. Hiển thị ngày đầy đủ `DD/MM/YYYY`.
- [x] Danh mục mặc định + `Tất cả văn bản` khóa cứng 🔒 + `Khác` không xóa được + Tạo mục mới tự điền từ khóa mẫu + Tự quét mục mới như mục mặc định + `Tự xếp lại văn bản ở mục Khác` (duyệt trước khi chuyển).
- [x] Tải lên nhiều file: header gọn, thẻ từng file số tròn + icon màu + nền xen kẽ, đoán ngày theo ưu tiên, báo trùng khung vàng (`Giữ cả hai`, `Ghi đè file cũ`, `Bỏ qua không lưu`), ghi chú chung cho file chưa có ghi chú riêng.
- [x] Xem Bảng / Thẻ, tìm kiếm tên + nội dung + ghi chú, bộ lọc, Xem nhanh (Đánh dấu sao, Mới tải lên), Dashboard ẩn dòng 0 khi trống, khung trống 3 bước.
- [x] Xem trước trung thực (PDF đúng hướng dọc/ngang từng trang, DOCX giữ lề/căn giữa/bảng, DOC cũ đọc chữ, Excel, Ảnh, TXT, ZIP) + `Mở file gốc` (không tải xuống văn bản).
- [x] Ghi chú riêng nổi bật khung vàng, nút chọn nhanh, thêm/sửa trực tiếp, có trong tìm kiếm, sao lưu và xuất Excel.
- [x] Cây 3 cấp cột trái, kéo thả đổi thứ tự + nút Lên/Xuống mobile, nút `✕` xóa danh mục đúng quy tắc, Quản lý danh mục gập mặc định.
- [x] Quy tắc xóa file: xóa ngoài máy -> báo `Không thấy file gốc trên máy`; xóa trong app -> xóa luôn file trên máy.
- [x] 5 màu nền + 4 họa tiết nền (chỉ vẽ nền ngoài), tương phản cao.
- [x] Khóa PIN, Sao lưu / Khôi phục JSON, 6 Công cụ thêm (gập mặc định).
- [x] Giao diện chống tràn nút/chữ trên cả desktop và mobile.
