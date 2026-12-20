HƯỚNG DẪN CÀI ĐẶT TIỆN ÍCH CHROME: toan_gemini_skill_extension (v3.6.0)
=========================================================================

1. CHUẨN BỊ & XÓA BẢN CŨ
   - Nếu trình duyệt đang cài bản cũ (1.x / 2.x / 3.0.x), mở địa chỉ:
     chrome://extensions (hoặc edge://extensions trên Microsoft Edge)
     và bấm "Xóa" (Remove) bản cũ trước.

2. GIẢI NÉN VÀO THƯ MỤC CỐ ĐỊNH
   - Giải nén tệp toan_gemini_skill_extension.zip vào một thư mục cố định
     trên máy tính (ví dụ: D:\toan_gemini_skill_extension).
   - Bên trong thư mục này có đủ 5 tệp:
     + manifest.json
     + background.js
     + app_bridge.js
     + gemini_automator.js
     + README.txt
   - KHÔNG xóa hoặc di chuyển thư mục này sau khi cài để trình duyệt giữ
     tiện ích ổn định qua các lần khởi động lại.

3. CÀI ĐẶT Ở CHẾ ĐỘ NHÀ PHÁT TRIỂN (DEVELOPER MODE)
   - Mở Chrome hoặc Edge, gõ lên thanh địa chỉ:
     chrome://extensions  (hoặc edge://extensions)
   - Bật công tắc "Chế độ dành cho nhà phát triển" (Developer mode) ở góc phải.
   - Bấm "Tải tiện ích đã giải nén" (Load unpacked) -> chọn đúng thư mục
     toan_gemini_skill_extension vừa giải nén.

4. KIỂM TRA KẾT NỐI VỚI ỨNG DỤNG WEB CHẤM BÀI
   - Đăng nhập sẵn tài khoản Google tại https://gemini.google.com/app (đảm bảo
     đã có sẵn Gem/Skill @cham-toan-thcs trên tài khoản Gemini đó).
   - Quay lại tab ứng dụng web chấm bài Toán THCS và bấm phím F5 tải lại trang.
   - Mở mục Cấu hình Skill -> Kiểm tra dòng trạng thái hiển thị
     "Đã phát hiện tiện ích (v3.6.0)".
   - Tiện ích hoạt động hoàn toàn độc lập qua kênh riêng TOAN_THCS_APP /
     TOAN_THCS_EXT và không gọi hay xung đột với bất kỳ tiện ích nào khác.
   - Khi mở bài làm của học sinh, chỉ cần bấm duy nhất 1 nút "Chấm bằng AI":
     tiện ích sẽ tự mở phiên chat mới trên Gemini, đính kèm PDF trọn bộ
     (Đề + Hướng dẫn chấm + Kết quả trắc nghiệm + Ảnh tự luận theo câu),
     gọi đúng 1 skill @cham-toan-thcs và tự lấy kết quả JSON về trạng thái
     "Chờ giáo viên xác nhận".
